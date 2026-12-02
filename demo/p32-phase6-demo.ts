import { MockAgent } from 'undici';
import {
  collectDays,
  countDailyIndexes,
  reconcileWeeklyIndex,
  verifyIndexVsDbCounts,
} from '../src/p32/collector.js';
import { countNewNonFundEvents } from '../src/p32/dedupe.js';
import { createPgSecRateGate, EdgarClient } from '../src/p32/edgar-client.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';
import { createThrowawayTestDb } from '../tests/helpers/throwaway-db.js';

function makeFormDXml(opts: {
  formType: 'D' | 'D/A';
  cik: string;
  name: string;
  industry: string;
  offeringAmount: string;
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
    <issuerAddress><city>Austin</city><stateOrCountry>TX</stateOrCountry></issuerAddress>
    <entityType>Corporation</entityType>
  </primaryIssuer>
  <relatedPersonsList>
    <relatedPersonInfo>
      <relatedPersonName><firstName>Jane</firstName><lastName>Doe</lastName></relatedPersonName>
      <relatedPersonAddress><street1>999 Private Rd</street1><zipCode>78701</zipCode></relatedPersonAddress>
      <relatedPersonRelationshipList><relationship>Director</relationship></relatedPersonRelationshipList>
    </relatedPersonInfo>
  </relatedPersonsList>
  <offeringData>
    <industryGroup><industryGroupType>${opts.industry}</industryGroupType></industryGroup>
    <federalExemptionsExclusions><item>06b</item></federalExemptionsExclusions>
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
  'Description:           SYNTHETIC Daily Index of Forms (OFFLINE PHASE 6 DEMO - NO LIVE SEC CALLS)',
  'Last Data Received:    Nov 11 2026',
  '',
  'Form Type   Company Name                                                  CIK         Date Filed  File Name',
  '---------------------------------------------------------------------------------------------------------------------------------------------',
].join('\n');

async function main(): Promise<void> {
  const db = await createThrowawayTestDb();

  try {
    // All fixture dispatches are injected strictly in code via MockAgent (never env/config, zero sec.gov calls).
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    const secPool = mockAgent.get('https://www.sec.gov');

    const day20261109 = [
      IDX_HEADER,
      'D           Acme Robotics Inc.                                            1987654     2026-11-09  edgar/data/1987654/0001987654-26-000101.txt',
      'D           Horizon Alpha Capital Partners, LP                            2000123     2026-11-09  edgar/data/2000123/0002000123-26-000201.txt',
    ].join('\n');

    const day20261110 = [
      IDX_HEADER,
      '10-K        Public Filing Corp                                            1111111     2026-11-10  edgar/data/1111111/0001111111-26-000001.txt',
      'D/A         Acme Robotics Inc.                                            1987654     2026-11-10  edgar/data/1987654/0001987654-26-000102.txt',
      'D           CloudMesh AI Holdings, Inc.                                   999888      2026-11-10  edgar/data/999888/0000999888-26-000301.txt',
    ].join('\n');

    const day20261111 = [
      IDX_HEADER,
      'D           VectorBio Health Inc.                                         333444      2026-11-11  edgar/data/333444/0000333444-26-000401.txt',
    ].join('\n');

    const weeklyRebuilt = [
      IDX_HEADER,
      'D           Acme Robotics Inc.                                            1987654     2026-11-09  edgar/data/1987654/0001987654-26-000101.txt',
      'D           Horizon Alpha Capital Partners, LP                            2000123     2026-11-09  edgar/data/2000123/0002000123-26-000201.txt',
      'D/A         Acme Robotics Inc.                                            1987654     2026-11-10  edgar/data/1987654/0001987654-26-000102.txt',
      'D           CloudMesh AI Holdings, Inc.                                   999888      2026-11-10  edgar/data/999888/0000999888-26-000301.txt',
      'D           VectorBio Health Inc.                                         333444      2026-11-11  edgar/data/333444/0000333444-26-000401.txt',
    ].join('\n');

    const stubRoutes = () => {
      secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261108.idx', method: 'GET' }).reply(404, 'Not Found').persist();
      secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261109.idx', method: 'GET' }).reply(200, day20261109).persist();
      secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261110.idx', method: 'GET' }).reply(200, day20261110).persist();
      secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261111.idx', method: 'GET' }).reply(200, day20261111).persist();
      secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261114.idx', method: 'GET' }).reply(200, weeklyRebuilt).persist();

      secPool.intercept({ path: '/Archives/edgar/data/1987654/000198765426000101/primary_doc.xml', method: 'GET' }).reply(200, makeFormDXml({ formType: 'D', cik: '0001987654', name: 'Acme Robotics Inc.', industry: 'Other Technology', offeringAmount: '5000000' })).persist();
      secPool.intercept({ path: '/Archives/edgar/data/2000123/000200012326000201/primary_doc.xml', method: 'GET' }).reply(200, makeFormDXml({ formType: 'D', cik: '0002000123', name: 'Horizon Alpha Capital Partners, LP', industry: 'Pooled Investment Fund', offeringAmount: 'Indefinite' })).persist();
      secPool.intercept({ path: '/Archives/edgar/data/1987654/000198765426000102/primary_doc.xml', method: 'GET' }).reply(200, makeFormDXml({ formType: 'D/A', cik: '0001987654', name: 'Acme Robotics Inc.', industry: 'Other Technology', offeringAmount: '7500000', previousAccessionNo: '0001987654-26-000101' })).persist();
      secPool.intercept({ path: '/Archives/edgar/data/999888/000099988826000301/primary_doc.xml', method: 'GET' }).reply(200, makeFormDXml({ formType: 'D', cik: '0000999888', name: 'CloudMesh AI Holdings, Inc.', industry: 'Other Technology', offeringAmount: '2000000' })).persist();
      secPool.intercept({ path: '/Archives/edgar/data/333444/000033344426000401/primary_doc.xml', method: 'GET' }).reply(200, makeFormDXml({ formType: 'D', cik: '0000333444', name: 'VectorBio Health Inc.', industry: 'Biotechnology', offeringAmount: '12000000' })).persist();
    };
    stubRoutes();

    const rateGate = createPgSecRateGate(db.signalsPool);
    const client = new EdgarClient({
      secUserAgent: 'NamekartPhase6Demo/1.0 (demo-offline@example.invalid)',
      rateGate,
      maxRps: 3,
      testHooks: { createDispatcher: () => mockAgent },
    });

    const fourDays = ['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11'];

    console.log('=== 1. Count 4 synthetic daily indexes (with weekend 404 skip) ===');
    const indexCounts = await countDailyIndexes(client, fourDays);
    console.log(JSON.stringify({
      daysChecked: indexCounts.daysChecked,
      skippedDays: indexCounts.skippedDays,
      daysWithData: indexCounts.daysWithData,
      totalD: indexCounts.totalD,
      totalDA: indexCounts.totalDA,
      totalFormD: indexCounts.totalFormD,
      perDay: indexCounts.perDay,
    }));

    console.log('\n=== 2. First 3-day ingest (run #1) into throwaway signals schema ===');
    const run1 = await collectDays({ pool: db.signalsPool, client, days: fourDays });
    const cmp1 = await verifyIndexVsDbCounts(db.signalsPool, indexCounts.entries, fourDays);
    const nonFundNew = await countNewNonFundEvents(db.signalsPool);
    console.log(JSON.stringify({ run1: run1.days, verify: cmp1, nonFundNewEvents: nonFundNew }));

    console.log('\n=== 3. Idempotent re-run across same 3 days (run #2 must change nothing) ===');
    const run2 = await collectDays({ pool: db.signalsPool, client, days: fourDays });
    const cmp2 = await verifyIndexVsDbCounts(db.signalsPool, indexCounts.entries, fourDays);
    console.log(JSON.stringify({ run2: run2.days, verifyAfterRerun: cmp2 }));

    console.log('\n=== 4. Weekly rebuild reconciliation (no unexpected deletions) ===');
    const rec = await reconcileWeeklyIndex({
      pool: db.signalsPool,
      client,
      weeklyIndexUrl: 'https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/form.20261114.idx',
      windowStart: '2026-11-08',
      windowEnd: '2026-11-11',
    });
    console.log(JSON.stringify(rec));

    await client.close();
    await mockAgent.close();
  } finally {
    await db.drop();
  }
}

main().catch((err) => {
  console.error('Phase 6 demo failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
