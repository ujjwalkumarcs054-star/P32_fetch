import { MockAgent } from 'undici';
import { type AppConfig, withDefaults } from '../src/config.js';
import { enumerateCalendarDays, runBackfill } from '../src/p32/collector.js';
import { createPgSecRateGate, EdgarClient } from '../src/p32/edgar-client.js';
import { buildServer } from '../src/server.js';
import { generateRawToken, hashToken, type TokenStore } from '../src/shared/auth.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';
import { createThrowawayTestDb } from '../tests/helpers/throwaway-db.js';

function makeFormDXml(opts: {
  formType: 'D' | 'D/A';
  cik: string;
  name: string;
  industry: string;
  offeringAmount: string;
  state: string;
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
    <entityName>${opts.name}</entityName>
    <issuerAddress><city>Austin</city><stateOrCountry>${opts.state}</stateOrCountry></issuerAddress>
    <entityType>Corporation</entityType>
  </primaryIssuer>
  <relatedPersonsList>
    <relatedPersonInfo>
      <relatedPersonName><firstName>Hidden</firstName><lastName>OfficerName</lastName></relatedPersonName>
      <relatedPersonAddress><street1>10 Secret Lane</street1></relatedPersonAddress>
      <relatedPersonRelationshipList><relationship>Executive Officer</relationship></relatedPersonRelationshipList>
    </relatedPersonInfo>
  </relatedPersonsList>
  <offeringData>
    <industryGroup><industryGroupType>${opts.industry}</industryGroupType></industryGroup>
    <typeOfFiling>
      <newOrAmendment><isAmendment>${opts.formType === 'D/A' ? 'true' : 'false'}</isAmendment>${prevTag}</newOrAmendment>
      <dateOfFirstSale><value>2026-11-01</value></dateOfFirstSale>
    </typeOfFiling>
    <offeringSalesAmounts><totalOfferingAmount>${opts.offeringAmount}</totalOfferingAmount><totalAmountSold>100000</totalAmountSold></offeringSalesAmounts>
    <investors><totalNumberAlreadyInvested>3</totalNumberAlreadyInvested></investors>
  </offeringData>
</edgarSubmission>`;
}

const IDX_HEADER = [
  'Description:           SYNTHETIC Daily Index of Forms (OFFLINE PHASE 7 DEMO - NO LIVE SEC CALLS)',
  'Last Data Received:    Nov 11 2026',
  '',
  'Form Type   Company Name                                                  CIK         Date Filed  File Name',
  '---------------------------------------------------------------------------------------------------------------------------------------------',
].join('\n');

async function main(): Promise<void> {
  const db = await createThrowawayTestDb();

  const mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  const secPool = mockAgent.get('https://www.sec.gov');

  try {
    const day09 = [
      IDX_HEADER,
      'D           Acme Robotics Inc.                                            1987654     2026-11-09  edgar/data/1987654/0001987654-26-000101.txt',
      'D           =SUM(1,1) Formula Capital LP                                  2000123     2026-11-09  edgar/data/2000123/0002000123-26-000201.txt',
    ].join('\n');
    const day10 = [
      IDX_HEADER,
      'D/A         Acme Robotics Inc.                                            1987654     2026-11-10  edgar/data/1987654/0001987654-26-000102.txt',
      'D           CloudMesh AI Holdings Inc.                                    999888      2026-11-10  edgar/data/999888/0000999888-26-000301.txt',
    ].join('\n');
    const day11 = [
      IDX_HEADER,
      'D           VectorBio Health Inc.                                         333444      2026-11-11  edgar/data/333444/0000333444-26-000401.txt',
    ].join('\n');

    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261108.idx', method: 'GET' }).reply(404, '').persist();
    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261109.idx', method: 'GET' }).reply(200, day09).persist();
    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261110.idx', method: 'GET' }).reply(200, day10).persist();
    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261111.idx', method: 'GET' }).reply(200, day11).persist();

    secPool.intercept({ path: '/Archives/edgar/data/1987654/000198765426000101/primary_doc.xml', method: 'GET' }).reply(200, makeFormDXml({ formType: 'D', cik: '0001987654', name: 'Acme Robotics Inc.', industry: 'Other Technology', offeringAmount: '5000000', state: 'TX' })).persist();
    secPool.intercept({ path: '/Archives/edgar/data/2000123/000200012326000201/primary_doc.xml', method: 'GET' }).reply(200, makeFormDXml({ formType: 'D', cik: '0002000123', name: '=SUM(1,1) Formula Capital LP', industry: 'Pooled Investment Fund', offeringAmount: 'Indefinite', state: 'NY' })).persist();
    secPool.intercept({ path: '/Archives/edgar/data/1987654/000198765426000102/primary_doc.xml', method: 'GET' }).reply(200, makeFormDXml({ formType: 'D/A', cik: '0001987654', name: 'Acme Robotics Inc.', industry: 'Other Technology', offeringAmount: '7500000', state: 'TX', previousAccessionNo: '0001987654-26-000101' })).persist();
    secPool.intercept({ path: '/Archives/edgar/data/999888/000099988826000301/primary_doc.xml', method: 'GET' }).reply(200, makeFormDXml({ formType: 'D', cik: '0000999888', name: 'CloudMesh AI Holdings Inc.', industry: 'Other Technology', offeringAmount: '2000000', state: 'CA' })).persist();
    secPool.intercept({ path: '/Archives/edgar/data/333444/000033344426000401/primary_doc.xml', method: 'GET' }).reply(200, makeFormDXml({ formType: 'D', cik: '0000333444', name: 'VectorBio Health Inc.', industry: 'Biotechnology', offeringAmount: '12000000', state: 'MA' })).persist();

    const client = new EdgarClient({
      secUserAgent: 'NamekartPhase7Demo/1.0 (demo-offline@example.invalid)',
      rateGate: createPgSecRateGate(db.signalsPool),
      maxRps: 3,
      testHooks: { createDispatcher: () => mockAgent },
    });

    console.log('=== 1. Offline Resumable Backfill (2026-11-08 to 2026-11-11) ===');
    const days = enumerateCalendarDays('2026-11-08', '2026-11-11');
    const bf = await runBackfill({ pool: db.signalsPool, client, days });
    console.log(JSON.stringify(bf));

    const signalsToken = generateRawToken();
    const opsToken = generateRawToken();
    const tokenStore: TokenStore = {
      async listActiveTokens() {
        return [
          {
            caller_name: 'signals',
            token_hash: hashToken(signalsToken),
            requests_per_minute: 60,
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
      shotsDir: '/tmp/phase7-unused',
      shotsMaxBytes: 5 * 1024 * 1024 * 1024,
      domainMinIntervalMs: 2000,
      robotsCacheTtlMs: 86_400_000,
      metricsToken: generateRawToken(),
    });

    const app = await buildServer({
      config,
      pool: db.fetchPool,
      signalsRoPool: db.signalsRoPool,
      tokenStore,
    });

    try {
      console.log('\n=== 2. Query Feed (default exclude_funds=true) ===');
      const feedRes = await app.inject({
        method: 'GET',
        url: '/v1/funding-events?exclude_funds=true&limit=10',
        headers: { authorization: `Bearer ${signalsToken}` },
      });
      console.log(`status=${feedRes.statusCode}`, JSON.stringify(feedRes.json()));

      console.log('\n=== 3. Amendment Chain GET /v1/funding-events/:accession_no ===');
      const itemRes = await app.inject({
        method: 'GET',
        url: '/v1/funding-events/0001987654-26-000102',
        headers: { authorization: `Bearer ${signalsToken}` },
      });
      console.log(`status=${itemRes.statusCode}`, JSON.stringify(itemRes.json()));

      console.log('\n=== 4. CSV Export with formula injection neutralization (exclude_funds=false) ===');
      const csvRes = await app.inject({
        method: 'GET',
        url: '/v1/funding-events?exclude_funds=false',
        headers: {
          authorization: `Bearer ${signalsToken}`,
          accept: 'text/csv',
        },
      });
      console.log(`status=${csvRes.statusCode} x-truncated=${csvRes.headers['x-truncated']}`);
      console.log(csvRes.body);

      console.log('\n=== 5. Scoped Collector Status (/v1/collector/status) ===');
      const forbiddenStatus = await app.inject({
        method: 'GET',
        url: '/v1/collector/status',
        headers: { authorization: `Bearer ${signalsToken}` },
      });
      const opsStatus = await app.inject({
        method: 'GET',
        url: '/v1/collector/status',
        headers: { authorization: `Bearer ${opsToken}` },
      });
      console.log(`signals:read only -> ${forbiddenStatus.statusCode}`);
      console.log(`signals:ops token -> ${opsStatus.statusCode} ${opsStatus.body}`);
    } finally {
      await app.close();
      await client.close();
    }
  } finally {
    await mockAgent.close();
    await db.drop();
  }
}

main().catch((err) => {
  console.error('Phase 7 demo failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
