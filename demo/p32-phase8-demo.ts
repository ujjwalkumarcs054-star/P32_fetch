import type { AddressInfo } from 'node:net';
import { MockAgent } from 'undici';
import { type AppConfig, withDefaults } from '../src/config.js';
import { verifyCompanyDomains } from '../src/p32/domain-verify.js';
import { createPgSecRateGate, EdgarClient } from '../src/p32/edgar-client.js';
import { buildServer } from '../src/server.js';
import { generateRawToken, hashToken, type TokenStore } from '../src/shared/auth.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';
import { createThrowawayTestDb } from '../tests/helpers/throwaway-db.js';

async function main(): Promise<void> {
  const db = await createThrowawayTestDb();

  const secMock = new MockAgent();
  secMock.disableNetConnect();
  const secPool = secMock.get('https://data.sec.gov');

  const fetchMock = new MockAgent();
  fetchMock.disableNetConnect();

  const addHost = (origin: string, html: string) => {
    const p = fetchMock.get(origin);
    p.intercept({ path: '/robots.txt', method: 'GET' }).reply(200, 'User-agent: *\nAllow: /\n').persist();
    p.intercept({ path: '/', method: 'GET' })
      .reply(200, html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      .persist();
  };

  secPool
    .intercept({ path: '/submissions/CIK0001900001.json', method: 'GET' })
    .reply(200, JSON.stringify({ website: 'https://official-alpha.example' }));
  addHost(
    'https://official-alpha.example',
    '<html><head><title>Alpha Official Portal</title></head><body><p>Alpha Enterprise AI platform documentation.</p></body></html>',
  );

  secPool.intercept({ path: '/submissions/CIK0001900002.json', method: 'GET' }).reply(200, JSON.stringify({}));
  addHost(
    'https://vectormesh.ai',
    '<html><head><title>VectorMesh</title></head><body><p>VectorMesh builds distributed telemetry engines in Austin.</p></body></html>',
  );

  secPool.intercept({ path: '/submissions/CIK0001900003.json', method: 'GET' }).reply(200, JSON.stringify({}));
  addHost(
    'https://cloudpulse.io',
    '<html><head><title>CloudPulse</title></head><body><p>CloudPulse observability software for enterprise clusters.</p></body></html>',
  );

  secPool.intercept({ path: '/submissions/CIK0001900004.json', method: 'GET' }).reply(200, JSON.stringify({}));
  addHost(
    'https://parkedai.com',
    '<html><head><title>Domain Is For Sale</title></head><body><p>This domain is for sale — make an offer.</p></body></html>',
  );

  const p32Token = generateRawToken();
  const tokenStore: TokenStore = {
    async listActiveTokens() {
      return [
        {
          caller_name: 'p32',
          token_hash: hashToken(p32Token),
          requests_per_minute: 300,
          render_budget_per_day: 0,
          allowed_modes: ['static'],
          max_bytes: 5 * 1024 * 1024,
          scopes: [],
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
    renderDefaultTimeoutMs: 20000,
    maxTimeoutMs: 30000,
    defaultMaxBytes: 5 * 1024 * 1024,
    maxDecompressedBytes: 20 * 1024 * 1024,
    browserMaxConcurrent: 2,
    browserMaxQueue: 10,
    browserRecyclePages: 200,
    browserRecycleMinutes: 30,
    shotsDir: '/tmp/phase8-demo-unused',
    shotsMaxBytes: 5 * 1024 * 1024 * 1024,
    domainMinIntervalMs: 1,
    robotsCacheTtlMs: 86_400_000,
    metricsToken: generateRawToken(),
  });

  const app = await buildServer({
    config,
    pool: db.fetchPool,
    signalsRoPool: db.signalsRoPool,
    tokenStore,
    testHooks: {
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
      createDispatcher: () => fetchMock,
    },
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  const fetchBaseUrl = `http://127.0.0.1:${port}`;

  try {
    const seed = [
      ['0001900001-26-000001', '0001900001', 'Alpha Official Inc.', 'alpha official', 'Austin', 'TX'],
      ['0001900002-26-000001', '0001900002', 'VectorMesh Inc.', 'vectormesh', 'Austin', 'TX'],
      ['0001900003-26-000001', '0001900003', 'CloudPulse Corp.', 'cloudpulse', 'Seattle', 'WA'],
      ['0001900004-26-000001', '0001900004', 'Parked AI LLC', 'parked ai', 'Denver', 'CO'],
    ] as const;

    for (const r of seed) {
      await db.signalsPool.query(
        `INSERT INTO "signals".funding_events
           (accession_no, form_type, filed_date, cik, company_name, normalized_name,
            hq_city, hq_state_or_country, industry_group, is_fund, looks_like_vehicle,
            is_amendment, round_root_accession, orphan_amendment, raw_xml, source_url)
         VALUES ($1, 'D', '2026-11-11', $2, $3, $4, $5, $6, 'Other Technology', false, false, false, $1, false, '<edgarSubmission/>', 'https://www.sec.gov/demo.xml')`,
        [r[0], r[1], r[2], r[3], r[4], r[5]],
      );
    }

    const edgarClient = new EdgarClient({
      secUserAgent: 'NamekartPhase8Demo/1.0 (demo-offline@example.invalid)',
      rateGate: createPgSecRateGate(db.signalsPool),
      maxRps: 3,
      testHooks: { createDispatcher: () => secMock },
    });

    const resolvable = new Set(['vectormesh.ai', 'cloudpulse.io', 'parkedai.com']);
    const report = await verifyCompanyDomains({
      pool: db.signalsPool,
      edgarClient,
      fetchBaseUrl,
      fetchToken: p32Token,
      testHooks: { dnsLookup: async (h) => resolvable.has(h) },
    });

    console.log('=== Offline Domain Verification Report (static FETCH via caller "p32") ===');
    console.log(JSON.stringify(report, null, 2));

    await edgarClient.close();
  } finally {
    await app.close();
    await secMock.close();
    await fetchMock.close();
    await db.drop();
  }
}

main().catch((err) => {
  console.error('Phase 8 demo failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
