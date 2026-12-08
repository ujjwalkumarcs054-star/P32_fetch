import { execFile } from 'node:child_process';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { MockAgent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildChildProcessEnv } from '../src/config.js';
import {
  collectDays,
  COLLECTOR_ADVISORY_LOCK_ID,
  countDailyIndexes,
  reconcileWeeklyIndex,
  recordCollectorRun,
  verifyIndexVsDbCounts,
} from '../src/p32/collector.js';
import { countNewNonFundEvents, storeParsedFormD } from '../src/p32/dedupe.js';
import { createPgSecRateGate, EdgarClient } from '../src/p32/edgar-client.js';
import { parseFormDXml } from '../src/p32/parser.js';
import { createPool } from '../src/shared/db.js';
import { createThrowawayTestDb, type ThrowawayTestDb } from './helpers/throwaway-db.js';

const IDX_HEADER = [
  'Description:           SYNTHETIC Daily Index of Forms (OFFLINE INTEGRATION TEST)',
  'Last Data Received:    Nov 11 2026',
  '',
  'Form Type   Company Name                                                  CIK         Date Filed  File Name',
  '---------------------------------------------------------------------------------------------------------------------------------------------',
].join('\n');

function syntheticXml(opts: {
  formType: 'D' | 'D/A';
  cik: string;
  companyName: string;
  isFund?: boolean;
  previousAccessionNo?: string;
}): string {
  const industry = opts.isFund ? 'Pooled Investment Fund' : 'Other Technology';
  const prevTag = opts.previousAccessionNo
    ? `<previousAccessionNumber>${opts.previousAccessionNo}</previousAccessionNumber>`
    : '';
  return `<?xml version="1.0"?>
<edgarSubmission>
  <submissionType>${opts.formType}</submissionType>
  <primaryIssuer>
    <cik>${opts.cik}</cik>
    <entityName>${opts.companyName}</entityName>
    <issuerAddress><city>Austin</city><stateOrCountry>TX</stateOrCountry></issuerAddress>
    <entityType>Corporation</entityType>
  </primaryIssuer>
  <relatedPersonsList>
    <relatedPersonInfo>
      <relatedPersonName><firstName>Grace</firstName><lastName>Hopper</lastName></relatedPersonName>
      <relatedPersonAddress><street1>10 Hidden St</street1><zipCode>78701</zipCode></relatedPersonAddress>
      <relatedPersonRelationshipList><relationship>Executive Officer</relationship></relatedPersonRelationshipList>
    </relatedPersonInfo>
  </relatedPersonsList>
  <offeringData>
    <industryGroup><industryGroupType>${industry}</industryGroupType></industryGroup>
    <typeOfFiling>
      <newOrAmendment><isAmendment>${opts.formType === 'D/A' ? 'true' : 'false'}</isAmendment>${prevTag}</newOrAmendment>
      <dateOfFirstSale><value>2026-11-01</value></dateOfFirstSale>
    </typeOfFiling>
    <offeringSalesAmounts><totalOfferingAmount>1000000</totalOfferingAmount><totalAmountSold>250000</totalAmountSold></offeringSalesAmounts>
    <investors><totalNumberAlreadyInvested>2</totalNumberAlreadyInvested></investors>
  </offeringData>
</edgarSubmission>`;
}

describe('Phase 6: P32 Postgres Integration (Throwaway DB, Offline Fixtures Only)', { timeout: 60_000 }, () => {
  let db: ThrowawayTestDb;

  beforeAll(async () => {
    db = await createThrowawayTestDb();
  });

  afterAll(async () => {
    if (db) {
      await db.drop();
    }
  });

  it('enforces signals_app SELECT/UPDATE-only on sec_rate_limit_state and denies fetch_app access to signals', async () => {
    // signals_app CAN read & update sec_rate_limit_state
    const sel = await db.signalsPool.query('SELECT id FROM "signals".sec_rate_limit_state WHERE id = 1');
    expect(sel.rowCount).toBe(1);
    const upd = await db.signalsPool.query(
      'UPDATE "signals".sec_rate_limit_state SET next_slot_at = next_slot_at WHERE id = 1',
    );
    expect(upd.rowCount).toBe(1);

    // signals_app CANNOT INSERT or DELETE sec_rate_limit_state
    await expect(
      db.signalsPool.query('INSERT INTO "signals".sec_rate_limit_state (id) VALUES (2)'),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      db.signalsPool.query('DELETE FROM "signals".sec_rate_limit_state WHERE id = 1'),
    ).rejects.toThrow(/permission denied/i);

    // fetch_app CANNOT touch anything in signals schema
    await expect(
      db.fetchPool.query('SELECT * FROM "signals".funding_events LIMIT 1'),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      db.fetchPool.query('SELECT * FROM "signals".sec_rate_limit_state WHERE id = 1'),
    ).rejects.toThrow(/permission denied/i);
  });

  it('enforces cross-process <= 3 req/s rate limit and shared 403/429 pause across racing Postgres clients', async () => {
    const poolA = createPool(db.signalsUrl);
    const poolB = createPool(db.signalsUrl);
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    mockAgent
      .get('https://www.sec.gov')
      .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261108.idx', method: 'GET' })
      .reply(404, '')
      .times(6);

    try {
      await db.signalsPool.query(
        `UPDATE "signals".sec_rate_limit_state SET next_slot_at = '-infinity', pause_until = '-infinity' WHERE id = 1`,
      );

      const clientA = new EdgarClient({
        secUserAgent: 'NamekartGateTest/1.0 (gate@example.invalid)',
        rateGate: createPgSecRateGate(poolA),
        maxRps: 3, // default SEC rate (the ceiling is 10); this test checks the combined rate across two clients
        testHooks: { createDispatcher: () => mockAgent },
      });
      const clientB = new EdgarClient({
        secUserAgent: 'NamekartGateTest/1.0 (gate@example.invalid)',
        rateGate: createPgSecRateGate(poolB),
        maxRps: 3,
        testHooks: { createDispatcher: () => mockAgent },
      });

      const t0 = performance.now();
      await Promise.all([
        clientA.fetchDailyIndex('2026-11-08'),
        clientB.fetchDailyIndex('2026-11-08'),
        clientA.fetchDailyIndex('2026-11-08'),
        clientB.fetchDailyIndex('2026-11-08'),
        clientA.fetchDailyIndex('2026-11-08'),
        clientB.fetchDailyIndex('2026-11-08'),
      ]);
      const elapsedMs = performance.now() - t0;

      // 6 combined requests at 3 req/s requires >= 5 * 334ms = 1670ms (allow minor timer jitter >= 1500ms)
      expect(elapsedMs).toBeGreaterThanOrEqual(1500);

      // Shared 403/429 pause test: client A gets 429, triggering pauseUntil which delays client B
      await db.signalsPool.query(
        `UPDATE "signals".sec_rate_limit_state SET next_slot_at = '-infinity', pause_until = '-infinity' WHERE id = 1`,
      );

      const pausedAgent = new MockAgent();
      pausedAgent.disableNetConnect();
      const secP = pausedAgent.get('https://www.sec.gov');
      secP.intercept({ path: '/Archives/edgar/data/1/blocked.xml', method: 'GET' }).reply(429, 'Rate limited');
      secP.intercept({ path: '/Archives/edgar/data/1/blocked.xml', method: 'GET' }).reply(200, '<ok/>');
      secP.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261108.idx', method: 'GET' }).reply(404, '');

      const slowClientA = new EdgarClient({
        secUserAgent: 'NamekartGateTest/1.0 (gate@example.invalid)',
        rateGate: createPgSecRateGate(poolA),
        pauseOnBlockMs: 1200,
        maxRetries: 1,
        testHooks: { createDispatcher: () => pausedAgent },
      });
      const slowClientB = new EdgarClient({
        secUserAgent: 'NamekartGateTest/1.0 (gate@example.invalid)',
        rateGate: createPgSecRateGate(poolB),
        pauseOnBlockMs: 1200,
        testHooks: { createDispatcher: () => pausedAgent },
      });

      const pauseStart = performance.now();
      const [resA, resB] = await Promise.all([
        slowClientA.getText('https://www.sec.gov/Archives/edgar/data/1/blocked.xml'),
        (async () => {
          // Slight offset so B acquires slot right after A hits 429 and sets shared pause_until
          await new Promise((r) => setTimeout(r, 150));
          return slowClientB.fetchDailyIndex('2026-11-08');
        })(),
      ]);
      const pauseElapsed = performance.now() - pauseStart;
      expect(resA.body).toBe('<ok/>');
      expect(resB.skipped).toBe(true);
      expect(pauseElapsed).toBeGreaterThanOrEqual(1050);

      await pausedAgent.close();
    } finally {
      await mockAgent.close();
      await poolA.end();
      await poolB.end();
    }
  });

  it('prevents concurrent collector runs via pg_try_advisory_lock with zero writes', async () => {
    const holderClient = await db.signalsPool.connect();
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();

    try {
      const beforeRuns = await db.signalsPool.query('SELECT COUNT(*)::int AS c FROM "signals".collector_runs');
      const lockRes = await holderClient.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [COLLECTOR_ADVISORY_LOCK_ID],
      );
      expect(lockRes.rows[0]?.acquired).toBe(true);

      const client = new EdgarClient({
        secUserAgent: 'NamekartCollector/1.0 (ops@example.invalid)',
        rateGate: createPgSecRateGate(db.signalsPool),
        testHooks: { createDispatcher: () => mockAgent },
      });

      const secondRun = await collectDays({
        pool: db.signalsPool,
        client,
        days: ['2026-11-09'],
      });
      expect(secondRun.exitedDueToLock).toBe(true);
      expect(secondRun.days).toEqual([]);

      const afterRuns = await db.signalsPool.query('SELECT COUNT(*)::int AS c FROM "signals".collector_runs');
      expect(afterRuns.rows[0]!.c).toBe(beforeRuns.rows[0]!.c);
    } finally {
      await holderClient.query('SELECT pg_advisory_unlock($1)', [COLLECTOR_ADVISORY_LOCK_ID]);
      holderClient.release();
      await mockAgent.close();
    }
  });

  it('handles partial failure mismatch + retry, 4-index counts, idempotent 3-day ingest, and orphan D/A re-linking', async () => {
    await db.signalsPool.query(
      `UPDATE "signals".sec_rate_limit_state SET next_slot_at = '-infinity', pause_until = '-infinity' WHERE id = 1`,
    );

    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    const secPool = mockAgent.get('https://www.sec.gov');

    const idxNov09 = [
      IDX_HEADER,
      'D           Acme Tech Corp                                                1000001     2026-11-09  edgar/data/1000001/0001000001-26-000001.txt',
      'D           Alpha Fund LP                                                 1000002     2026-11-09  edgar/data/1000002/0001000002-26-000002.txt',
    ].join('\n');
    const idxNov10 = [
      IDX_HEADER,
      'D/A         Acme Tech Corp                                                1000001     2026-11-10  edgar/data/1000001/0001000001-26-000003.txt',
    ].join('\n');
    const idxNov11 = [
      IDX_HEADER,
      'D           Beta Robotics Inc                                             1000003     2026-11-11  edgar/data/1000003/0001000003-26-000004.txt',
    ].join('\n');

    let failBetaXmlOnce = true;

    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261108.idx', method: 'GET' }).reply(404, '').persist();
    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261109.idx', method: 'GET' }).reply(200, idxNov09).persist();
    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261110.idx', method: 'GET' }).reply(200, idxNov10).persist();
    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261111.idx', method: 'GET' }).reply(200, idxNov11).persist();

    secPool
      .intercept({ path: '/Archives/edgar/data/1000001/000100000126000001/primary_doc.xml', method: 'GET' })
      .reply(200, syntheticXml({ formType: 'D', cik: '1000001', companyName: 'Acme Tech Corp' }))
      .persist();
    secPool
      .intercept({ path: '/Archives/edgar/data/1000002/000100000226000002/primary_doc.xml', method: 'GET' })
      .reply(200, syntheticXml({ formType: 'D', cik: '1000002', companyName: 'Alpha Fund LP', isFund: true }))
      .persist();
    secPool
      .intercept({ path: '/Archives/edgar/data/1000001/000100000126000003/primary_doc.xml', method: 'GET' })
      .reply(200, syntheticXml({ formType: 'D/A', cik: '1000001', companyName: 'Acme Tech Corp', previousAccessionNo: '0001000001-26-000001' }))
      .persist();
    secPool
      .intercept({ path: '/Archives/edgar/data/1000003/000100000326000004/primary_doc.xml', method: 'GET' })
      .reply(() => {
        if (failBetaXmlOnce) {
          failBetaXmlOnce = false;
          return { statusCode: 500, data: 'Upstream temp error' };
        }
        return {
          statusCode: 200,
          data: syntheticXml({ formType: 'D', cik: '1000003', companyName: 'Beta Robotics Inc' }),
        };
      })
      .persist();

    const rateGate = createPgSecRateGate(db.signalsPool);
    const client = new EdgarClient({
      secUserAgent: 'NamekartCollector/1.0 (ops@example.invalid)',
      rateGate,
      maxRetries: 0,
      testHooks: { createDispatcher: () => mockAgent },
    });

    const days = ['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11'];

    try {
      const idxCount = await countDailyIndexes(client, days);
      expect(idxCount.skippedDays).toBe(1);
      expect(idxCount.totalFormD).toBe(4);

      // Run 1: Beta Robotics XML fails with 500 -> partial failure must report mismatch
      const run1 = await collectDays({ pool: db.signalsPool, client, days });
      expect(run1.totalFailed).toBe(1);
      const cmpFail = await verifyIndexVsDbCounts(db.signalsPool, idxCount.entries, days);
      expect(cmpFail.matched).toBe(false);
      expect(cmpFail.indexCount).toBe(4);
      expect(cmpFail.dbCount).toBe(3);
      expect(cmpFail.missingAccessions).toEqual(['0001000003-26-000004']);

      // Run 2: retries failed filing automatically, skips already-ingested 3 rows
      const run2 = await collectDays({ pool: db.signalsPool, client, days });
      expect(run2.totalFailed).toBe(0);
      const cmpOk = await verifyIndexVsDbCounts(db.signalsPool, idxCount.entries, days);
      expect(cmpOk.matched).toBe(true);
      expect(cmpOk.dbCount).toBe(4);

      // Run 3: completely idempotent re-run inserts 0 new rows
      const run3 = await collectDays({ pool: db.signalsPool, client, days });
      expect(run3.days.every((d) => d.insertedNew === 0 && d.insertedAmendment === 0)).toBe(true);

      // Default non-fund new events count: Acme Tech (D) + Beta Robotics (D) = 2 (excludes Alpha Fund & D/A)
      expect(await countNewNonFundEvents(db.signalsPool)).toBe(2);

      // Orphan D/A arrives BEFORE root D: creates stub (orphan_amendment=true) that NEVER counts as new event
      const orphanDaXml = syntheticXml({
        formType: 'D/A',
        cik: '1000099',
        companyName: 'Gamma Nano Inc',
        previousAccessionNo: '0001000099-26-000090',
      });
      const orphanRes = await storeParsedFormD(db.signalsPool, {
        accessionNo: '0001000099-26-000091',
        filedDate: '2026-11-12',
        rawXml: orphanDaXml,
        sourceUrl: 'https://www.sec.gov/Archives/edgar/data/1000099/000100009926000091/primary_doc.xml',
        parsed: parseFormDXml(orphanDaXml),
      });
      expect(orphanRes.orphanStubCreated).toBe(true);
      expect(orphanRes.roundRootAccession).toBe('0001000099-26-000090');
      expect(await countNewNonFundEvents(db.signalsPool)).toBe(2); // stub never counts as new event!

      // Root D arrives later: promotes stub (orphan_amendment=false), preserves round_root link, counts as 1 new event
      const rootDXml = syntheticXml({
        formType: 'D',
        cik: '1000099',
        companyName: 'Gamma Nano Inc',
      });
      const promotedRes = await storeParsedFormD(db.signalsPool, {
        accessionNo: '0001000099-26-000090',
        filedDate: '2026-11-01',
        rawXml: rootDXml,
        sourceUrl: 'https://www.sec.gov/Archives/edgar/data/1000099/000100009926000090/primary_doc.xml',
        parsed: parseFormDXml(rootDXml),
      });
      expect(promotedRes.outcome).toBe('promoted_orphan_root');
      expect(await countNewNonFundEvents(db.signalsPool)).toBe(3);

      const roundRows = await db.signalsPool.query<{ accession_no: string; orphan_amendment: boolean }>(
        `SELECT accession_no, orphan_amendment FROM "signals".funding_rounds_v WHERE round_root_accession = '0001000099-26-000090'`,
      );
      expect(roundRows.rows).toHaveLength(1);
      // funding_rounds_v is keyed by the round root D (migration 013), not by the latest D/A
      expect(roundRows.rows[0]).toEqual({
        accession_no: '0001000099-26-000090',
        orphan_amendment: false,
      });

      // Chained orphan D/A promotion: D/A #2 arrives first creating stub for #1,
      // then #1 arrives as a D/A pointing to #0, then #0 arrives as D.
      const chainDa2Xml = syntheticXml({
        formType: 'D/A',
        cik: '1000199',
        companyName: 'Delta Chain Bio Inc',
        previousAccessionNo: '0001000199-26-000001',
      });
      const da2Res = await storeParsedFormD(db.signalsPool, {
        accessionNo: '0001000199-26-000002',
        filedDate: '2026-12-01',
        indexDay: '2026-12-01',
        rawXml: chainDa2Xml,
        sourceUrl: 'https://www.sec.gov/Archives/edgar/data/1000199/000100019926000002/primary_doc.xml',
        parsed: parseFormDXml(chainDa2Xml),
      });
      expect(da2Res.orphanStubCreated).toBe(true);
      expect(da2Res.roundRootAccession).toBe('0001000199-26-000001');
      expect(await countNewNonFundEvents(db.signalsPool)).toBe(3);

      // Placeholder #1 arrives as D/A (pointing to #0): replaces stub #1, re-links #2 -> #0, never counts as new D
      const chainDa1Xml = syntheticXml({
        formType: 'D/A',
        cik: '1000199',
        companyName: 'Delta Chain Bio Inc',
        previousAccessionNo: '0001000199-26-000000',
      });
      const da1Res = await storeParsedFormD(db.signalsPool, {
        accessionNo: '0001000199-26-000001',
        filedDate: '2026-11-27',
        indexDay: '2026-11-27',
        rawXml: chainDa1Xml,
        sourceUrl: 'https://www.sec.gov/Archives/edgar/data/1000199/000100019926000001/primary_doc.xml',
        parsed: parseFormDXml(chainDa1Xml),
      });
      expect(da1Res.outcome).toBe('inserted_amendment');
      expect(da1Res.promotedOrphanStub).toBe(true);
      expect(da1Res.orphanStubCreated).toBe(true); // created stub for #0
      expect(da1Res.roundRootAccession).toBe('0001000199-26-000000');
      expect(await countNewNonFundEvents(db.signalsPool)).toBe(3);

      // Re-ingesting #1 must be idempotent and never double count
      const da1DupRes = await storeParsedFormD(db.signalsPool, {
        accessionNo: '0001000199-26-000001',
        filedDate: '2026-11-27',
        indexDay: '2026-11-27',
        rawXml: chainDa1Xml,
        sourceUrl: 'https://www.sec.gov/Archives/edgar/data/1000199/000100019926000001/primary_doc.xml',
        parsed: parseFormDXml(chainDa1Xml),
      });
      expect(da1DupRes.outcome).toBe('already_exists');

      // Root #0 arrives as Form D: promotes stub #0, full chain (#0, #1, #2) shares root #0, count = +1 once (4 total)
      const chainD0Xml = syntheticXml({
        formType: 'D',
        cik: '1000199',
        companyName: 'Delta Chain Bio Inc',
      });
      const d0Res = await storeParsedFormD(db.signalsPool, {
        accessionNo: '0001000199-26-000000',
        filedDate: '2026-11-18',
        indexDay: '2026-11-18',
        rawXml: chainD0Xml,
        sourceUrl: 'https://www.sec.gov/Archives/edgar/data/1000199/000100019926000000/primary_doc.xml',
        parsed: parseFormDXml(chainD0Xml),
      });
      expect(d0Res.outcome).toBe('promoted_orphan_root');
      expect(await countNewNonFundEvents(db.signalsPool)).toBe(4);

      const relinkedChain = await db.signalsPool.query<{
        accession_no: string;
        form_type: string;
        orphan_amendment: boolean;
        previous_accession_no: string | null;
        round_root_accession: string;
      }>(
        `SELECT accession_no, form_type, orphan_amendment, previous_accession_no, round_root_accession
         FROM "signals".funding_events
         WHERE cik = '0001000199'
         ORDER BY accession_no ASC`,
      );
      expect(relinkedChain.rows).toEqual([
        {
          accession_no: '0001000199-26-000000',
          form_type: 'D',
          orphan_amendment: false,
          previous_accession_no: null,
          round_root_accession: '0001000199-26-000000',
        },
        {
          accession_no: '0001000199-26-000001',
          form_type: 'D/A',
          orphan_amendment: false,
          previous_accession_no: '0001000199-26-000000',
          round_root_accession: '0001000199-26-000000',
        },
        {
          accession_no: '0001000199-26-000002',
          form_type: 'D/A',
          orphan_amendment: false,
          previous_accession_no: '0001000199-26-000001',
          round_root_accession: '0001000199-26-000000',
        },
      ]);
    } finally {
      await mockAgent.close();
    }
  });

  it('enforces weekly reconciliation safety guards (abort on error, empty, truncated, >5%; flag & reappear clear)', async () => {
    await db.signalsPool.query(
      `UPDATE "signals".sec_rate_limit_state SET next_slot_at = '-infinity', pause_until = '-infinity' WHERE id = 1`,
    );

    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    const secPool = mockAgent.get('https://www.sec.gov');

    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.fail.idx', method: 'GET' }).reply(500, 'err');
    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.empty.idx', method: 'GET' }).reply(200, '');
    secPool
      .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.trunc.idx', method: 'GET' })
      .reply(200, `${IDX_HEADER}\nD  TruncatedLineWithoutCikOrFilename`);

    // 4 rows exist in 2026-11-09..2026-11-11; missing 1 of 4 = 25% > 5% threshold -> must abort!
    const missingOneIdx = [
      IDX_HEADER,
      'D           Acme Tech Corp                                                1000001     2026-11-09  edgar/data/1000001/0001000001-26-000001.txt',
      'D           Alpha Fund LP                                                 1000002     2026-11-09  edgar/data/1000002/0001000002-26-000002.txt',
      'D/A         Acme Tech Corp                                                1000001     2026-11-10  edgar/data/1000001/0001000001-26-000003.txt',
    ].join('\n');
    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.over5pct.idx', method: 'GET' }).reply(200, missingOneIdx).times(2);

    // Full weekly index restored
    const fullWeeklyIdx = [
      missingOneIdx,
      'D           Beta Robotics Inc                                             1000003     2026-11-11  edgar/data/1000003/0001000003-26-000004.txt',
    ].join('\n');
    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.reappear.idx', method: 'GET' }).reply(200, fullWeeklyIdx);

    const client = new EdgarClient({
      secUserAgent: 'NamekartCollector/1.0 (ops@example.invalid)',
      rateGate: createPgSecRateGate(db.signalsPool),
      maxRetries: 0,
      testHooks: { createDispatcher: () => mockAgent },
    });

    try {
      for (const badPath of ['form.fail.idx', 'form.empty.idx', 'form.trunc.idx', 'form.over5pct.idx']) {
        const res = await reconcileWeeklyIndex({
          pool: db.signalsPool,
          client,
          weeklyIndexUrl: `https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/${badPath}`,
          windowStart: '2026-11-09',
          windowEnd: '2026-11-11',
        });
        expect(res.aborted).toBe(true);
        expect(res.flaggedCount).toBe(0);
      }

      // Check aborts were recorded in collector_runs and ZERO rows flagged deleted
      const abortRuns = await db.signalsPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "signals".collector_runs WHERE run_type = 'weekly_reconcile' AND status = 'aborted'`,
      );
      expect(abortRuns.rows[0]!.cnt).toBeGreaterThanOrEqual(4);

      const activeBefore = await db.signalsPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "signals".funding_events WHERE deleted_in_sec_index = true`,
      );
      expect(activeBefore.rows[0]!.cnt).toBe(0);

      // Allow 1/4 = 25% explicitly when threshold allows it -> marks deleted_in_sec_index=true, never deletes row
      const flagRes = await reconcileWeeklyIndex({
        pool: db.signalsPool,
        client,
        weeklyIndexUrl: 'https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/form.over5pct.idx',
        windowStart: '2026-11-09',
        windowEnd: '2026-11-11',
        maxDeleteRatio: 0.3,
      });
      expect(flagRes.aborted).toBe(false);
      expect(flagRes.flaggedCount).toBe(1);

      const betaRow = await db.signalsPool.query<{ deleted_in_sec_index: boolean }>(
        `SELECT deleted_in_sec_index FROM "signals".funding_events WHERE accession_no = '0001000003-26-000004'`,
      );
      expect(betaRow.rowCount).toBe(1); // never deleted!
      expect(betaRow.rows[0]!.deleted_in_sec_index).toBe(true);

      // Reappearing in rebuilt index clears deleted_in_sec_index cleanly
      const restoreRes = await reconcileWeeklyIndex({
        pool: db.signalsPool,
        client,
        weeklyIndexUrl: 'https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/form.reappear.idx',
        windowStart: '2026-11-09',
        windowEnd: '2026-11-11',
      });
      expect(restoreRes.aborted).toBe(false);
      expect(restoreRes.restoredCount).toBe(1);

      const betaRestored = await db.signalsPool.query<{ deleted_in_sec_index: boolean }>(
        `SELECT deleted_in_sec_index FROM "signals".funding_events WHERE accession_no = '0001000003-26-000004'`,
      );
      expect(betaRestored.rows[0]!.deleted_in_sec_index).toBe(false);
    } finally {
      await mockAgent.close();
    }
  });

  it('refuses server startup when expected migration 004 row is missing from schema_migrations', async () => {
    const execFileAsync = promisify(execFile);
    // Point subprocess at a valid fetch_app pool where migration 004 row is temporarily hidden in a separate schema?
    // Create a temporary throwaway DB WITHOUT migrations applied!
    const migUrlObj = new URL(db.migrationUrl);
    const adminBase = new URL(db.migrationUrl);
    adminBase.pathname = '/postgres';
    const adminPool = createPool(adminBase.toString());
    const unmigratedDb = `${db.dbName}_unmig`;
    const secretPw = migUrlObj.password;

    await adminPool.query(`CREATE DATABASE "${unmigratedDb}"`);
    const unmigFetchUrl = new URL(db.fetchUrl);
    unmigFetchUrl.pathname = `/${unmigratedDb}`;

    try {
      let exitCode = 0;
      let combined = '';
      try {
        await execFileAsync(
          process.execPath,
          ['--import', 'tsx', path.resolve('src/server.ts')],
          {
            env: buildChildProcessEnv({
              DATABASE_URL: unmigFetchUrl.toString(),
              METRICS_TOKEN: 'dummy_metrics_token_for_startup_test',
            }),
            timeout: 10_000,
          },
        );
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        exitCode = typeof e.code === 'number' ? e.code : 1;
        combined = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
      }

      expect(exitCode).not.toBe(0);
      expect(combined).toContain('013_funding_rounds_root_identity.sql');
      if (secretPw) {
        expect(combined).not.toContain(secretPw);
      }
    } finally {
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [unmigratedDb],
      );
      await adminPool.query(`DROP DATABASE IF EXISTS "${unmigratedDb}"`);
      await adminPool.end();
    }
  });

  it('sanitizes error_summary before writing directly into raw signals.collector_runs', async () => {
    const rawSecretUrl = 'postgres://user:raw_write_secret@host/db';
    await recordCollectorRun(db.signalsPool, {
      day: '2026-10-08',
      runType: 'daily',
      status: 'aborted',
      rowsByType: { D: 0 },
      fetched: 0,
      parsed: 0,
      failed: 1,
      durationMs: 12,
      errorSummary: `Direct write failure ${rawSecretUrl}`,
    });

    const rawRes = await db.signalsPool.query<{ error_summary: string | null }>(
      `SELECT error_summary FROM "signals".collector_runs WHERE day = '2026-10-08' ORDER BY id DESC LIMIT 1`,
    );
    const written = rawRes.rows[0]?.error_summary ?? '';
    expect(written).not.toContain('raw_write_secret');
    expect(written).not.toContain(rawSecretUrl);
    expect(written).toContain('[REDACTED_DB_URL]');
  });
});
