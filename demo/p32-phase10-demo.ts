import { MockAgent } from 'undici';
import { type AppConfig, withDefaults } from '../src/config.js';
import { createPgSecRateGate, EdgarClient } from '../src/p32/edgar-client.js';
import { runSchedulerCycle, SchedulerStaleTracker } from '../src/p32/scheduler.js';
import { buildServer } from '../src/server.js';
import { generateRawToken, hashToken, type TokenStore } from '../src/shared/auth.js';
import { createThrowawayTestDb } from '../tests/helpers/throwaway-db.js';

const IDX_HEADER = [
  'Description:           SYNTHETIC Daily Index of Forms (OFFLINE PHASE 10 DEMO)',
  'Last Data Received:    Oct 20 2026',
  '',
  'Form Type   Company Name                                                  CIK         Date Filed  File Name',
  '---------------------------------------------------------------------------------------------------------------------------------------------',
].join('\n');

function makeSyntheticXml(cik: string, name: string): string {
  return `<?xml version="1.0"?>
<edgarSubmission>
  <submissionType>D</submissionType>
  <primaryIssuer>
    <cik>${cik}</cik>
    <entityName>${name}</entityName>
    <issuerAddress><city>Austin</city><stateOrCountry>TX</stateOrCountry></issuerAddress>
    <entityType>Corporation</entityType>
  </primaryIssuer>
  <offeringData>
    <industryGroup><industryGroupType>Other Technology</industryGroupType></industryGroup>
    <typeOfFiling><newOrAmendment><isAmendment>false</isAmendment></newOrAmendment></typeOfFiling>
    <offeringSalesAmounts><totalOfferingAmount>2000000</totalOfferingAmount><totalAmountSold>1000000</totalAmountSold></offeringSalesAmounts>
    <signatureBlock><authorizedRepresentative>false</authorizedRepresentative></signatureBlock>
  </offeringData>
</edgarSubmission>`;
}

async function main(): Promise<void> {
  const db = await createThrowawayTestDb();
  const secMock = new MockAgent();
  secMock.disableNetConnect();
  const secOrigin = secMock.get('https://www.sec.gov');

  const slackPayloads: string[] = [];
  const slackMock = new MockAgent();
  slackMock.disableNetConnect();
  slackMock
    .get('https://hooks.slack.com')
    .intercept({ path: '/services/T000/B000/DEMO_FAKE_WEBHOOK', method: 'POST' })
    .reply((req) => {
      slackPayloads.push(String(req.body ?? ''));
      return { statusCode: 200, data: 'ok' };
    })
    .persist();

  const opsToken = generateRawToken();
  const tokenStore: TokenStore = {
    async listActiveTokens() {
      return [
        {
          caller_name: 'phase10-ops-demo',
          token_hash: hashToken(opsToken),
          allowed_modes: ['static'],
          requests_per_minute: 100,
          render_budget_per_day: 0,
          max_bytes: 5 * 1024 * 1024,
          scopes: ['signals:ops'],
        },
      ];
    },
  };

  const config: AppConfig = withDefaults({
    port: 0,
    host: '127.0.0.1',
    logLevel: 'silent',
    databaseUrl: db.fetchUrl,
    signalsRoDatabaseUrl: db.signalsRoUrl,
    botInfoUrl: 'https://example.com/bot',
    userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
    defaultTimeoutMs: 5000,
    renderDefaultTimeoutMs: 5000,
    maxTimeoutMs: 10000,
    defaultMaxBytes: 1024 * 1024,
    maxDecompressedBytes: 5 * 1024 * 1024,
    browserMaxConcurrent: 1,
    browserMaxQueue: 2,
    browserRecyclePages: 50,
    browserRecycleMinutes: 30,
    shotsDir: './.demo-shots-p10',
    shotsMaxBytes: 10 * 1024 * 1024,
    domainMinIntervalMs: 2000,
    robotsCacheTtlMs: 60000,
    metricsToken: 'demo_metrics_token_123',
    p32SchedulerEnabled: false,
    p32SchedulerDailyHourUtc: 6,
    p32SchedulerWeeklyHourUtc: 7,
    p32Environment: 'demo',
    slackAlertWebhookUrl: 'https://hooks.slack.com/services/T000/B000/DEMO_FAKE_WEBHOOK',
  });

  const app = await buildServer({
    config,
    pool: db.fetchPool,
    signalsRoPool: db.signalsRoPool,
    tokenStore,
    healthCheck: async () => true,
  });

  try {
    const rateGate = createPgSecRateGate(db.signalsPool, { sleepFn: async () => undefined });
    const client = new EdgarClient({
      secUserAgent: 'NamekartResearch/1.0 (ops@synthetic-demo.invalid)',
      rateGate,
      maxRetries: 0,
      pauseOnBlockMs: 1,
      testHooks: {
        createDispatcher: () => secMock,
        sleepFn: async () => undefined,
      },
    });

    // Cycle 1: Startup >24h catch-up scans 3 synthetic days (2026-10-18..20)
    secOrigin
      .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261018.idx', method: 'GET' })
      .reply(404, 'Sunday');
    secOrigin
      .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261019.idx', method: 'GET' })
      .reply(
        200,
        [
          IDX_HEADER,
          'D   Demo Robotics One Inc   0008100001   20261019   edgar/data/8100001/0008100001-26-000001.txt',
        ].join('\n'),
      );
    secOrigin
      .intercept({ path: '/Archives/edgar/data/8100001/000810000126000001/primary_doc.xml', method: 'GET' })
      .reply(200, makeSyntheticXml('8100001', 'Demo Robotics One Inc'));

    secOrigin
      .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261020.idx', method: 'GET' })
      .reply(
        200,
        [
          IDX_HEADER,
          'D   Demo Silicon Two Inc    0008100002   20261020   edgar/data/8100002/0008100002-26-000001.txt',
        ].join('\n'),
      );
    secOrigin
      .intercept({ path: '/Archives/edgar/data/8100002/000810000226000001/primary_doc.xml', method: 'GET' })
      .reply(500, 'Synthetic 500 (>5% failed on 1-row day -> 1 ops alert)');

    const t0 = new Date('2026-10-21T08:00:00.000Z');
    const c1 = await runSchedulerCycle(
      {
        pool: db.signalsPool,
        client,
        dailyHourUtc: 6,
        weeklyHourUtc: 7,
        environment: 'demo',
        slackWebhookUrl: 'https://hooks.slack.com/services/T000/B000/DEMO_FAKE_WEBHOOK',
        nowFn: () => t0,
        alertTestHooks: { dispatcher: slackMock },
      },
      new SchedulerStaleTracker(t0.getTime()),
    );
    console.log('1. Startup catch-up scheduler cycle:', JSON.stringify(c1, null, 2));
    console.log('2. Internal ops Slack alert payload sent:', slackPayloads[0] ?? 'none');

    // Cycle 2: Immediate restart respects 6h attempt spacing
    const tPlus1h = new Date(t0.getTime() + 60 * 60 * 1000);
    await db.signalsPool.query(`UPDATE "signals".collector_runs SET ran_at = $1`, [t0.toISOString()]);
    const c2 = await runSchedulerCycle(
      {
        pool: db.signalsPool,
        client,
        dailyHourUtc: 6,
        weeklyHourUtc: 7,
        environment: 'demo',
        slackWebhookUrl: null,
        nowFn: () => tPlus1h,
      },
      new SchedulerStaleTracker(tPlus1h.getTime()),
    );
    console.log('3. Restart 1h later decision:', c2.dailyDecision);

    // Check /v1/collector/status & /metrics
    const statusRes = await app.inject({
      method: 'GET',
      url: '/v1/collector/status',
      headers: { authorization: `Bearer ${opsToken}` },
    });
    console.log('4. GET /v1/collector/status:', statusRes.body);

    const metricsRes = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: `Bearer ${config.metricsToken}` },
    });
    const p32MetricLines = metricsRes.body
      .split('\n')
      .filter((line) => line.includes('p32_collector_'));
    console.log('5. GET /metrics (P32 gauges):\n' + p32MetricLines.join('\n'));

    await client.close();
  } finally {
    await app.close();
    await secMock.close();
    await slackMock.close();
    await db.drop();
  }
}

main().catch((err) => {
  console.error('Phase 10 demo failed:', err);
  process.exit(1);
});
