import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { MockAgent } from 'undici';
import { describe, expect, it } from 'vitest';
import {
  type AppConfig,
  buildChildProcessEnv,
  loadConfig,
  validateSlackWebhookUrl,
} from '../src/config.js';
import { sendSlackAlert } from '../src/p32/alerts.js';
import {
  collectDays,
  type DailyIndexEntry,
  isPermanentCandidateFilingError,
  resetPermanentFailures,
  verifyIndexVsDbCounts,
} from '../src/p32/collector.js';
import { createPgSecRateGate, EdgarClient, EdgarClientError } from '../src/p32/edgar-client.js';
import { FormDParseError } from '../src/p32/parser.js';
import {
  DAILY_CATCHUP_MAX_AGE_MS,
  MIN_DAILY_ATTEMPT_SPACING_MS,
  runSchedulerCycle,
  SchedulerStaleTracker,
  STALE_SUCCESS_ALERT_THRESHOLD_MS,
} from '../src/p32/scheduler.js';
import { buildServer } from '../src/server.js';
import { generateRawToken, hashToken, type TokenStore } from '../src/shared/auth.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';
import { createThrowawayTestDb } from './helpers/throwaway-db.js';

const execFileAsync = promisify(execFile);

const IDX_HEADER = [
  'Description:           SYNTHETIC Daily Index of Forms (OFFLINE PHASE 10 TEST)',
  'Last Data Received:    Oct 14 2026',
  '',
  'Form Type   Company Name                                                  CIK         Date Filed  File Name',
  '---------------------------------------------------------------------------------------------------------------------------------------------',
].join('\n');

function makeXml(cik: string, companyName: string): string {
  return `<?xml version="1.0"?>
<edgarSubmission>
  <submissionType>D</submissionType>
  <primaryIssuer>
    <cik>${cik}</cik>
    <entityName>${companyName}</entityName>
    <issuerAddress><city>Austin</city><stateOrCountry>TX</stateOrCountry></issuerAddress>
    <entityType>Corporation</entityType>
  </primaryIssuer>
  <relatedPersonsList>
    <relatedPersonInfo>
      <relatedPersonName><firstName>Secret</firstName><lastName>OfficerPerson</lastName></relatedPersonName>
      <relatedPersonRelationshipList><relationship>Director</relationship></relatedPersonRelationshipList>
    </relatedPersonInfo>
  </relatedPersonsList>
  <offeringData>
    <industryGroup><industryGroupType>Other Technology</industryGroupType></industryGroup>
    <typeOfFiling><newOrAmendment><isAmendment>false</isAmendment></newOrAmendment></typeOfFiling>
    <offeringSalesAmounts><totalOfferingAmount>1000000</totalOfferingAmount><totalAmountSold>500000</totalAmountSold></offeringSalesAmounts>
    <signatureBlock><authorizedRepresentative>false</authorizedRepresentative></signatureBlock>
  </offeringData>
</edgarSubmission>`;
}

function buildConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    logLevel: 'silent',
    databaseUrl: 'postgres://unused:unused@127.0.0.1:5432/unused',
    botInfoUrl: 'https://example.com/bot',
    userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
    secUserAgent: 'NamekartResearch/1.0 (ops@synthetic-test.invalid)',
    secMaxRps: 3,
    defaultTimeoutMs: 5000,
    renderDefaultTimeoutMs: 5000,
    maxTimeoutMs: 10000,
    defaultMaxBytes: 1024 * 1024,
    maxDecompressedBytes: 5 * 1024 * 1024,
    browserMaxConcurrent: 1,
    browserMaxQueue: 2,
    browserRecyclePages: 50,
    browserRecycleMinutes: 30,
    shotsDir: path.join(process.cwd(), '.test-shots-p10'),
    shotsMaxBytes: 10 * 1024 * 1024,
    domainMinIntervalMs: 2000,
    robotsCacheTtlMs: 60000,
    metricsToken: 'phase10_metrics_secret_token',
    p32SchedulerEnabled: false,
    p32SchedulerDailyHourUtc: 6,
    p32SchedulerWeeklyHourUtc: 7,
    p32Environment: 'test-env',
    slackAlertWebhookUrl: null,
    ...overrides,
  };
}

describe('Phase 10: Scheduled Collector, 403 Abort, Permanent Failures, /metrics & Ops Alerts (Offline)', { timeout: 90_000 }, () => {
  it('ships scheduler disabled by default, validates Slack webhook hosts, redacts secrets, and enforces SEC-only import boundaries', async () => {
    const cfg = loadConfig({ DATABASE_URL: 'postgres://u:p@localhost:5432/db' });
    expect(cfg.p32SchedulerEnabled).toBe(false);
    expect(cfg.p32SchedulerDailyHourUtc).toBe(6);
    expect(cfg.p32SchedulerWeeklyHourUtc).toBe(7);
    expect(cfg.p32Environment).toBe('dev');
    expect(cfg.slackAlertWebhookUrl).toBeNull();

    expect(
      validateSlackWebhookUrl('https://hooks.slack.com/services/T00000000/B00000000/SECRET_TOKEN_XYZ'),
    ).toBe('https://hooks.slack.com/services/T00000000/B00000000/SECRET_TOKEN_XYZ');
    expect(() => validateSlackWebhookUrl('http://hooks.slack.com/services/T00/B00/X')).toThrow();
    expect(() => validateSlackWebhookUrl('https://evil.example/webhook')).toThrow();
    expect(() => validateSlackWebhookUrl('https://user:pass@hooks.slack.com/services/T0/B0/X')).toThrow();

    const sanitized = sanitizeErrorMessage(
      new Error('Failed POST to https://hooks.slack.com/services/T123/B456/TOPSECRET_KEY timeout'),
    );
    expect(sanitized).not.toContain('TOPSECRET_KEY');
    expect(sanitized).toContain('https://hooks.slack.com/[REDACTED_WEBHOOK]');

    // Import guard: scheduler, alerts & collect-p32 never import domain-verify, /v1/fetch, or loadTestDbUrls
    for (const rel of [
      'src/p32/scheduler.ts',
      'src/p32/alerts.ts',
      'scripts/p32-scheduler.ts',
      'scripts/collect-p32.ts',
    ]) {
      const code = await fs.readFile(path.resolve(process.cwd(), rel), 'utf8');
      expect(code).not.toMatch(/domain-verify/i);
      expect(code).not.toContain('/v1/fetch');
      expect(code).not.toMatch(/\bloadTestDbUrls\b/);
      expect(code).not.toMatch(/\bprocess\.env\b/);
    }

    // Running scripts/collect-p32.ts with invalid --day rejects cleanly without leaking DB credentials
    let collectBadFailed = false;
    let collectBadErr = '';
    try {
      await execFileAsync(
        'npx',
        ['tsx', 'scripts/collect-p32.ts', '--day', '2026-02-30', '--max-requests', '10'],
        {
          shell: process.platform === 'win32',
          env: buildChildProcessEnv({
            DATABASE_URL: 'postgres://u:SECRET_DB_PASS@127.0.0.1:5432/db',
            SIGNALS_DATABASE_URL: 'postgres://s:SECRET_DB_PASS@127.0.0.1:5432/db',
            SEC_USER_AGENT: 'FetchServiceTest test-contact@example.invalid',
          }),
          timeout: 15_000,
        },
      );
    } catch (err) {
      collectBadFailed = true;
      collectBadErr = (err as { stderr?: string }).stderr ?? '';
    }
    expect(collectBadFailed).toBe(true);
    expect(collectBadErr).toContain('Invalid calendar date');
    expect(collectBadErr).not.toContain('SECRET_DB_PASS');

    // Running scripts/p32-scheduler.ts with P32_SCHEDULER_ENABLED=false logs once and exits 0 cleanly
    const res = await execFileAsync('npx', ['tsx', 'scripts/p32-scheduler.ts'], {
      shell: process.platform === 'win32',
      env: buildChildProcessEnv({
        DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db',
        P32_SCHEDULER_ENABLED: 'false',
      }),
      timeout: 15_000,
    });
    expect(res.stdout).toContain('P32 scheduler disabled (P32_SCHEDULER_ENABLED=false); exiting.');
  });

  it('enforces 24h startup catch-up, 6h minimum attempt spacing after failures, and aborts on 3 consecutive HTTP 403s', async () => {
    const db = await createThrowawayTestDb();
    const mockSec = new MockAgent();
    mockSec.disableNetConnect();
    const secPool = mockSec.get('https://www.sec.gov');

    const fakeWebhookUrl = 'https://hooks.slack.com/services/T111/B222/SECRET_SLACK_TEST';
    const slackBodies: string[] = [];
    const capturedSlack = new MockAgent();
    capturedSlack.disableNetConnect();
    capturedSlack
      .get('https://hooks.slack.com')
      .intercept({ path: '/services/T111/B222/SECRET_SLACK_TEST', method: 'POST' })
      .reply((req) => {
        slackBodies.push(String(req.body ?? ''));
        return { statusCode: 200, data: 'ok' };
      })
      .persist();

    try {
      const rateGate = createPgSecRateGate(db.signalsPool, { sleepFn: async () => undefined });
      const client = new EdgarClient({
        secUserAgent: 'NamekartResearch/1.0 (ops@synthetic-test.invalid)',
        rateGate,
        maxRetries: 0,
        pauseOnBlockMs: 1,
        testHooks: {
          createDispatcher: () => mockSec,
          sleepFn: async () => undefined,
        },
      });

      // Mock 3 days (2026-10-12, 13: 404; 2026-10-14: 3 filings returning 403 -> triggers consecutive 403 abort)
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261012.idx', method: 'GET' })
        .reply(404, 'No index');
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261013.idx', method: 'GET' })
        .reply(404, 'No index');
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261014.idx', method: 'GET' })
        .reply(
          200,
          [
            IDX_HEADER,
            'D   Blocked Alpha Corp   0004010001   20261014   edgar/data/4010001/0004010001-26-000001.txt',
            'D   Blocked Beta Corp    0004010002   20261014   edgar/data/4010002/0004010002-26-000001.txt',
            'D   Blocked Gamma Corp   0004010003   20261014   edgar/data/4010003/0004010003-26-000001.txt',
            'D   Never Reached Corp   0004010004   20261014   edgar/data/4010004/0004010004-26-000001.txt',
          ].join('\n'),
        );
      for (const cik of ['4010001', '4010002', '4010003']) {
        secPool
          .intercept({
            path: `/Archives/edgar/data/${cik}/000${cik}26000001/primary_doc.xml`,
            method: 'GET',
          })
          .reply(403, 'Undeclared automated tool request blocked');
      }

      let fakeNow = new Date('2026-10-15T10:00:00.000Z');
      const staleTracker = new SchedulerStaleTracker(fakeNow.getTime());

      // Cycle 1: Startup catch-up runs and aborts after 3 consecutive 403s (4th filing is NEVER requested!)
      const c1 = await runSchedulerCycle(
        {
          pool: db.signalsPool,
          client,
          dailyHourUtc: 6,
          weeklyHourUtc: 7,
          environment: 'staging',
          slackWebhookUrl: fakeWebhookUrl,
          nowFn: () => fakeNow,
          alertTestHooks: { dispatcher: capturedSlack },
        },
        staleTracker,
      );

      expect(c1.dailyDecision).toEqual({ run: true, reason: 'catchup_24h' });
      expect(c1.dailyResult?.aborted).toBe(true);
      expect(c1.alertsSent).toEqual(['daily:run_aborted']);
      expect(slackBodies).toHaveLength(1);
      const alertJson = JSON.parse(slackBodies[0]!) as { text: string };
      expect(alertJson.text).toContain('[staging] P32 daily run_aborted');
      expect(alertJson.text).not.toContain('Blocked Alpha Corp');
      expect(alertJson.text).not.toContain('sec.gov');

      // Ensure aborted run was recorded cleanly in collector_runs
      const abortedDb = await db.signalsPool.query<{ status: string; error_summary: string | null }>(
        `SELECT status, error_summary FROM "signals".collector_runs WHERE day = '2026-10-14'`,
      );
      expect(abortedDb.rows[0]?.status).toBe('aborted');
      expect(abortedDb.rows[0]?.error_summary).toContain('403');

      // Align DB ran_at with fake clock T0, then simulate restart 2 hours later -> blocked by 6h spacing
      const t0 = new Date('2026-10-15T10:00:00.000Z');
      await db.signalsPool.query(
        `UPDATE "signals".collector_runs SET ran_at = $1`,
        [t0.toISOString()],
      );

      // Cycle 2: Repeated container restart 2 hours later MUST respect 6h spacing and NOT hit SEC again!
      fakeNow = new Date(t0.getTime() + 2 * 60 * 60 * 1000);
      const c2 = await runSchedulerCycle(
        {
          pool: db.signalsPool,
          client,
          dailyHourUtc: 6,
          weeklyHourUtc: 7,
          environment: 'staging',
          slackWebhookUrl: fakeWebhookUrl,
          nowFn: () => fakeNow,
          alertTestHooks: { dispatcher: capturedSlack },
        },
        new SchedulerStaleTracker(fakeNow.getTime()),
      );
      expect(c2.dailyDecision).toEqual({ run: false, reason: 'attempt_spacing_6h' });
      expect(c2.dailyResult).toBeNull();
      expect(MIN_DAILY_ATTEMPT_SPACING_MS).toBe(6 * 60 * 60 * 1000);
      expect(DAILY_CATCHUP_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);
      // At T0 + 7h (> 6h spacing, last success skipped_404 happened at T0 so < 24h? Notice 2026-10-12/13 returned skipped_404!
      // Wait: if last success = 2026-10-13 skipped_404 at T0, at T0 + 25h (> 24h since success), catchup runs!):
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261013.idx', method: 'GET' })
        .reply(404, 'No index');
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261014.idx', method: 'GET' })
        .reply(404, 'No index');
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261015.idx', method: 'GET' })
        .reply(
          200,
          [
            IDX_HEADER,
            'D   Recovered Tech Inc   0004010099   20261015   edgar/data/4010099/0004010099-26-000001.txt',
          ].join('\n'),
        );
      secPool
        .intercept({ path: '/Archives/edgar/data/4010099/000401009926000001/primary_doc.xml', method: 'GET' })
        .reply(200, makeXml('4010099', 'Recovered Tech Inc'));

      await db.signalsPool.query(`UPDATE "signals".sec_rate_limit_state SET pause_until = '-infinity', next_slot_at = '-infinity'`);
      const after25h = new Date(t0.getTime() + 25 * 60 * 60 * 1000);
      const c3 = await runSchedulerCycle(
        {
          pool: db.signalsPool,
          client,
          dailyHourUtc: 6,
          weeklyHourUtc: 7,
          environment: 'staging',
          slackWebhookUrl: fakeWebhookUrl,
          nowFn: () => after25h,
          alertTestHooks: { dispatcher: capturedSlack },
        },
        new SchedulerStaleTracker(after25h.getTime()),
      );
      expect(c3.dailyDecision).toEqual({ run: true, reason: 'catchup_24h' });
      expect(c3.dailyResult?.aborted).toBe(false);
      expect(c3.dailyResult?.days[2]?.insertedNew).toBe(1);

      await client.close();
    } finally {
      await mockSec.close();
      await capturedSlack.close();
      await db.drop();
    }
  });

  it('marks filings permanent_failure after 3 attempts, skips retrying, exposes /v1/collector/status & /metrics, and respects >5% & >26h alert rules', async () => {
    const db = await createThrowawayTestDb();
    const mockSec = new MockAgent();
    mockSec.disableNetConnect();
    const secPool = mockSec.get('https://www.sec.gov');

    const slackPayloads: string[] = [];
    const mockSlack = new MockAgent();
    mockSlack.disableNetConnect();
    mockSlack
      .get('https://hooks.slack.com')
      .intercept({ path: '/services/T999/B999/SLACK_SECRET_999', method: 'POST' })
      .reply((req) => {
        slackPayloads.push(String(req.body ?? ''));
        return { statusCode: 200, data: 'ok' };
      })
      .persist();

    const opsRawToken = generateRawToken();
    const tokenStore: TokenStore = {
      async listActiveTokens() {
        return [
          {
            caller_name: 'ops-monitor',
            token_hash: hashToken(opsRawToken),
            allowed_modes: ['static'],
            requests_per_minute: 120,
            render_budget_per_day: 0,
            max_bytes: 5 * 1024 * 1024,
            scopes: ['signals:ops'],
          },
        ];
      },
    };

    const app = await buildServer({
      config: buildConfig(),
      pool: db.fetchPool,
      signalsRoPool: db.signalsRoPool,
      tokenStore,
      healthCheck: async () => true,
    });

    try {
      const rateGate = createPgSecRateGate(db.signalsPool, { sleepFn: async () => undefined });
      const client = new EdgarClient({
        secUserAgent: 'NamekartResearch/1.0 (ops@synthetic-test.invalid)',
        rateGate,
        maxRetries: 0,
        testHooks: {
          createDispatcher: () => mockSec,
          sleepFn: async () => undefined,
        },
      });

      // Index with 25 filings on 2026-10-10: 24 succeed, 1 filing (#25) permanently fails XML fetch (HTTP 500) -> 1/25 = 4% <= 5%
      const entries: string[] = [IDX_HEADER];
      const expectedIndexObjs: DailyIndexEntry[] = [];
      for (let i = 1; i <= 25; i += 1) {
        const cik = String(5000000 + i);
        const acc = `000${cik}-26-000001`;
        entries.push(`D   Batch Tech ${i} Inc   ${cik}   20261010   edgar/data/${cik}/${acc}.txt`);
        expectedIndexObjs.push({
          formType: 'D',
          companyName: `Batch Tech ${i} Inc`,
          cik: cik.padStart(10, '0'),
          dateFiled: '2026-10-10',
          fileName: `edgar/data/${cik}/${acc}.txt`,
          accessionNo: acc,
          primaryXmlUrl: `https://www.sec.gov/Archives/edgar/data/${cik}/000${cik}26000001/primary_doc.xml`,
          indexJsonUrl: `https://www.sec.gov/Archives/edgar/data/${cik}/000${cik}26000001/index.json`,
        });
      }
      const idxText = entries.join('\n');

      for (let run = 1; run <= 4; run += 1) {
        secPool
          .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261010.idx', method: 'GET' })
          .reply(200, idxText);
      }
      for (let i = 1; i <= 24; i += 1) {
        const cik = String(5000000 + i);
        secPool
          .intercept({ path: `/Archives/edgar/data/${cik}/000${cik}26000001/primary_doc.xml`, method: 'GET' })
          .reply(200, makeXml(cik, `Batch Tech ${i} Inc`));
      }
      // Filing #25 returns HTTP 404 on primary_doc.xml AND index.json (after fallback) on attempts 1, 2, 3
      // -> counts as filing-specific failure and becomes permanent_failure on attempt 3 (must NEVER be requested on attempt 4!)
      secPool
        .intercept({ path: '/Archives/edgar/data/5000025/000500002526000001/primary_doc.xml', method: 'GET' })
        .reply(404, 'Not found')
        .times(3);
      secPool
        .intercept({ path: '/Archives/edgar/data/5000025/000500002526000001/index.json', method: 'GET' })
        .reply(404, 'Not found')
        .times(3);

      // Run 1 & 2: failed=1 (< 3 attempts), verifyIndexVsDbCounts reports mismatch
      await collectDays({ pool: db.signalsPool, client, days: ['2026-10-10'] });
      await collectDays({ pool: db.signalsPool, client, days: ['2026-10-10'] });
      const cmpBefore3 = await verifyIndexVsDbCounts(db.signalsPool, expectedIndexObjs, ['2026-10-10']);
      expect(cmpBefore3.matched).toBe(false);
      expect(cmpBefore3.permanentFailureCount).toBe(0);
      expect(cmpBefore3.missingAccessions).toEqual(['0005000025-26-000001']);

      // Run 3: marks filing #25 permanent_failure = true
      const r3 = await collectDays({ pool: db.signalsPool, client, days: ['2026-10-10'] });
      expect(r3.permanentFailuresMarked).toBe(1);

      const cmpAfter3 = await verifyIndexVsDbCounts(db.signalsPool, expectedIndexObjs, ['2026-10-10']);
      expect(cmpAfter3.matched).toBe(true);
      expect(cmpAfter3.dbCount).toBe(24);
      expect(cmpAfter3.permanentFailureCount).toBe(1);
      expect(cmpAfter3.permanentFailureAccessions).toEqual(['0005000025-26-000001']);
      expect(cmpAfter3.missingAccessions).toEqual([]);

      // Run 4: skips permanently failed accession cleanly (0 HTTP calls for #25 -> ok!)
      const r4 = await collectDays({ pool: db.signalsPool, client, days: ['2026-10-10'] });
      expect(r4.days[0]?.skippedPermanentFailure).toBe(1);
      expect(r4.days[0]?.failed).toBe(0);

      // Verify /v1/collector/status shows permanent failures & recent runs (zero Secret OfficerPerson PII)
      const statusRes = await app.inject({
        method: 'GET',
        url: '/v1/collector/status',
        headers: { authorization: `Bearer ${opsRawToken}` },
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json().permanent_failure_count).toBe(1);
      expect(statusRes.json().recent_permanent_failures[0].accession_no).toBe('0005000025-26-000001');
      expect(statusRes.body).not.toContain('OfficerPerson');

      // Verify /metrics requires Bearer METRICS_TOKEN and exposes renamed p32_collector_runs gauge + permanent failures
      const unauthMetrics = await app.inject({ method: 'GET', url: '/metrics' });
      expect(unauthMetrics.statusCode).toBe(401);

      const metricsRes = await app.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: 'Bearer phase10_metrics_secret_token' },
      });
      expect(metricsRes.statusCode).toBe(200);
      expect(metricsRes.body).toContain('# TYPE p32_collector_runs gauge');
      expect(metricsRes.body).not.toContain('p32_collector_runs_total');
      expect(metricsRes.body).toContain('p32_collector_last_run_ok 1');
      expect(metricsRes.body).toContain('p32_collector_permanent_failures 1');
      expect(metricsRes.body).toContain('p32_collector_runs{run_type="daily",status="ok"} 1');
      expect(metricsRes.body).toContain('p32_collector_runs{run_type="daily",status="partial_failure"} 3');

      // Verify alert threshold rules on scheduler cycle:
      // Case A: <= 5% failure (1/25 = 4%) -> 0 Slack alerts; only appears in collector_runs & /metrics
      const slackWebhook = 'https://hooks.slack.com/services/T999/B999/SLACK_SECRET_999';
      await db.signalsPool.query(`DELETE FROM "signals".collector_runs`);
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261016.idx', method: 'GET' })
        .reply(404, 'skip');
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261017.idx', method: 'GET' })
        .reply(404, 'skip');
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261018.idx', method: 'GET' })
        .reply(200, idxText.replace(/50000(\d{2})/g, '60000$1').replace(/20261010/g, '20261018'));
      for (let i = 1; i <= 24; i += 1) {
        const cik = String(6000000 + i);
        secPool
          .intercept({ path: `/Archives/edgar/data/${cik}/000${cik}26000001/primary_doc.xml`, method: 'GET' })
          .reply(200, makeXml(cik, `SmallFail ${i} Inc`));
      }
      secPool
        .intercept({ path: '/Archives/edgar/data/6000025/000600002526000001/primary_doc.xml', method: 'GET' })
        .reply(500, 'fail 1 of 25 = 4%');

      const tA = new Date('2026-10-19T06:05:00.000Z');
      const res4Pct = await runSchedulerCycle(
        {
          pool: db.signalsPool,
          client,
          dailyHourUtc: 6,
          weeklyHourUtc: 7,
          environment: 'prod-sim',
          slackWebhookUrl: slackWebhook,
          nowFn: () => tA,
          alertTestHooks: { dispatcher: mockSlack },
        },
        new SchedulerStaleTracker(tA.getTime()),
      );
      expect(res4Pct.dailyResult?.days[2]?.failed).toBe(1);
      expect(res4Pct.alertsSent).toEqual([]);
      expect(slackPayloads).toHaveLength(0);

      // Case B: > 5% failure (2/25 = 8%) -> sends exactly 1 Slack alert
      await db.signalsPool.query(`DELETE FROM "signals".collector_runs`);
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261016.idx', method: 'GET' })
        .reply(404, 'skip');
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261017.idx', method: 'GET' })
        .reply(404, 'skip');
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261018.idx', method: 'GET' })
        .reply(200, idxText.replace(/50000(\d{2})/g, '70000$1').replace(/20261010/g, '20261018'));
      for (let i = 1; i <= 23; i += 1) {
        const cik = String(7000000 + i);
        secPool
          .intercept({ path: `/Archives/edgar/data/${cik}/000${cik}26000001/primary_doc.xml`, method: 'GET' })
          .reply(200, makeXml(cik, `HighFail ${i} Inc`));
      }
      for (const cik of ['7000024', '7000025']) {
        secPool
          .intercept({ path: `/Archives/edgar/data/${cik}/000${cik}26000001/primary_doc.xml`, method: 'GET' })
          .reply(500, 'fail 2 of 25 = 8%');
      }

      const staleTracker = new SchedulerStaleTracker(tA.getTime());
      const res8Pct = await runSchedulerCycle(
        {
          pool: db.signalsPool,
          client,
          dailyHourUtc: 6,
          weeklyHourUtc: 7,
          environment: 'prod-sim',
          slackWebhookUrl: slackWebhook,
          nowFn: () => tA,
          alertTestHooks: { dispatcher: mockSlack },
        },
        staleTracker,
      );
      expect(res8Pct.dailyResult?.days[2]?.failed).toBe(2);
      expect(res8Pct.alertsSent).toEqual(['daily:run_failed']);
      expect(slackPayloads).toHaveLength(1);
      expect(slackPayloads[0]).toContain('[prod-sim] P32 daily run_failed');
      expect(slackPayloads[0]).not.toContain('HighFail');

      // Case C: > 26h stale daily alert fires ONCE and deduplicates in memory; webhook error never fails run
      const tSuccess = new Date('2026-10-18T06:00:00.000Z');
      await db.signalsPool.query(
        `UPDATE "signals".collector_runs SET status = 'ok', ran_at = $1`,
        [tSuccess.toISOString()],
      );
      const tStale27h = new Date(tSuccess.getTime() + STALE_SUCCESS_ALERT_THRESHOLD_MS + 3600_000);
      expect(
        staleTracker.shouldEmitStaleAlert({
          nowMs: tStale27h.getTime(),
          lastDailySuccessAt: tSuccess,
          earliestDailyAttemptAt: tSuccess,
        }),
      ).toBe(true);
      // Repeated tick while still >26h stale emits NO duplicate alert
      expect(
        staleTracker.shouldEmitStaleAlert({
          nowMs: tStale27h.getTime() + 60_000,
          lastDailySuccessAt: tSuccess,
          earliestDailyAttemptAt: tSuccess,
        }),
      ).toBe(false);

      // Case D: Sunday weekly reconciliation abort fires 1 Slack alert (daily recently succeeded so skipped)
      const tSunday705 = new Date('2026-10-18T07:05:00.000Z');
      secPool
        .intercept({ path: '/Archives/edgar/full-index/2026/QTR4/form.idx', method: 'GET' })
        .reply(500, 'Weekly index unavailable');
      const resWeeklyAbort = await runSchedulerCycle(
        {
          pool: db.signalsPool,
          client,
          dailyHourUtc: 6,
          weeklyHourUtc: 7,
          environment: 'prod-sim',
          slackWebhookUrl: slackWebhook,
          nowFn: () => tSunday705,
          alertTestHooks: { dispatcher: mockSlack },
        },
        new SchedulerStaleTracker(tSunday705.getTime()),
      );
      expect(resWeeklyAbort.dailyDecision.run).toBe(false);
      expect(resWeeklyAbort.weeklyDecision).toEqual({ run: true, reason: 'scheduled_weekly' });
      expect(resWeeklyAbort.weeklyResult?.aborted).toBe(true);
      expect(resWeeklyAbort.alertsSent).toEqual(['weekly_reconcile:run_aborted']);
      expect(slackPayloads).toHaveLength(2);
      expect(slackPayloads[1]).toContain('[prod-sim] P32 weekly_reconcile run_aborted');

      // Failed webhook never throws and never logs secret token
      const badSlackAgent = new MockAgent();
      badSlackAgent.disableNetConnect();
      badSlackAgent
        .get('https://hooks.slack.com')
        .intercept({ path: '/services/T999/B999/SLACK_SECRET_999', method: 'POST' })
        .replyWithError(new Error('Post failed at https://hooks.slack.com/services/T999/B999/SLACK_SECRET_999'));
      const warnings: string[] = [];
      const ok = await sendSlackAlert({
        webhookUrl: slackWebhook,
        payload: {
          environment: 'prod-sim',
          alertType: 'run_failed',
          runType: 'daily',
          status: 'partial_failure',
          counts: { failed: 2 },
          timestampUtc: tStale27h.toISOString(),
        },
        logWarning: (w) => warnings.push(w),
        testHooks: { dispatcher: badSlackAgent },
      });
      expect(ok).toBe(false);
      expect(warnings[0]).not.toContain('SLACK_SECRET_999');
      expect(warnings[0]).toContain('[REDACTED_WEBHOOK]');
      await badSlackAgent.close();

      await client.close();
    } finally {
      await app.close();
      await mockSec.close();
      await mockSlack.close();
      await db.drop();
    }
  });

  it('counts ONLY filing-specific errors (parse, DTD, oversize, 404 after fallback) toward permanent_failure and never transient errors (timeout, conn, DNS, 5xx, 403, 429); resetPermanentFailures works via library and CLI', async () => {
    // Unit classification checks for BOTH groups
    expect(isPermanentCandidateFilingError(new FormDParseError('invalid_form_d_xml', 'bad xml'))).toBe(true);
    expect(isPermanentCandidateFilingError(new FormDParseError('xml_dtd_forbidden', 'DOCTYPE found'))).toBe(true);
    expect(isPermanentCandidateFilingError(new FormDParseError('xml_too_large', '> 10MB'))).toBe(true);
    expect(isPermanentCandidateFilingError(new EdgarClientError('xml_too_large', 'too big'))).toBe(true);
    expect(isPermanentCandidateFilingError(new EdgarClientError('filing_not_found', '404 after fallback', 404))).toBe(true);

    // Must NOT count toward permanent failures:
    expect(isPermanentCandidateFilingError(new EdgarClientError('sec_fetch_failed', 'HTTP 500', 500))).toBe(false);
    expect(isPermanentCandidateFilingError(new EdgarClientError('sec_fetch_failed', 'HTTP 503', 503))).toBe(false);
    expect(isPermanentCandidateFilingError(new EdgarClientError('sec_rate_limited', 'HTTP 403', 403))).toBe(false);
    expect(isPermanentCandidateFilingError(new EdgarClientError('sec_rate_limited', 'HTTP 429', 429))).toBe(false);
    expect(isPermanentCandidateFilingError(new EdgarClientError('sec_fetch_failed', 'Request aborted / timeout'))).toBe(false);
    expect(isPermanentCandidateFilingError(new EdgarClientError('sec_fetch_failed', 'connect ECONNREFUSED 127.0.0.1:443'))).toBe(false);
    expect(isPermanentCandidateFilingError(new EdgarClientError('sec_fetch_failed', 'getaddrinfo ENOTFOUND www.sec.gov'))).toBe(false);

    const db = await createThrowawayTestDb();
    const mockSec = new MockAgent();
    mockSec.disableNetConnect();
    const secPool = mockSec.get('https://www.sec.gov');

    try {
      const rateGate = createPgSecRateGate(db.signalsPool, { sleepFn: async () => undefined });
      const client = new EdgarClient({
        secUserAgent: 'NamekartResearch/1.0 (ops@synthetic-test.invalid)',
        rateGate,
        maxRetries: 0,
        pauseOnBlockMs: 1,
        testHooks: {
          createDispatcher: () => mockSec,
          sleepFn: async () => undefined,
        },
      });

      const idxBody = [
        IDX_HEADER,
        // 1: DTD rejection -> counts
        'D   DtdReject Corp     0009100001   20261025   edgar/data/9100001/0009100001-26-000001.txt',
        // 2: Invalid XML -> counts
        'D   BadXml Corp        0009100002   20261025   edgar/data/9100002/0009100002-26-000001.txt',
        // 3: 404 after index.json fallback -> counts
        'D   NotFound Corp      0009100003   20261025   edgar/data/9100003/0009100003-26-000001.txt',
        // 4: HTTP 500 -> MUST NOT count
        'D   Err500 Corp        0009100004   20261025   edgar/data/9100004/0009100004-26-000001.txt',
        // 5: Connection/DNS error -> MUST NOT count
        'D   ConnErr Corp       0009100005   20261025   edgar/data/9100005/0009100005-26-000001.txt',
        // 6: HTTP 429 -> MUST NOT count
        'D   Err429 Corp        0009100006   20261025   edgar/data/9100006/0009100006-26-000001.txt',
      ].join('\n');

      for (let run = 1; run <= 3; run += 1) {
        secPool
          .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261025.idx', method: 'GET' })
          .reply(200, idxBody);
        secPool
          .intercept({ path: '/Archives/edgar/data/9100001/000910000126000001/primary_doc.xml', method: 'GET' })
          .reply(200, '<!DOCTYPE foo><edgarSubmission/>');
        secPool
          .intercept({ path: '/Archives/edgar/data/9100002/000910000226000001/primary_doc.xml', method: 'GET' })
          .reply(200, '<notValidFormD>');
        secPool
          .intercept({ path: '/Archives/edgar/data/9100003/000910000326000001/primary_doc.xml', method: 'GET' })
          .reply(404, 'missing primary');
        secPool
          .intercept({ path: '/Archives/edgar/data/9100003/000910000326000001/index.json', method: 'GET' })
          .reply(200, JSON.stringify({ directory: { item: [{ name: 'alt_doc.xml' }] } }));
        secPool
          .intercept({ path: '/Archives/edgar/data/9100003/000910000326000001/alt_doc.xml', method: 'GET' })
          .reply(404, 'missing fallback');
        secPool
          .intercept({ path: '/Archives/edgar/data/9100004/000910000426000001/primary_doc.xml', method: 'GET' })
          .reply(500, 'upstream 500');
        secPool
          .intercept({ path: '/Archives/edgar/data/9100005/000910000526000001/primary_doc.xml', method: 'GET' })
          .replyWithError(new Error('getaddrinfo ENOTFOUND www.sec.gov'));
        secPool
          .intercept({ path: '/Archives/edgar/data/9100006/000910000626000001/primary_doc.xml', method: 'GET' })
          .reply(429, 'rate limited');

        await collectDays({ pool: db.signalsPool, client, days: ['2026-10-25'] });
      }

      const trackedRes = await db.signalsPool.query<{
        accession_no: string;
        attempt_count: number;
        permanent_failure: boolean;
      }>(
        `SELECT accession_no, attempt_count, permanent_failure
         FROM "signals".collector_filing_failures
         ORDER BY accession_no`,
      );
      expect(trackedRes.rows).toEqual([
        { accession_no: '0009100001-26-000001', attempt_count: 3, permanent_failure: true },
        { accession_no: '0009100002-26-000001', attempt_count: 3, permanent_failure: true },
        { accession_no: '0009100003-26-000001', attempt_count: 3, permanent_failure: true },
      ]);

      // Reset one accession cleanly, then reset all
      const clearedOne = await resetPermanentFailures(db.signalsPool, {
        accessionNo: '0009100002-26-000001',
      });
      expect(clearedOne.clearedCount).toBe(1);

      const remaining = await db.signalsPool.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM "signals".collector_filing_failures`,
      );
      expect(remaining.rows[0]?.cnt).toBe('2');

      // Test CLI script scripts/reset-permanent-failures.ts against throwaway DB (using signals_app URL & no secrets leaked)
      const cliOk = await execFileAsync(
        'npx',
        ['tsx', 'scripts/reset-permanent-failures.ts', '--all'],
        {
          shell: process.platform === 'win32',
          env: buildChildProcessEnv({
            DATABASE_URL: db.fetchUrl,
            SIGNALS_DATABASE_URL: db.signalsUrl,
          }),
          timeout: 15_000,
        },
      );
      expect(JSON.parse(cliOk.stdout.trim())).toEqual({
        ok: true,
        scope: 'all',
        clearedCount: 2,
      });

      const afterCli = await db.signalsPool.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM "signals".collector_filing_failures`,
      );
      expect(afterCli.rows[0]?.cnt).toBe('0');

      // CLI rejects invalid args without leaking DB URL
      let cliFailed = false;
      let cliErr = '';
      try {
        await execFileAsync(
          'npx',
          ['tsx', 'scripts/reset-permanent-failures.ts', '--accession', 'not-valid'],
          {
            shell: process.platform === 'win32',
            env: buildChildProcessEnv({
              DATABASE_URL: db.fetchUrl,
              SIGNALS_DATABASE_URL: db.signalsUrl,
            }),
            timeout: 15_000,
          },
        );
      } catch (err) {
        cliFailed = true;
        cliErr = (err as { stderr?: string }).stderr ?? '';
      }
      expect(cliFailed).toBe(true);
      expect(cliErr).toContain('Invalid accession_no format');
      expect(cliErr).not.toContain('postgres://');

      await client.close();
    } finally {
      await mockSec.close();
      await db.drop();
    }
  });

  it('tracks index_day for older filed_date rows, keeps first index_day, and sets partial_failure on count mismatch', async () => {
    const db = await createThrowawayTestDb();
    const mockSec = new MockAgent();
    mockSec.disableNetConnect();

    try {
      const secPool = mockSec.get('https://www.sec.gov');
      const rateGate = createPgSecRateGate(db.signalsPool, { sleepFn: async () => undefined });
      const client = new EdgarClient({
        secUserAgent: 'NamekartResearch/1.0 (ops@synthetic-test.invalid)',
        rateGate,
        maxRetries: 0,
        pauseOnBlockMs: 1,
        testHooks: {
          createDispatcher: () => mockSec,
          sleepFn: async () => undefined,
        },
      });

      const oldFiledXml = makeXml('9200001', 'Lagging Coissuer LLC');
      const regularXml = makeXml('9200002', 'Normal Timely Corp');

      // 1) Older filed_date (2026-10-06) appears inside newer daily index (2026-12-01)
      const idx20261201 = [
        IDX_HEADER,
        'D           Lagging Coissuer LLC                                          9200001     2026-10-06  edgar/data/9200001/0009200001-26-000001.txt',
        'D           Normal Timely Corp                                            9200002     2026-12-01  edgar/data/9200002/0009200002-26-000001.txt',
      ].join('\n');

      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261201.idx', method: 'GET' })
        .reply(200, idx20261201);
      secPool
        .intercept({ path: '/Archives/edgar/data/9200001/000920000126000001/primary_doc.xml', method: 'GET' })
        .reply(200, oldFiledXml);
      secPool
        .intercept({ path: '/Archives/edgar/data/9200002/000920000226000001/primary_doc.xml', method: 'GET' })
        .reply(200, regularXml);

      const day1Res = await collectDays({
        pool: db.signalsPool,
        client,
        days: ['2026-12-01'],
      });
      expect(day1Res.totalFailed).toBe(0);
      expect(day1Res.days[0]?.insertedNew).toBe(2);

      const row1 = await db.signalsPool.query<{
        filed_date: string;
        index_day: string;
      }>(
        `SELECT filed_date::text AS filed_date, index_day::text AS index_day
         FROM "signals".funding_events_public_v
         WHERE accession_no = '0009200001-26-000001'`,
      );
      expect(row1.rows[0]).toEqual({
        filed_date: '2026-10-06',
        index_day: '2026-12-01',
      });

      const run1 = await db.signalsPool.query<{ status: string; error_summary: string | null }>(
        `SELECT status, error_summary FROM "signals".collector_runs WHERE day = '2026-12-01' ORDER BY id DESC LIMIT 1`,
      );
      expect(run1.rows[0]).toEqual({ status: 'ok', error_summary: null });

      const entriesDay1: DailyIndexEntry[] = [
        {
          formType: 'D',
          companyName: 'Lagging Coissuer LLC',
          cik: '0009200001',
          dateFiled: '2026-10-06',
          fileName: 'edgar/data/9200001/0009200001-26-000001.txt',
          accessionNo: '0009200001-26-000001',
          directoryUrl: 'https://www.sec.gov/Archives/edgar/data/9200001/000920000126000001/',
          primaryXmlUrl: 'https://www.sec.gov/Archives/edgar/data/9200001/000920000126000001/primary_doc.xml',
          indexJsonUrl: 'https://www.sec.gov/Archives/edgar/data/9200001/000920000126000001/index.json',
        },
        {
          formType: 'D',
          companyName: 'Normal Timely Corp',
          cik: '0009200002',
          dateFiled: '2026-12-01',
          fileName: 'edgar/data/9200002/0009200002-26-000001.txt',
          accessionNo: '0009200002-26-000001',
          directoryUrl: 'https://www.sec.gov/Archives/edgar/data/9200002/000920000226000001/',
          primaryXmlUrl: 'https://www.sec.gov/Archives/edgar/data/9200002/000920000226000001/primary_doc.xml',
          indexJsonUrl: 'https://www.sec.gov/Archives/edgar/data/9200002/000920000226000001/index.json',
        },
      ];
      const cmpDay1 = await verifyIndexVsDbCounts(db.signalsPool, entriesDay1, ['2026-12-01']);
      expect(cmpDay1.matched).toBe(true);
      expect(cmpDay1.indexCount).toBe(2);
      expect(cmpDay1.dbCount).toBe(2);

      // 2) Duplicate accession in a second daily index (2026-12-02) keeps its first index_day (2026-12-01)
      const dupXmlDay2 = makeXml('9200003', 'Next Day Startup Inc');
      const idx20261202 = [
        IDX_HEADER,
        'D           Lagging Coissuer LLC                                          9200001     2026-10-06  edgar/data/9200001/0009200001-26-000001.txt',
        'D           Next Day Startup Inc                                          9200003     2026-12-02  edgar/data/9200003/0009200003-26-000001.txt',
      ].join('\n');

      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261202.idx', method: 'GET' })
        .reply(200, idx20261202);
      secPool
        .intercept({ path: '/Archives/edgar/data/9200003/000920000326000001/primary_doc.xml', method: 'GET' })
        .reply(200, dupXmlDay2);

      const day2Res = await collectDays({
        pool: db.signalsPool,
        client,
        days: ['2026-12-02'],
      });
      expect(day2Res.totalFailed).toBe(0);
      expect(day2Res.days[0]?.skippedExisting).toBe(1);
      expect(day2Res.days[0]?.insertedNew).toBe(1);

      const stillFirstIndex = await db.signalsPool.query<{ index_day: string }>(
        `SELECT index_day::text AS index_day FROM "signals".funding_events WHERE accession_no = '0009200001-26-000001'`,
      );
      expect(stillFirstIndex.rows[0]?.index_day).toBe('2026-12-01');

      const run2 = await db.signalsPool.query<{
        status: string;
        rows_by_type: Record<string, unknown>;
      }>(
        `SELECT status, rows_by_type FROM "signals".collector_runs WHERE day = '2026-12-02' ORDER BY id DESC LIMIT 1`,
      );
      expect(run2.rows[0]?.status).toBe('ok');
      expect(run2.rows[0]?.rows_by_type.other_index_day).toBe(1);
      expect(day2Res.days[0]?.countCheck?.matched).toBe(true);
      expect(day2Res.days[0]?.countCheck?.otherIndexDayAccessions).toEqual(['0009200001-26-000001']);

      // 2b) Earlier index_day (2026-11-27) collected AFTER 2026-12-01 moves index_day to LEAST ('2026-11-27'),
      //     and re-running 2026-12-01 still sees accession as present under other_index_day with status='ok'.
      const idx20261127 = [
        IDX_HEADER,
        'D           Lagging Coissuer LLC                                          9200001     2026-10-06  edgar/data/9200001/0009200001-26-000001.txt',
      ].join('\n');
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261127.idx', method: 'GET' })
        .reply(200, idx20261127);

      const earlierDayRes = await collectDays({
        pool: db.signalsPool,
        client,
        days: ['2026-11-27'],
      });
      expect(earlierDayRes.totalFailed).toBe(0);
      expect(earlierDayRes.days[0]?.fetched).toBe(0);
      expect(earlierDayRes.days[0]?.skippedExisting).toBe(1);
      expect(earlierDayRes.days[0]?.countCheck?.matched).toBe(true);
      expect(earlierDayRes.days[0]?.countCheck?.dbCount).toBe(1);

      const leastIndexRes = await db.signalsPool.query<{ index_day: string }>(
        `SELECT index_day::text AS index_day FROM "signals".funding_events WHERE accession_no = '0009200001-26-000001'`,
      );
      expect(leastIndexRes.rows[0]?.index_day).toBe('2026-11-27');

      // DB trigger from migration 010 also prevents moving index_day forward via raw SQL UPDATE
      await db.signalsPool.query(
        `UPDATE "signals".funding_events SET index_day = '2026-12-05' WHERE accession_no = '0009200001-26-000001'`,
      );
      const afterSqlUpdateRes = await db.signalsPool.query<{ index_day: string }>(
        `SELECT index_day::text AS index_day FROM "signals".funding_events WHERE accession_no = '0009200001-26-000001'`,
      );
      expect(afterSqlUpdateRes.rows[0]?.index_day).toBe('2026-11-27');

      // Re-run 2026-12-01 check: 0009200001-26-000001 now lives on 2026-11-27 -> reported as other_index_day, status='ok'
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261201.idx', method: 'GET' })
        .reply(200, idx20261201);
      const recheck20261201Res = await collectDays({
        pool: db.signalsPool,
        client,
        days: ['2026-12-01'],
      });
      expect(recheck20261201Res.days[0]?.countCheck).toMatchObject({
        matched: true,
        indexCount: 2,
        dbCount: 1,
        otherIndexDayCount: 1,
        otherIndexDayAccessions: ['0009200001-26-000001'],
        missingAccessions: [],
      });
      const runReCheck = await db.signalsPool.query<{ status: string }>(
        `SELECT status FROM "signals".collector_runs WHERE day = '2026-12-01' ORDER BY id DESC LIMIT 1`,
      );
      expect(runReCheck.rows[0]?.status).toBe('ok');

      // 3) Count mismatch with failed = 0 forces status = 'partial_failure' with sanitized error_summary
      await db.signalsPool.query(
        `INSERT INTO "signals".funding_events (
           accession_no, cik, company_name, normalized_name, form_type, filed_date, index_day, round_root_accession, raw_xml, source_url, orphan_amendment
         ) VALUES (
           '0009200999-26-000001', '0009200999', 'Unindexed Extra LLC', 'unindexed extra', 'D', '2026-12-03', '2026-12-03', '0009200999-26-000001', '<x/>', 'https://www.sec.gov/Archives/edgar/data/9200999/000920099926000001/primary_doc.xml', false
         )`,
      );
      const day3Xml = makeXml('9200004', 'Indexed Day Three Inc');
      const idx20261203 = [
        IDX_HEADER,
        'D           Indexed Day Three Inc                                         9200004     2026-12-03  edgar/data/9200004/0009200004-26-000001.txt',
      ].join('\n');
      secPool
        .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261203.idx', method: 'GET' })
        .reply(200, idx20261203);
      secPool
        .intercept({ path: '/Archives/edgar/data/9200004/000920000426000001/primary_doc.xml', method: 'GET' })
        .reply(200, day3Xml);

      const day3Res = await collectDays({
        pool: db.signalsPool,
        client,
        days: ['2026-12-03'],
      });
      expect(day3Res.totalFailed).toBe(0);

      const run3 = await db.signalsPool.query<{ status: string; error_summary: string | null }>(
        `SELECT status, error_summary FROM "signals".collector_runs WHERE day = '2026-12-03' ORDER BY id DESC LIMIT 1`,
      );
      expect(run3.rows[0]?.status).toBe('partial_failure');
      expect(run3.rows[0]?.error_summary).toContain('index-vs-DB count mismatch');
      expect(run3.rows[0]?.error_summary).not.toContain('postgres://');

      await client.close();
    } finally {
      await mockSec.close();
      await db.drop();
    }
  });
});
