import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { MockAgent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AppConfig, withDefaults } from '../src/config.js';
import { enumerateCalendarDays, runBackfill } from '../src/p32/collector.js';
import { countNewNonFundEvents, storeParsedFormD } from '../src/p32/dedupe.js';
import { createPgSecRateGate, EdgarClient } from '../src/p32/edgar-client.js';
import { parseFormDXml } from '../src/p32/parser.js';
import { escapeCsvCell, escapeIlikePattern, MAX_CSV_ROWS } from '../src/p32/routes.js';
import { buildServer } from '../src/server.js';
import { generateRawToken, hashToken, type TokenStore } from '../src/shared/auth.js';
import { createThrowawayTestDb, type ThrowawayTestDb } from './helpers/throwaway-db.js';

const IDX_HEADER = [
  'Description:           SYNTHETIC Daily Index of Forms (OFFLINE PHASE 7 QUERY API & BACKFILL TEST)',
  'Last Data Received:    Nov 11 2026',
  '',
  'Form Type   Company Name                                                  CIK         Date Filed  File Name',
  '---------------------------------------------------------------------------------------------------------------------------------------------',
].join('\n');

function makeFormDXml(opts: {
  formType: 'D' | 'D/A';
  cik: string;
  companyName: string;
  industry?: string;
  state?: string;
  offeringAmount?: string;
  previousAccessionNo?: string;
}): string {
  const prevTag = opts.previousAccessionNo
    ? `<previousAccessionNumber>${opts.previousAccessionNo}</previousAccessionNumber>`
    : '';
  return `<?xml version="1.0"?>
<edgarSubmission>
  <submissionType>${opts.formType}</submissionType>
  <primaryIssuer>
    <cik>${opts.cik}</cik>
    <entityName>${opts.companyName}</entityName>
    <issuerAddress><city>Austin</city><stateOrCountry>${opts.state ?? 'TX'}</stateOrCountry></issuerAddress>
    <entityType>Corporation</entityType>
  </primaryIssuer>
  <relatedPersonsList>
    <relatedPersonInfo>
      <relatedPersonName><firstName>SecretRelated</firstName><lastName>PersonName</lastName></relatedPersonName>
      <relatedPersonAddress><street1>742 Evergreen Terrace</street1><zipCode>78701</zipCode></relatedPersonAddress>
      <relatedPersonRelationshipList><relationship>Director</relationship></relatedPersonRelationshipList>
    </relatedPersonInfo>
  </relatedPersonsList>
  <offeringData>
    <industryGroup><industryGroupType>${opts.industry ?? 'Other Technology'}</industryGroupType></industryGroup>
    <typeOfFiling>
      <newOrAmendment><isAmendment>${opts.formType === 'D/A' ? 'true' : 'false'}</isAmendment>${prevTag}</newOrAmendment>
      <dateOfFirstSale><value>2026-10-15</value></dateOfFirstSale>
    </typeOfFiling>
    <offeringSalesAmounts><totalOfferingAmount>${opts.offeringAmount ?? '3000000'}</totalOfferingAmount><totalAmountSold>500000</totalAmountSold></offeringSalesAmounts>
    <investors><totalNumberAlreadyInvested>3</totalNumberAlreadyInvested></investors>
  </offeringData>
</edgarSubmission>`;
}

describe('Phase 7: P32 Query API, Scopes, CSV Safety, signals_ro & Resumable Backfill', { timeout: 90_000 }, () => {
  let db: ThrowawayTestDb;
  let app: FastifyInstance;

  const noScopeToken = generateRawToken();
  const readOnlyToken = generateRawToken();
  const opsToken = generateRawToken();
  const limitedRpmToken = generateRawToken();

  const tokenStore: TokenStore = {
    async listActiveTokens() {
      return [
        {
          caller_name: 'legacy-fetch-caller',
          token_hash: hashToken(noScopeToken),
          requests_per_minute: 60,
          render_budget_per_day: 100,
          allowed_modes: ['static'],
          max_bytes: 5 * 1024 * 1024,
          scopes: [],
        },
        {
          caller_name: 'signals',
          token_hash: hashToken(readOnlyToken),
          requests_per_minute: 200,
          render_budget_per_day: 0,
          allowed_modes: ['static'],
          max_bytes: 5 * 1024 * 1024,
          scopes: ['signals:read'],
        },
        {
          caller_name: 'signals-ops',
          token_hash: hashToken(opsToken),
          requests_per_minute: 60,
          render_budget_per_day: 0,
          allowed_modes: ['static'],
          max_bytes: 5 * 1024 * 1024,
          scopes: ['signals:read', 'signals:ops'],
        },
        {
          caller_name: 'tight-rpm-caller',
          token_hash: hashToken(limitedRpmToken),
          requests_per_minute: 2,
          render_budget_per_day: 0,
          allowed_modes: ['static'],
          max_bytes: 5 * 1024 * 1024,
          scopes: ['signals:read'],
        },
      ];
    },
  };

  beforeAll(async () => {
    db = await createThrowawayTestDb();

    const cfg: AppConfig = withDefaults({
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      databaseUrl: db.fetchUrl,
      signalsRoDatabaseUrl: db.signalsRoUrl,
      botInfoUrl: 'https://example.com/bot',
      userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
      defaultTimeoutMs: 5000,
      renderDefaultTimeoutMs: 20000,
      maxTimeoutMs: 30000,
      defaultMaxBytes: 5 * 1024 * 1024,
      maxDecompressedBytes: 20 * 1024 * 1024,
      browserMaxConcurrent: 2,
      browserMaxQueue: 10,
      browserRecyclePages: 200,
      browserRecycleMinutes: 30,
      shotsDir: '/tmp/phase7-test-unused',
      shotsMaxBytes: 5 * 1024 * 1024 * 1024,
      domainMinIntervalMs: 2000,
      robotsCacheTtlMs: 86_400_000,
      metricsToken: generateRawToken(),
    });

    app = await buildServer({
      config: cfg,
      pool: db.fetchPool,
      signalsRoPool: db.signalsRoPool,
      tokenStore,
    });
  });

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.drop();
  });

  it('enforces signals_ro SELECT-only access on safe views, 5s statement_timeout, and zero access to raw tables', async () => {
    // 5s statement timeout must be configured on signals_ro
    const stRes = await db.signalsRoPool.query<{ statement_timeout: string }>('SHOW statement_timeout');
    expect(stRes.rows[0]?.statement_timeout).toBe('5s');

    // View column inspection: zero raw_xml or related-person columns on any signals_ro view
    const colRes = await db.signalsRoPool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'signals'
         AND table_name IN ('funding_rounds_v', 'funding_events_public_v', 'collector_status_v')
       ORDER BY table_name, ordinal_position`,
    );
    const colsByView = new Map<string, string[]>();
    for (const row of colRes.rows) {
      const list = colsByView.get(row.table_name) ?? [];
      list.push(row.column_name);
      colsByView.set(row.table_name, list);
      expect(row.column_name).not.toBe('raw_xml');
    }
    expect(colsByView.get('funding_rounds_v')?.length).toBeGreaterThan(20);
    expect(colsByView.get('funding_events_public_v')?.length).toBeGreaterThan(20);
    expect(colsByView.get('collector_status_v')).toEqual([
      'id',
      'day',
      'run_type',
      'status',
      'rows_by_type',
      'fetched',
      'parsed',
      'failed',
      'duration_ms',
      'error_summary',
      'ran_at',
    ]);

    // signals_ro CAN SELECT from all 3 views
    await expect(db.signalsRoPool.query('SELECT COUNT(*) FROM "signals".funding_rounds_v')).resolves.toBeDefined();
    await expect(db.signalsRoPool.query('SELECT COUNT(*) FROM "signals".funding_events_public_v')).resolves.toBeDefined();
    await expect(db.signalsRoPool.query('SELECT COUNT(*) FROM "signals".collector_status_v')).resolves.toBeDefined();

    // signals_ro CANNOT read raw tables or write anywhere or read fetch schema
    for (const forbiddenSql of [
      'SELECT * FROM "signals".funding_events LIMIT 1',
      'SELECT * FROM "signals".funding_related_persons LIMIT 1',
      'SELECT * FROM "signals".collector_runs LIMIT 1',
      'SELECT * FROM "signals".sec_rate_limit_state LIMIT 1',
      'SELECT * FROM "fetch".api_tokens LIMIT 1',
      `UPDATE "signals".funding_rounds_v SET company_name = 'x'`,
    ]) {
      await expect(db.signalsRoPool.query(forbiddenSql)).rejects.toThrow(/permission denied|cannot update/i);
    }
  });

  it('enforces auth, explicit token scopes (signals:read vs signals:ops), and per-caller rate limits', async () => {
    // Missing auth -> 401
    for (const url of [
      '/v1/funding-events',
      '/v1/funding-events/0001000001-26-000001',
      '/v1/companies/1000001/events',
      '/v1/collector/status',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(401);
    }

    // Valid token with NO scopes -> 403 on all 4 endpoints
    for (const url of [
      '/v1/funding-events',
      '/v1/funding-events/0001000001-26-000001',
      '/v1/companies/1000001/events',
      '/v1/collector/status',
    ]) {
      const res = await app.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${noScopeToken}` },
      });
      expect(res.statusCode).toBe(403);
    }

    // signals:read token -> 200 on read routes, 403 on /v1/collector/status
    const readOk = await app.inject({
      method: 'GET',
      url: '/v1/funding-events',
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(readOk.statusCode).toBe(200);

    const opsDenied = await app.inject({
      method: 'GET',
      url: '/v1/collector/status',
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(opsDenied.statusCode).toBe(403);

    // signals:ops token -> 200 on /v1/collector/status
    const opsOk = await app.inject({
      method: 'GET',
      url: '/v1/collector/status',
      headers: { authorization: `Bearer ${opsToken}` },
    });
    expect(opsOk.statusCode).toBe(200);

    // Existing per-caller rate limit applied to P32 routes (2 rpm -> 3rd returns 429 with Retry-After)
    const r1 = await app.inject({ method: 'GET', url: '/v1/funding-events', headers: { authorization: `Bearer ${limitedRpmToken}` } });
    const r2 = await app.inject({ method: 'GET', url: '/v1/funding-events', headers: { authorization: `Bearer ${limitedRpmToken}` } });
    const r3 = await app.inject({ method: 'GET', url: '/v1/funding-events', headers: { authorization: `Bearer ${limitedRpmToken}` } });
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r3.statusCode).toBe(429);
    expect(r3.headers['retry-after']).toBeDefined();
    expect(r3.json().error).toBe('rate_limited');
  });

  it('sanitizes postgres DB URLs in collector_status_v and GET /v1/collector/status', async () => {
    const secretUrl = 'postgres://user:secret@host/db';
    await db.signalsPool.query(
      `INSERT INTO "signals".collector_runs
         (day, run_type, status, rows_by_type, fetched, parsed, failed, duration_ms, error_summary)
       VALUES ('2026-10-05', 'daily', 'aborted', '{}'::jsonb, 1, 0, 1, 100, $1)`,
      [`Failed connecting to ${secretUrl} while polling`],
    );

    const statusRes = await app.inject({
      method: 'GET',
      url: '/v1/collector/status',
      headers: { authorization: `Bearer ${opsToken}` },
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.body).not.toContain('secret');
    expect(statusRes.body).not.toContain(secretUrl);
    expect(statusRes.body).toContain('[REDACTED_DB_URL]');
  });

  it('validates query params, escapes %/_/\\ in q ILIKE searches, neutralizes CSV formula injection, omits PII/raw_xml, and flags X-Truncated', async () => {
    // Unit escape checks
    expect(escapeIlikePattern('100%_\\test')).toBe('100\\%\\_\\\\test');
    expect(escapeCsvCell('=cmd|calc')).toBe("'=cmd|calc");
    expect(escapeCsvCell('+1+2')).toBe("'+1+2");
    expect(escapeCsvCell('-2+3')).toBe("'-2+3");
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvCell('\t=EVIL')).toBe("'\t=EVIL");
    expect(escapeCsvCell('\r=EVIL')).toBe('"\'\r=EVIL"');

    // Invalid params -> 400
    for (const badUrl of [
      '/v1/funding-events?since=2026-99-99',
      '/v1/funding-events?min_amount=-5',
      '/v1/funding-events?limit=101',
      '/v1/funding-events?cursor=not-valid-base64',
      '/v1/funding-events/not-an-accession',
      '/v1/companies/not-digits/events',
    ]) {
      const badRes = await app.inject({
        method: 'GET',
        url: badUrl,
        headers: { authorization: `Bearer ${readOnlyToken}` },
      });
      expect(badRes.statusCode).toBe(400);
    }

    // Seed special-character companies + formula-injection company + normal filings + related persons
    const seedFilings: Array<{ acc: string; cik: string; name: string; state: string; fund: boolean }> = [
      { acc: '0009000001-26-000001', cik: '0009000001', name: 'Alpha % Boost Inc', state: 'TX', fund: false },
      { acc: '0009000002-26-000001', cik: '0009000002', name: 'Beta_Corp', state: 'TX', fund: false },
      { acc: '0009000003-26-000001', cik: '0009000003', name: 'Gamma \\ Slash LLC', state: 'TX', fund: false },
      { acc: '0009000004-26-000001', cik: '0009000004', name: '=CMD|calc Evil Formula Co', state: 'NY', fund: false },
      { acc: '0009000005-26-000001', cik: '0009000005', name: 'Hidden Fund Investors LP', state: 'DE', fund: true },
    ];

    for (const f of seedFilings) {
      const ev = await db.signalsPool.query<{ id: number }>(
        `INSERT INTO "signals".funding_events
           (accession_no, form_type, filed_date, cik, company_name, normalized_name,
            hq_state_or_country, industry_group, is_fund, looks_like_vehicle,
            offering_amount, is_amendment, round_root_accession, orphan_amendment, raw_xml, source_url)
         VALUES ($1, 'D', '2026-10-15', $2, $3, $4, $5, $6, $7, $7, 5000000, false, $1, false, '<edgarSubmission>RAW_XML_SECRET</edgarSubmission>', 'https://www.sec.gov/x.xml')
         RETURNING id`,
        [
          f.acc,
          f.cik,
          f.name,
          f.name.toLowerCase(),
          f.state,
          f.fund ? 'Pooled Investment Fund' : 'Other Technology',
          f.fund,
        ],
      );
      await db.signalsPool.query(
        `INSERT INTO "signals".funding_related_persons (event_id, name, roles) VALUES ($1, 'SecretRelated PersonName', ARRAY['Director'])`,
        [ev.rows[0]!.id],
      );
    }

    // Exact wildcard-escaping ILIKE tests
    const qPct = await app.inject({
      method: 'GET',
      url: `/v1/funding-events?q=${encodeURIComponent('%')}`,
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(qPct.json().events.map((e: { company_name: string }) => e.company_name)).toEqual([
      'Alpha % Boost Inc',
    ]);

    const qUnderscore = await app.inject({
      method: 'GET',
      url: `/v1/funding-events?q=${encodeURIComponent('_')}`,
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(qUnderscore.json().events.map((e: { company_name: string }) => e.company_name)).toEqual([
      'Beta_Corp',
    ]);

    const qSlash = await app.inject({
      method: 'GET',
      url: `/v1/funding-events?q=${encodeURIComponent('\\')}`,
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(qSlash.json().events.map((e: { company_name: string }) => e.company_name)).toEqual([
      'Gamma \\ Slash LLC',
    ]);

    // Default exclude_funds excludes Alpha Fund, and ZERO PII/raw_xml appears in JSON
    const defaultFeed = await app.inject({
      method: 'GET',
      url: '/v1/funding-events',
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(defaultFeed.statusCode).toBe(200);
    expect(defaultFeed.body).not.toContain('SecretRelated PersonName');
    expect(defaultFeed.body).not.toContain('RAW_XML_SECRET');
    expect(defaultFeed.body).not.toContain('Hidden Fund Investors LP');

    // CSV formula-injection neutralization + X-Truncated=false + zero PII/raw_xml
    const csvSmall = await app.inject({
      method: 'GET',
      url: '/v1/funding-events',
      headers: { authorization: `Bearer ${readOnlyToken}`, accept: 'text/csv' },
    });
    expect(csvSmall.statusCode).toBe(200);
    expect(csvSmall.headers['x-truncated']).toBe('false');
    expect(csvSmall.body).toContain("'=CMD|calc Evil Formula Co");
    expect(csvSmall.body).not.toContain('SecretRelated PersonName');
    expect(csvSmall.body).not.toContain('RAW_XML_SECRET');

    // Exceeding MAX_CSV_ROWS (1000) sets X-Truncated: true and returns exactly 1000 data rows
    await db.signalsPool.query(
      `INSERT INTO "signals".funding_events
         (accession_no, form_type, filed_date, cik, company_name, normalized_name,
          hq_state_or_country, industry_group, is_fund, looks_like_vehicle,
          offering_amount, is_amendment, round_root_accession, orphan_amendment, raw_xml, source_url)
       SELECT
         format('0008%06s-26-000001', g::text),
         'D',
         '2026-10-14',
         format('0008%06s', g::text),
         format('Bulk Tech %s', g::text),
         format('bulk tech %s', g::text),
         'CA',
         'Other Technology',
         false,
         false,
         1000000,
         false,
         format('0008%06s-26-000001', g::text),
         false,
         '<edgarSubmission/>',
         'https://www.sec.gov/bulk.xml'
       FROM generate_series(1, 1005) AS g`,
    );

    const csvTrunc = await app.inject({
      method: 'GET',
      url: '/v1/funding-events',
      headers: { authorization: `Bearer ${readOnlyToken}`, accept: 'text/csv' },
    });
    expect(csvTrunc.statusCode).toBe(200);
    expect(csvTrunc.headers['x-truncated']).toBe('true');
    const csvLines = csvTrunc.body.trim().split('\r\n');
    expect(csvLines.length).toBe(MAX_CSV_ROWS + 1); // 1 header + 1000 rows

    // CSV respects a given limit (capped at MAX_CSV_ROWS); without limit the export keeps returning up to MAX_CSV_ROWS
    for (const [limitParam, expectedRows] of [
      ['5', 5],
      ['500', 500],
      ['5000', MAX_CSV_ROWS], // larger than the cap: clamped, not rejected
    ] as const) {
      const csvLimited = await app.inject({
        method: 'GET',
        url: `/v1/funding-events?limit=${limitParam}`,
        headers: { authorization: `Bearer ${readOnlyToken}`, accept: 'text/csv' },
      });
      expect(csvLimited.statusCode).toBe(200);
      expect(csvLimited.headers['x-truncated']).toBe('true');
      expect(csvLimited.body.trim().split('\r\n').length).toBe(expectedRows + 1);
    }
    const csvBadLimit = await app.inject({
      method: 'GET',
      url: '/v1/funding-events?limit=0',
      headers: { authorization: `Bearer ${readOnlyToken}`, accept: 'text/csv' },
    });
    expect(csvBadLimit.statusCode).toBe(400);
    // JSON keeps its own cap of 100 (the CSV cap does not raise it)
    const jsonOverCap = await app.inject({
      method: 'GET',
      url: '/v1/funding-events?limit=500',
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(jsonOverCap.statusCode).toBe(400);

    // Pagination check (limit <= 100, cursor paging with zero duplicates)
    const p1 = await app.inject({
      method: 'GET',
      url: '/v1/funding-events?state=CA&limit=2',
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    const p1Body = p1.json();
    expect(p1Body.events).toHaveLength(2);
    expect(p1Body.next_cursor).toBeTruthy();

    const p2 = await app.inject({
      method: 'GET',
      url: `/v1/funding-events?state=CA&limit=2&cursor=${encodeURIComponent(p1Body.next_cursor)}`,
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    const p2Body = p2.json();
    expect(p2Body.events).toHaveLength(2);
    const ids = [...p1Body.events, ...p2Body.events].map((e: { accession_no: string }) => e.accession_no);
    expect(new Set(ids).size).toBe(4);
  });

  it('resumes backfill cleanly after a mid-day interruption, re-checking incomplete days and skipping complete days', async () => {
    await db.signalsPool.query(
      `UPDATE "signals".sec_rate_limit_state SET next_slot_at = '-infinity', pause_until = '-infinity' WHERE id = 1`,
    );

    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    const secPool = mockAgent.get('https://www.sec.gov');

    const idxOct01 = [
      IDX_HEADER,
      'D           Backfill One Inc                                              7000001     2026-10-01  edgar/data/7000001/0007000001-26-000001.txt',
      'D           Backfill Two Inc                                              7000002     2026-10-01  edgar/data/7000002/0007000002-26-000002.txt',
      'D/A         Backfill One Inc                                              7000001     2026-10-01  edgar/data/7000001/0007000001-26-000003.txt',
    ].join('\n');
    const idxOct02 = [
      IDX_HEADER,
      'D           Backfill Three Inc                                            7000003     2026-10-02  edgar/data/7000003/0007000003-26-000004.txt',
    ].join('\n');

    let failFilingTwoOnce = true;

    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261001.idx', method: 'GET' }).reply(200, idxOct01).persist();
    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261002.idx', method: 'GET' }).reply(200, idxOct02).persist();

    secPool
      .intercept({ path: '/Archives/edgar/data/7000001/000700000126000001/primary_doc.xml', method: 'GET' })
      .reply(200, makeFormDXml({ formType: 'D', cik: '7000001', companyName: 'Backfill One Inc' }))
      .persist();
    secPool
      .intercept({ path: '/Archives/edgar/data/7000002/000700000226000002/primary_doc.xml', method: 'GET' })
      .reply(() => {
        if (failFilingTwoOnce) {
          failFilingTwoOnce = false;
          return { statusCode: 500, data: 'Simulated mid-day interruption' };
        }
        return {
          statusCode: 200,
          data: makeFormDXml({ formType: 'D', cik: '7000002', companyName: 'Backfill Two Inc' }),
        };
      })
      .persist();
    secPool
      .intercept({ path: '/Archives/edgar/data/7000001/000700000126000003/primary_doc.xml', method: 'GET' })
      .reply(
        200,
        makeFormDXml({
          formType: 'D/A',
          cik: '7000001',
          companyName: 'Backfill One Inc',
          previousAccessionNo: '0007000001-26-000001',
        }),
      )
      .persist();
    secPool
      .intercept({ path: '/Archives/edgar/data/7000003/000700000326000004/primary_doc.xml', method: 'GET' })
      .reply(200, makeFormDXml({ formType: 'D', cik: '7000003', companyName: 'Backfill Three Inc' }))
      .persist();

    const client = new EdgarClient({
      secUserAgent: 'NamekartBackfillTest/1.0 (ops@example.invalid)',
      rateGate: createPgSecRateGate(db.signalsPool),
      maxRetries: 0,
      testHooks: { createDispatcher: () => mockAgent },
    });

    const days = enumerateCalendarDays('2026-10-01', '2026-10-02');

    try {
      // Run 1: Oct 01 fails mid-day on filing #2 (2/3 stored), Oct 02 completes (1/1)
      const bf1 = await runBackfill({ pool: db.signalsPool, client, days });
      expect(bf1.days[0]).toMatchObject({
        day: '2026-10-01',
        status: 'partial_failure',
        indexCount: 3,
        dbCountBefore: 0,
        fetched: 2,
        parsed: 2,
        failed: 1,
      });
      expect(bf1.days[1]).toMatchObject({
        day: '2026-10-02',
        status: 'backfilled',
        indexCount: 1,
        dbCountBefore: 0,
        fetched: 1,
        parsed: 1,
        failed: 0,
      });

      // Run 2: resumes -> Oct 01 re-checked and fetches ONLY the 1 missing filing; Oct 02 skipped completely
      const bf2 = await runBackfill({ pool: db.signalsPool, client, days });
      expect(bf2.days[0]).toMatchObject({
        day: '2026-10-01',
        status: 'backfilled',
        indexCount: 3,
        dbCountBefore: 2,
        fetched: 1,
        parsed: 1,
        failed: 0,
      });
      expect(bf2.days[1]).toMatchObject({
        day: '2026-10-02',
        status: 'already_complete',
        indexCount: 1,
        dbCountBefore: 1,
        fetched: 0,
      });

      // Verify both GET /v1/funding-events/:accession_no and GET /v1/companies/:cik/events return the round cleanly
      const eventRes = await app.inject({
        method: 'GET',
        url: '/v1/funding-events/0007000001-26-000003',
        headers: { authorization: `Bearer ${readOnlyToken}` },
      });
      expect(eventRes.statusCode).toBe(200);
      // a D/A accession resolves to its round: the root D is the event, the D/A is a revision
      expect(eventRes.json().event).toMatchObject({
        accession_no: '0007000001-26-000001',
        form_type: 'D',
        latest_revision_accession: '0007000001-26-000003',
        revision_count: 1,
      });
      expect(eventRes.json().round_filings.map((r: { form_type: string }) => r.form_type)).toEqual([
        'D',
        'D/A',
      ]);

      const companyRes = await app.inject({
        method: 'GET',
        url: '/v1/companies/7000001/events',
        headers: { authorization: `Bearer ${readOnlyToken}` },
      });
      expect(companyRes.statusCode).toBe(200);
      expect(companyRes.json().cik).toBe('0007000001');
      expect(companyRes.json().events).toHaveLength(2);
      // filing history: D and D/A are separate rows, each carrying the round root so a consumer can group them
      const companyEvents = companyRes.json().events as Array<{
        accession_no: string;
        form_type: string;
        round_root_accession: string;
      }>;
      expect(companyEvents.map((e) => `${e.form_type}:${e.accession_no}:${e.round_root_accession}`).sort()).toEqual([
        'D/A:0007000001-26-000003:0007000001-26-000001',
        'D:0007000001-26-000001:0007000001-26-000001',
      ]);
    } finally {
      await mockAgent.close();
    }
  });

  it('shows a D with two D/As as ONE round keyed by the root D with the latest values; a D/A is never its own row; orphan rounds stay out; counts count rounds', async () => {
    const store = async (opts: {
      acc: string;
      filedDate: string;
      formType: 'D' | 'D/A';
      cik: string;
      companyName: string;
      offeringAmount?: string;
      previousAccessionNo?: string;
    }) => {
      const xml = makeFormDXml({
        formType: opts.formType,
        cik: opts.cik,
        companyName: opts.companyName,
        state: 'WA',
        ...(opts.offeringAmount ? { offeringAmount: opts.offeringAmount } : {}),
        ...(opts.previousAccessionNo ? { previousAccessionNo: opts.previousAccessionNo } : {}),
      });
      return storeParsedFormD(db.signalsPool, {
        accessionNo: opts.acc,
        filedDate: opts.filedDate,
        rawXml: xml,
        sourceUrl: `https://www.sec.gov/Archives/edgar/data/${opts.cik}/${opts.acc.replace(/-/g, '')}/primary_doc.xml`,
        parsed: parseFormDXml(xml),
      });
    };
    const getJson = async (url: string) =>
      app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${readOnlyToken}` } });

    const countBefore = await countNewNonFundEvents(db.signalsPool);

    const rootAcc = '0005550001-26-000001';
    const da1Acc = '0005550001-26-000002';
    const da2Acc = '0005550001-26-000003';
    await store({ acc: rootAcc, filedDate: '2026-10-20', formType: 'D', cik: '5550001', companyName: 'Roundco Labs Inc', offeringAmount: '3000000' });
    await store({ acc: da1Acc, filedDate: '2026-10-25', formType: 'D/A', cik: '5550001', companyName: 'Roundco Labs Inc', offeringAmount: '4000000', previousAccessionNo: rootAcc });
    await store({ acc: da2Acc, filedDate: '2026-11-02', formType: 'D/A', cik: '5550001', companyName: 'Roundco Labs Inc', offeringAmount: '5000000', previousAccessionNo: da1Acc });
    // domain verification only ever writes the root D, so a D/A has no domain
    await db.signalsPool.query(
      `UPDATE "signals".funding_events
       SET domain = 'roundco.example', domain_confidence = 'verified', domain_source = 'test'
       WHERE accession_no = $1`,
      [rootAcc],
    );
    // a plain D with no amendments
    await store({ acc: '0005550003-26-000001', filedDate: '2026-10-21', formType: 'D', cik: '5550003', companyName: 'Soloco Systems Inc' });
    // an orphan amendment: its root D was never seen
    const orphanDa = '0005550002-26-000002';
    const orphanRoot = '0005550002-26-000001';
    await store({ acc: orphanDa, filedDate: '2026-10-22', formType: 'D/A', cik: '5550002', companyName: 'Orphanco Robotics Inc', previousAccessionNo: orphanRoot });

    // Counts: two new rounds (Roundco, Soloco); the two D/As and the orphan chain add nothing
    expect(await countNewNonFundEvents(db.signalsPool)).toBe(countBefore + 2);

    // Feed: one row for Roundco, keyed by the root D, latest amounts, revision metadata, root's domain and date
    const feed = await getJson('/v1/funding-events?q=Roundco');
    expect(feed.statusCode).toBe(200);
    const feedEvents = feed.json().events as Array<Record<string, unknown>>;
    expect(feedEvents).toHaveLength(1);
    expect(feedEvents[0]).toMatchObject({
      accession_no: rootAcc,
      round_root_accession: rootAcc,
      form_type: 'D',
      is_amendment: false,
      previous_accession_no: null,
      filed_date: '2026-10-20',
      offering_amount: 5000000,
      latest_revision_accession: da2Acc,
      revision_count: 2,
      domain: 'roundco.example',
      domain_confidence: 'verified',
    });
    // no D/A accession appears as a row anywhere in the default feed
    const fullFeed = await getJson('/v1/funding-events?limit=100');
    const feedAccessions = (fullFeed.json().events as Array<{ accession_no: string; form_type: string }>).map(
      (e) => e.accession_no,
    );
    expect(feedAccessions).not.toContain(da1Acc);
    expect(feedAccessions).not.toContain(da2Acc);
    expect(
      (fullFeed.json().events as Array<{ form_type: string }>).every((e) => e.form_type === 'D'),
    ).toBe(true);

    // Amount filters apply to the chain's LATEST values, not the root D's original amount
    expect(((await getJson('/v1/funding-events?q=Roundco&min_amount=4500000')).json().events as unknown[]).length).toBe(1);
    expect(((await getJson('/v1/funding-events?q=Roundco&max_amount=3500000')).json().events as unknown[]).length).toBe(0);
    expect(((await getJson('/v1/funding-events?q=Roundco&has_domain=true')).json().events as unknown[]).length).toBe(1);

    // Round without amendments: revision_count 0 and no latest revision
    const solo = await getJson('/v1/funding-events?q=Soloco');
    expect(solo.json().events).toHaveLength(1);
    expect(solo.json().events[0]).toMatchObject({
      accession_no: '0005550003-26-000001',
      latest_revision_accession: null,
      revision_count: 0,
    });

    // Orphan-amendment round stays excluded by default (feed and detail, by D/A accession and by stub accession)
    expect((await getJson('/v1/funding-events?q=Orphanco')).json().events).toHaveLength(0);
    expect((await getJson(`/v1/funding-events/${orphanDa}`)).statusCode).toBe(404);
    expect((await getJson(`/v1/funding-events/${orphanRoot}`)).statusCode).toBe(404);

    // Detail by a D/A accession returns its round: root identity, latest values, root plus revisions
    for (const accession of [da2Acc, da1Acc, rootAcc]) {
      const detail = await getJson(`/v1/funding-events/${accession}`);
      expect(detail.statusCode).toBe(200);
      const body = detail.json();
      expect(body.event).toMatchObject({
        accession_no: rootAcc,
        form_type: 'D',
        offering_amount: 5000000,
        latest_revision_accession: da2Acc,
        revision_count: 2,
      });
      expect(body.round_filings.map((r: { accession_no: string }) => r.accession_no)).toEqual([
        rootAcc,
        da1Acc,
        da2Acc,
      ]);
      expect(body.round_filings.map((r: { form_type: string }) => r.form_type)).toEqual(['D', 'D/A', 'D/A']);
    }

    // CSV: one row for the round, with the two extra columns
    const csv = await app.inject({
      method: 'GET',
      url: '/v1/funding-events?q=Roundco',
      headers: { authorization: `Bearer ${readOnlyToken}`, accept: 'text/csv' },
    });
    const csvLines = csv.body.trim().split('\r\n');
    expect(csvLines).toHaveLength(2);
    const header = csvLines[0]!.split(',');
    const row = csvLines[1]!.split(',');
    expect(row[header.indexOf('accession_no')]).toBe(rootAcc);
    expect(row[header.indexOf('form_type')]).toBe('D');
    expect(row[header.indexOf('offering_amount')]).toBe('5000000');
    expect(row[header.indexOf('latest_revision_accession')]).toBe(da2Acc);
    expect(row[header.indexOf('revision_count')]).toBe('2');
  });

  it('flags synthetic 3C.7 REIT filing as looks_like_vehicle, hides by default in JSON & CSV, shows with include_vehicles=true, and idempotently backfills via 007 SQL', async () => {
    const syntheticReitXml = `<?xml version="1.0"?>
<edgarSubmission>
  <submissionType>D</submissionType>
  <primaryIssuer>
    <cik>0006667778</cik>
    <entityName>Northpine Bricks Corp</entityName>
    <issuerAddress><city>Seattle</city><stateOrCountry>WA</stateOrCountry></issuerAddress>
    <entityType>Corporation</entityType>
  </primaryIssuer>
  <offeringData>
    <industryGroup><industryGroupType>REITS and Finance</industryGroupType></industryGroup>
    <federalExemptionsExclusions>
      <item>06b</item>
      <item>3C.7</item>
    </federalExemptionsExclusions>
    <typeOfFiling><newOrAmendment><isAmendment>false</isAmendment></newOrAmendment></typeOfFiling>
    <offeringSalesAmounts><totalOfferingAmount>750000</totalOfferingAmount><totalAmountSold>250000</totalAmountSold></offeringSalesAmounts>
    <signatureBlock>
      <authorizedRepresentative>false</authorizedRepresentative>
    </signatureBlock>
  </offeringData>
</edgarSubmission>`;

    const parsed = parseFormDXml(syntheticReitXml);
    expect(parsed.unknownElements).toEqual([]);
    expect(parsed.isFund).toBe(false);
    expect(parsed.looksLikeVehicle).toBe(true);

    await storeParsedFormD(db.signalsPool, {
      accessionNo: '0006667778-26-000001',
      filedDate: '2026-10-20',
      rawXml: syntheticReitXml,
      sourceUrl: 'https://www.sec.gov/Archives/edgar/data/6667778/000666777826000001/primary_doc.xml',
      parsed,
    });

    // Hidden by default in JSON & CSV
    const defaultJson = await app.inject({
      method: 'GET',
      url: '/v1/funding-events?q=Northpine',
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(defaultJson.statusCode).toBe(200);
    expect(defaultJson.json().events).toHaveLength(0);

    const defaultCsv = await app.inject({
      method: 'GET',
      url: '/v1/funding-events?q=Northpine',
      headers: { authorization: `Bearer ${readOnlyToken}`, accept: 'text/csv' },
    });
    expect(defaultCsv.statusCode).toBe(200);
    expect(defaultCsv.body).not.toContain('Northpine Bricks Corp');

    // Shown with include_vehicles=true in both JSON and CSV
    const withVehiclesJson = await app.inject({
      method: 'GET',
      url: '/v1/funding-events?q=Northpine&include_vehicles=true',
      headers: { authorization: `Bearer ${readOnlyToken}` },
    });
    expect(withVehiclesJson.statusCode).toBe(200);
    expect(withVehiclesJson.json().events).toHaveLength(1);
    expect(withVehiclesJson.json().events[0]).toMatchObject({
      accession_no: '0006667778-26-000001',
      is_fund: false,
      looks_like_vehicle: true,
    });

    const withVehiclesCsv = await app.inject({
      method: 'GET',
      url: '/v1/funding-events?q=Northpine&include_vehicles=true',
      headers: { authorization: `Bearer ${readOnlyToken}`, accept: 'text/csv' },
    });
    expect(withVehiclesCsv.statusCode).toBe(200);
    expect(withVehiclesCsv.body).toContain('Northpine Bricks Corp');

    // Verify 007 migration idempotently re-classifies an older unclassified 3C.7/REIT row
    await db.signalsPool.query(
      `UPDATE "signals".funding_events SET looks_like_vehicle = false WHERE accession_no = '0006667778-26-000001'`,
    );
    const migSql = await fs.readFile(
      path.resolve(process.cwd(), 'migrations/007_reclassify_vehicles.sql'),
      'utf8',
    );
    await db.signalsPool.query(migSql);
    await db.signalsPool.query(migSql);
    const checkRow = await db.signalsPool.query<{ looks_like_vehicle: boolean; is_fund: boolean }>(
      `SELECT looks_like_vehicle, is_fund FROM "signals".funding_events WHERE accession_no = '0006667778-26-000001'`,
    );
    expect(checkRow.rows[0]).toEqual({ looks_like_vehicle: true, is_fund: false });
  });
});
