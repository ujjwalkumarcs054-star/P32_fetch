import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import { MockAgent } from 'undici';
import { describe, expect, it } from 'vitest';
import {
  buildChildProcessEnv,
  loadConfig,
  loadMigrationConfig,
  SEC_DEFAULT_RPS,
  SEC_RATE_CEILING_RPS,
} from '../src/config.js';
import {
  buildDailyIndexUrl,
  createMemoryTestRateGate,
  EdgarClient,
  EdgarClientError,
  parseDailyFormIndex,
  parseDailyFormIndexStrict,
  validateSecUrl,
  validateSecUserAgent,
} from '../src/p32/edgar-client.js';
import {
  FORM_D_XML_MAX_BYTES,
  buildVehicleRules,
  FormDParseError,
  looksLikeInvestmentVehicle,
  parseFormDXml,
} from '../src/p32/parser.js';
import { LATEST_SCHEMA_MIGRATION, verifyLatestMigration } from '../src/shared/db.js';

// SYNTHETIC Form D XML fixtures only (never calls sec.gov; SEC live schema variants remain UNVERIFIED).
const SYNTHETIC_FORM_D_XML = `<?xml version="1.0"?>
<edgarSubmission>
  <schemaVersion>X0708</schemaVersion>
  <submissionType>D</submissionType>
  <testOrLive>LIVE</testOrLive>
  <primaryIssuer>
    <cik>0001987654</cik>
    <entityName>Acme Robotics Inc.</entityName>
    <issuerAddress>
      <street1>100 Private Alley</street1>
      <street2>Suite 400</street2>
      <city>Austin</city>
      <stateOrCountry>TX</stateOrCountry>
      <zipCode>78701</zipCode>
    </issuerAddress>
    <jurisdictionOfInc>DE</jurisdictionOfInc>
    <entityType>Corporation</entityType>
    <yearOfInc>
      <withinFiveYears>true</withinFiveYears>
      <value>2024</value>
    </yearOfInc>
  </primaryIssuer>
  <issuerList>
    <issuer>
      <cik>0000009999</cik>
      <entityName>Secondary Co-Issuer Should Be Ignored</entityName>
    </issuer>
  </issuerList>
  <relatedPersonsList>
    <relatedPersonInfo>
      <relatedPersonName>
        <firstName>Ada</firstName>
        <middleName>M</middleName>
        <lastName>Lovelace</lastName>
      </relatedPersonName>
      <relatedPersonAddress>
        <street1>42 Secret Home St</street1>
        <city>Austin</city>
        <stateOrCountry>TX</stateOrCountry>
        <zipCode>78702</zipCode>
      </relatedPersonAddress>
      <relatedPersonRelationshipList>
        <relationship>Executive Officer</relationship>
        <relationship>Director</relationship>
      </relatedPersonRelationshipList>
    </relatedPersonInfo>
  </relatedPersonsList>
  <offeringData>
    <industryGroup>
      <industryGroupType>Other Technology</industryGroupType>
    </industryGroup>
    <issuerSize>
      <revenueRange>$1 - $1,000,000</revenueRange>
    </issuerSize>
    <federalExemptionsExclusions>
      <item>06b</item>
      <item>06c</item>
    </federalExemptionsExclusions>
    <typeOfFiling>
      <newOrAmendment>
        <isAmendment>false</isAmendment>
      </newOrAmendment>
      <dateOfFirstSale>
        <value>2026-10-28</value>
      </dateOfFirstSale>
    </typeOfFiling>
    <offeringSalesAmounts>
      <totalOfferingAmount>5000000</totalOfferingAmount>
      <totalAmountSold>2500000</totalAmountSold>
    </offeringSalesAmounts>
    <investors>
      <totalNumberAlreadyInvested>4</totalNumberAlreadyInvested>
    </investors>
  </offeringData>
</edgarSubmission>`;

const SYNTHETIC_FORM_DA_XML = `<?xml version="1.0"?>
<edgarSubmission>
  <submissionType>D/A</submissionType>
  <unexpectedNewTopTag>ignored</unexpectedNewTopTag>
  <primaryIssuer>
    <cik>2000123</cik>
    <entityName>Horizon Alpha Capital Partners, LP</entityName>
    <issuerAddress>
      <city>New York</city>
      <stateOrCountry>NY</stateOrCountry>
    </issuerAddress>
    <entityType>Limited Partnership</entityType>
  </primaryIssuer>
  <offeringData>
    <unexpectedOfferingField>1</unexpectedOfferingField>
    <industryGroup>
      <industryGroupType>Pooled Investment Fund</industryGroupType>
    </industryGroup>
    <federalExemptionsExclusions>
      <item>06c</item>
    </federalExemptionsExclusions>
    <typeOfFiling>
      <newOrAmendment>
        <isAmendment>true</isAmendment>
        <previousAccessionNumber>0002000123-25-000011</previousAccessionNumber>
      </newOrAmendment>
      <dateOfFirstSale>
        <yetToOccur>true</yetToOccur>
      </dateOfFirstSale>
    </typeOfFiling>
    <offeringSalesAmounts>
      <totalOfferingAmount>Indefinite</totalOfferingAmount>
      <totalAmountSold>0</totalAmountSold>
    </offeringSalesAmounts>
  </offeringData>
</edgarSubmission>`;

describe('Phase 5: P32 EDGAR Client, Index Reader, Form D Parser & Signals Schema (Offline)', () => {
  it('reads SEC_USER_AGENT from config; SEC_MAX_RPS defaults to 3, accepts up to the 10 req/s ceiling and rejects anything above or invalid', () => {
    const baseEnv = {
      DATABASE_URL: 'postgres://fetch_app:pw@127.0.0.1:5432/fetch_service',
      SEC_USER_AGENT: 'NamekartResearch/1.0 (ops@example.com)',
    };

    expect(SEC_DEFAULT_RPS).toBe(3);
    expect(SEC_RATE_CEILING_RPS).toBe(10);
    expect(loadConfig(baseEnv).secMaxRps).toBe(3);

    const raised = loadConfig({ ...baseEnv, SEC_MAX_RPS: '10' });
    expect(raised.secMaxRps).toBe(10);

    const lowered = loadConfig({ ...baseEnv, SEC_MAX_RPS: '1.5' });
    expect(lowered.secMaxRps).toBe(1.5);

    // Above the ceiling or not a number: startup fails, naming the variable but never echoing the value.
    for (const bad of ['11', '10.5', 'abc', '0', '-1']) {
      let message = '';
      try {
        loadConfig({ ...baseEnv, SEC_MAX_RPS: bad });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain('SEC_MAX_RPS');
      expect(message).not.toContain(bad === '0' ? 'never-matches' : ` ${bad}`);
    }

    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    const client = new EdgarClient({
      secUserAgent: raised.secUserAgent,
      rateGate: createMemoryTestRateGate(),
      maxRps: 10,
      testHooks: { createDispatcher: () => mockAgent },
    });
    expect(client.effectiveMaxRps).toBe(10);

    // The client itself caps at the ceiling, whatever the caller asks for.
    const overAsk = new EdgarClient({
      secUserAgent: raised.secUserAgent,
      rateGate: createMemoryTestRateGate(),
      maxRps: 50,
      testHooks: { createDispatcher: () => mockAgent },
    });
    expect(overAsk.effectiveMaxRps).toBe(SEC_RATE_CEILING_RPS);
    const defaultRate = new EdgarClient({
      secUserAgent: raised.secUserAgent,
      rateGate: createMemoryTestRateGate(),
      testHooks: { createDispatcher: () => mockAgent },
    });
    expect(defaultRate.effectiveMaxRps).toBe(3);
  });

  it('requires Postgres rateGate for live network EdgarClient and forbids server/routes from importing edgar-client', async () => {
    // Refuses to instantiate without a Postgres rate gate or offline MockAgent fixture dispatcher
    expect(() => new EdgarClient({ secUserAgent: 'NamekartResearch/1.0 (ops@example.com)' })).toThrowError(
      EdgarClientError,
    );

    const mockAgent = new MockAgent();
    expect(
      () =>
        new EdgarClient({
          secUserAgent: 'NamekartResearch/1.0 (ops@example.com)',
          rateGate: createMemoryTestRateGate(),
        }),
    ).toThrowError(EdgarClientError);
    await mockAgent.close();

    // Server and HTTP route files must never import edgar-client or construct EdgarClient
    const protectedFiles = ['src/server.ts', 'src/fetch/routes.ts', 'src/p32/routes.ts'];
    for (const rel of protectedFiles) {
      const content = await fs.readFile(path.resolve(rel), 'utf8');
      expect(content).not.toMatch(/edgar-client/i);
      expect(content).not.toMatch(/\bEdgarClient\b/);
    }

    // Production files (outside config.ts) and CLI scripts must never import loadTestDbUrls or throwaway-db
    async function listTsFiles(dir: string): Promise<string[]> {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...(await listTsFiles(full)));
        } else if (entry.isFile() && entry.name.endsWith('.ts')) {
          files.push(full);
        }
      }
      return files;
    }

    const srcAndScripts = [
      ...(await listTsFiles(path.resolve('src'))),
      ...(await listTsFiles(path.resolve('scripts'))),
    ];
    for (const filePath of srcAndScripts) {
      if (path.resolve(filePath) === path.resolve('src/config.ts')) {
        continue;
      }
      const text = await fs.readFile(filePath, 'utf8');
      expect(text, `${filePath} must not reference loadTestDbUrls`).not.toMatch(/\bloadTestDbUrls\b/);
      expect(text, `${filePath} must not import throwaway-db`).not.toMatch(/throwaway-db/i);
    }
  });

  it('refuses SEC requests when SEC_USER_AGENT or contact email is missing (never invents an address)', () => {
    expect(() => validateSecUserAgent(undefined)).toThrowError(EdgarClientError);
    expect(() => validateSecUserAgent('')).toThrowError(EdgarClientError);
    expect(() => validateSecUserAgent('NamekartResearch/1.0')).toThrowError(EdgarClientError);
    expect(() => new EdgarClient({ secUserAgent: null })).toThrowError(EdgarClientError);
    expect(validateSecUserAgent('NamekartResearch/1.0 (sec-ops@example.com)')).toContain(
      'sec-ops@example.com',
    );
  });

  it('enforces the default 3 req/s (334 ms) and the configured rate up to the 10 req/s ceiling in the single-process bucket', async () => {
    let fakeNow = 10_000;
    const sleepCalls: number[] = [];

    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    const secPool = mockAgent.get('https://www.sec.gov');
    secPool.intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261110.idx', method: 'GET' }).reply(404, '').times(7);

    const client = new EdgarClient({
      secUserAgent: 'NamekartResearch/1.0 (sec-ops@example.com)',
      rateGate: createMemoryTestRateGate({
        nowMs: () => fakeNow,
        sleepFn: async (ms: number) => {
          sleepCalls.push(ms);
          fakeNow += ms;
        },
      }),
      // No maxRps given: the default rate is 3 req/s (334 ms interval).
      testHooks: {
        createDispatcher: () => mockAgent,
        sleepFn: async (ms: number) => {
          fakeNow += ms;
        },
      },
    });

    const startNow = fakeNow;
    await Promise.all(
      Array.from({ length: 7 }, () => client.fetchDailyIndex('2026-11-10')),
    );
    const elapsedMs = fakeNow - startNow;

    // 7 requests at 3 req/s means >= 6 intervals * 334 ms = 2004 ms
    expect(elapsedMs).toBeGreaterThanOrEqual(2000);
    expect(sleepCalls.length).toBe(6);
    await mockAgent.close();

    // At the 10 req/s ceiling the interval is 100 ms: 7 requests take >= 6 * 100 ms and well under the 3 req/s time.
    let fastNow = 10_000;
    const fastSleeps: number[] = [];
    const fastAgent = new MockAgent();
    fastAgent.disableNetConnect();
    fastAgent
      .get('https://www.sec.gov')
      .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261110.idx', method: 'GET' })
      .reply(404, '')
      .times(7);
    const fastClient = new EdgarClient({
      secUserAgent: 'NamekartResearch/1.0 (sec-ops@example.com)',
      rateGate: createMemoryTestRateGate({
        nowMs: () => fastNow,
        sleepFn: async (ms: number) => {
          fastSleeps.push(ms);
          fastNow += ms;
        },
      }),
      maxRps: 10,
      testHooks: {
        createDispatcher: () => fastAgent,
        sleepFn: async (ms: number) => {
          fastNow += ms;
        },
      },
    });
    const fastStart = fastNow;
    await Promise.all(Array.from({ length: 7 }, () => fastClient.fetchDailyIndex('2026-11-10')));
    expect(fastNow - fastStart).toBeGreaterThanOrEqual(600);
    expect(fastNow - fastStart).toBeLessThan(1000);
    expect(fastSleeps.length).toBe(6);
    await fastAgent.close();
  });

  it('builds vehicle rules in code from escaped keyword lists: defaults match the old behaviour, a set list replaces them, metacharacters are literal', () => {
    // Defaults (unchanged behaviour)
    expect(looksLikeInvestmentVehicle('Acme Growth Fund LP')).toBe(true);
    expect(looksLikeInvestmentVehicle('Acme Real   Estate Co')).toBe(true);
    expect(looksLikeInvestmentVehicle('Acme Robotics Inc')).toBe(false);
    expect(looksLikeInvestmentVehicle('Acme Robotics Inc', { exemptions: ['3C.7'] })).toBe(true);
    expect(looksLikeInvestmentVehicle('Acme Robotics Inc', { industryGroup: 'REITS and Finance' })).toBe(true);

    // A configured list REPLACES the default list.
    const custom = buildVehicleRules({
      nameKeywords: ['sidecar'],
      exemptions: ['9z'],
      industryKeywords: ['land trust'],
    });
    expect(looksLikeInvestmentVehicle('Acme Growth Fund LP', { vehicleRules: custom })).toBe(false);
    expect(looksLikeInvestmentVehicle('Acme Sidecar Inc', { vehicleRules: custom })).toBe(true);
    expect(looksLikeInvestmentVehicle('Acme Robotics Inc', { exemptions: ['3C.7'], vehicleRules: custom })).toBe(false);
    expect(looksLikeInvestmentVehicle('Acme Robotics Inc', { exemptions: ['9Z'], vehicleRules: custom })).toBe(true);
    expect(
      looksLikeInvestmentVehicle('Acme Robotics Inc', { industryGroup: 'Big  Land Trust', vehicleRules: custom }),
    ).toBe(true);

    // Regex metacharacters in a keyword are literal (no injection, no ReDoS shape change).
    const meta = buildVehicleRules({ nameKeywords: ['a.b', '(x+)+'], exemptions: [], industryKeywords: [] });
    expect(meta.nameRegex.test('see a.b here')).toBe(true);
    expect(meta.nameRegex.test('see aXb here')).toBe(false);
    expect(meta.nameRegex.test('xxxxxxxxxxxxxxxxxxxxxxxxxxxxx!')).toBe(false);

    // The parser takes the rules too.
    const parsed = parseFormDXml(SYNTHETIC_FORM_D_XML, { vehicleRules: custom });
    expect(parsed.looksLikeVehicle).toBe(false);
  });

  it('parses synthetic EDGAR daily index retaining D and D/A only and skips 404 weekends', async () => {
    const idxContent = await fs.readFile(
      path.resolve('tests/fixtures/p32/synthetic-form-20261110.idx'),
      'utf8',
    );
    const parsed = parseDailyFormIndex(idxContent);
    expect(parsed).toHaveLength(3);
    expect(parsed.map((e) => e.formType)).toEqual(['D', 'D/A', 'D']);
    expect(parsed[0]).toMatchObject({
      formType: 'D',
      companyName: 'Acme Robotics Inc.',
      cik: '0001987654',
      dateFiled: '2026-11-10',
      accessionNo: '0001987654-26-000101',
      primaryXmlUrl:
        'https://www.sec.gov/Archives/edgar/data/1987654/000198765426000101/primary_doc.xml',
    });
    expect(parsed[2]!.cik).toBe('0000999888');
    expect(buildDailyIndexUrl('2026-11-10')).toBe(
      'https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/form.20261110.idx',
    );

    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    const secPool = mockAgent.get('https://www.sec.gov');
    secPool
      .intercept({ path: '/Archives/edgar/daily-index/2026/QTR4/form.20261108.idx', method: 'GET' })
      .reply(404, 'Not Found');

    const client = new EdgarClient({
      secUserAgent: 'NamekartResearch/1.0 (sec-ops@example.com)',
      rateGate: createMemoryTestRateGate({ sleepFn: async () => undefined }),
      testHooks: {
        createDispatcher: () => mockAgent,
        sleepFn: async () => undefined,
      },
    });

    const sunday = await client.fetchDailyIndex('2026-11-08');
    expect(sunday.skipped).toBe(true);
    expect(sunday.skipReason).toBe('weekend_or_holiday_404');
    expect(sunday.entries).toEqual([]);
    await mockAgent.close();
  });

  it('allows only https://www.sec.gov and https://data.sec.gov and refuses redirects off those hosts', async () => {
    expect(validateSecUrl('https://www.sec.gov/Archives/edgar/data/1/primary_doc.xml').hostname).toBe(
      'www.sec.gov',
    );
    expect(validateSecUrl('https://data.sec.gov/submissions/CIK0001987654.json').hostname).toBe(
      'data.sec.gov',
    );
    expect(() => validateSecUrl('http://www.sec.gov/test')).toThrowError(EdgarClientError);
    expect(() => validateSecUrl('https://evil.example/formd.xml')).toThrowError(EdgarClientError);
    expect(() => validateSecUrl('https://user:pass@www.sec.gov/test')).toThrowError(EdgarClientError);
    expect(() => validateSecUrl('https://www.sec.gov:8443/test')).toThrowError(EdgarClientError);

    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    mockAgent
      .get('https://www.sec.gov')
      .intercept({ path: '/Archives/edgar/data/1/redirect-off-host.xml', method: 'GET' })
      .reply(302, '', { headers: { location: 'https://evil.example/payload.xml' } });

    const client = new EdgarClient({
      secUserAgent: 'NamekartResearch/1.0 (sec-ops@example.com)',
      rateGate: createMemoryTestRateGate({ sleepFn: async () => undefined }),
      maxRetries: 0,
      testHooks: {
        createDispatcher: () => mockAgent,
        sleepFn: async () => undefined,
      },
    });

    await expect(
      client.getText('https://www.sec.gov/Archives/edgar/data/1/redirect-off-host.xml'),
    ).rejects.toMatchObject({ code: 'blocked_redirect' });
    await mockAgent.close();
  });

  it('falls back via index.json when primary_doc.xml returns 404 and pauses 10 minutes on 403/429', async () => {
    let fakeNow = 50_000;
    const sleepCalls: number[] = [];

    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    const secPool = mockAgent.get('https://www.sec.gov');

    secPool
      .intercept({ path: '/Archives/edgar/data/1987654/000198765426000101/primary_doc.xml', method: 'GET' })
      .reply(404, 'Missing primary_doc.xml');
    secPool
      .intercept({ path: '/Archives/edgar/data/1987654/000198765426000101/index.json', method: 'GET' })
      .reply(
        200,
        JSON.stringify({
          directory: {
            item: [{ name: 'FilingSummary.xml' }, { name: 'form_d_custom.xml' }],
          },
        }),
      );
    // Simulate a 429 before serving the XML, triggering the 10-minute pause
    secPool
      .intercept({ path: '/Archives/edgar/data/1987654/000198765426000101/form_d_custom.xml', method: 'GET' })
      .reply(429, 'Too Many Requests');
    secPool
      .intercept({ path: '/Archives/edgar/data/1987654/000198765426000101/form_d_custom.xml', method: 'GET' })
      .reply(200, SYNTHETIC_FORM_D_XML);

    const client = new EdgarClient({
      secUserAgent: 'NamekartResearch/1.0 (sec-ops@example.com)',
      rateGate: createMemoryTestRateGate({
        nowMs: () => fakeNow,
        sleepFn: async (ms: number) => {
          sleepCalls.push(ms);
          fakeNow += ms;
        },
      }),
      maxRetries: 1,
      testHooks: {
        createDispatcher: () => mockAgent,
        sleepFn: async (ms: number) => {
          fakeNow += ms;
        },
      },
    });

    const xml = await client.fetchFormDXml({
      primaryXmlUrl:
        'https://www.sec.gov/Archives/edgar/data/1987654/000198765426000101/primary_doc.xml',
      indexJsonUrl:
        'https://www.sec.gov/Archives/edgar/data/1987654/000198765426000101/index.json',
    });

    expect(xml.usedFallbackIndexJson).toBe(true);
    expect(xml.url).toBe(
      'https://www.sec.gov/Archives/edgar/data/1987654/000198765426000101/form_d_custom.xml',
    );
    expect(sleepCalls.some((ms) => ms >= 600_000)).toBe(true);
    await mockAgent.close();
  });

  it('parses synthetic D and D/A XML, discards related-person street addresses, and tracks unknown tags', () => {
    const parsedD = parseFormDXml(SYNTHETIC_FORM_D_XML);
    expect(parsedD.formType).toBe('D');
    expect(parsedD.cik).toBe('0001987654');
    expect(parsedD.companyName).toBe('Acme Robotics Inc.');
    expect(parsedD.normalizedName).toBe('acme robotics');
    expect(parsedD.jurisdictionInc).toBe('DE');
    expect(parsedD.yearInc).toBe(2024);
    expect(parsedD.hqCity).toBe('Austin');
    expect(parsedD.hqStateOrCountry).toBe('TX');
    expect(parsedD.industryGroup).toBe('Other Technology');
    expect(parsedD.isFund).toBe(false);
    expect(parsedD.looksLikeVehicle).toBe(false);
    expect(parsedD.exemptions).toEqual(['06b', '06c']);
    expect(parsedD.dateFirstSale).toBe('2026-10-28');
    expect(parsedD.offeringAmount).toBe(5_000_000);
    expect(parsedD.offeringIndefinite).toBe(false);
    expect(parsedD.amountSold).toBe(2_500_000);
    expect(parsedD.investorCount).toBe(4);
    expect(parsedD.isAmendment).toBe(false);
    expect(parsedD.previousAccessionNo).toBeNull();
    expect(parsedD.relatedPersons).toEqual([
      { name: 'Ada M Lovelace', roles: ['Executive Officer', 'Director'] },
    ]);
    // Ensure street addresses of related persons are never retained
    const serialized = JSON.stringify(parsedD);
    expect(serialized).not.toContain('42 Secret Home St');
    expect(serialized).not.toContain('78702');
    expect(serialized).not.toContain('Secondary Co-Issuer');

    const parsedDA = parseFormDXml(SYNTHETIC_FORM_DA_XML);
    expect(parsedDA.formType).toBe('D/A');
    expect(parsedDA.cik).toBe('0002000123');
    expect(parsedDA.isFund).toBe(true);
    expect(parsedDA.looksLikeVehicle).toBe(true);
    expect(parsedDA.offeringIndefinite).toBe(true);
    expect(parsedDA.offeringAmount).toBeNull();
    expect(parsedDA.dateFirstSale).toBeNull();
    expect(parsedDA.isAmendment).toBe(true);
    expect(parsedDA.previousAccessionNo).toBe('0002000123-25-000011');
    expect(parsedDA.unknownElements).toContain('unexpectedNewTopTag');
    expect(parsedDA.unknownElements).toContain('offeringData.unexpectedOfferingField');
  });

  it('accepts signatureBlock inside offeringData without unknownElements and classifies 3C/3C.1/3C.7 & REIT filings as vehicles while keeping declared isFund', () => {
    const syntheticOfferingSigReitXml = `<?xml version="1.0"?>
<edgarSubmission>
  <schemaVersion>X0708</schemaVersion>
  <submissionType>D</submissionType>
  <testOrLive>LIVE</testOrLive>
  <primaryIssuer>
    <cik>0003334445</cik>
    <entityName>Boreal Crest Storage Trust LLC</entityName>
    <issuerAddress>
      <city>Denver</city>
      <stateOrCountry>CO</stateOrCountry>
    </issuerAddress>
    <entityType>Limited Liability Company</entityType>
    <yearOfInc>
      <value>2025</value>
    </yearOfInc>
  </primaryIssuer>
  <offeringData>
    <industryGroup>
      <industryGroupType>REITS and Finance</industryGroupType>
    </industryGroup>
    <issuerSize>
      <revenueRange>Decline to Disclose</revenueRange>
    </issuerSize>
    <federalExemptionsExclusions>
      <item>06b</item>
      <item>3C.7</item>
    </federalExemptionsExclusions>
    <typeOfFiling>
      <newOrAmendment>
        <isAmendment>false</isAmendment>
      </newOrAmendment>
      <dateOfFirstSale>
        <value>2026-11-15</value>
      </dateOfFirstSale>
    </typeOfFiling>
    <offeringSalesAmounts>
      <totalOfferingAmount>1000000</totalOfferingAmount>
      <totalAmountSold>250000</totalAmountSold>
    </offeringSalesAmounts>
    <investors>
      <totalNumberAlreadyInvested>2</totalNumberAlreadyInvested>
    </investors>
    <signatureBlock>
      <authorizedRepresentative>false</authorizedRepresentative>
      <signature>
        <issuerName>Boreal Crest Storage Trust LLC</issuerName>
        <signatureName>/s/Jordan SyntheticSigner</signatureName>
        <nameOfSigner>Jordan SyntheticSigner</nameOfSigner>
        <signatureTitle>Managing Member</signatureTitle>
        <signatureDate>2026-11-20</signatureDate>
      </signature>
    </signatureBlock>
  </offeringData>
</edgarSubmission>`;

    const reitParsed = parseFormDXml(syntheticOfferingSigReitXml);
    expect(reitParsed.unknownElements).toEqual([]);
    expect(reitParsed.isFund).toBe(false);
    expect(reitParsed.looksLikeVehicle).toBe(true);
    expect(reitParsed.exemptions).toEqual(['06b', '3C.7']);
    expect(reitParsed.industryGroup).toBe('REITS and Finance');

    // Pure exemption-triggered cases (operating-looking name + neutral industry, 3C or 3C.1)
    for (const ex of ['3C', '3C.1', '3C.7']) {
      const exXml = syntheticOfferingSigReitXml
        .replace('Boreal Crest Storage Trust LLC', 'Copper Peak Computing Inc.')
        .replace('REITS and Finance', 'Other Technology')
        .replace('<item>3C.7</item>', `<item>${ex}</item>`);
      const p = parseFormDXml(exXml);
      expect(p.unknownElements).toEqual([]);
      expect(p.isFund).toBe(false);
      expect(p.looksLikeVehicle).toBe(true);
    }

    // REIT industry-group alone triggers looksLikeVehicle even without 3C exemption or keywords
    const reitOnlyXml = syntheticOfferingSigReitXml
      .replace('Boreal Crest Storage Trust LLC', 'Copper Peak Properties Inc.')
      .replace('      <item>3C.7</item>\n', '');
    // Replace Properties keyword cleanly with neutral word
    const reitNeutralNameXml = reitOnlyXml.replace('Copper Peak Properties Inc.', 'Copper Peak Bricks Inc.');
    const reitOnly = parseFormDXml(reitNeutralNameXml);
    expect(reitOnly.isFund).toBe(false);
    expect(reitOnly.looksLikeVehicle).toBe(true);
  });

  it('rejects billion-laughs DTD/entity expansion XML and oversized XML payloads', async () => {
    const billionLaughsXml = `<?xml version="1.0"?>
<!DOCTYPE edgarSubmission [
  <!ENTITY lol "lol">
  <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
  <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
]>
<edgarSubmission>
  <submissionType>D</submissionType>
  <primaryIssuer>
    <cik>0001234567</cik>
    <entityName>&lol3;</entityName>
  </primaryIssuer>
</edgarSubmission>`;

    expect(() => parseFormDXml(billionLaughsXml)).toThrowError(FormDParseError);
    try {
      parseFormDXml(billionLaughsXml);
    } catch (err) {
      expect((err as FormDParseError).code).toBe('xml_dtd_forbidden');
    }

    // Over 10 MB XML payload rejected cleanly
    expect(FORM_D_XML_MAX_BYTES).toBe(10 * 1024 * 1024);
    const oversizedPayload = `<edgarSubmission><padding>${'A'.repeat(FORM_D_XML_MAX_BYTES + 64)}</padding></edgarSubmission>`;
    try {
      parseFormDXml(oversizedPayload);
      throw new Error('Expected oversized XML error');
    } catch (err) {
      expect(err).toBeInstanceOf(FormDParseError);
      expect((err as FormDParseError).code).toBe('xml_too_large');
    }

    // HTTP client also aborts oversized SEC XML stream before buffering into memory
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    mockAgent
      .get('https://www.sec.gov')
      .intercept({ path: '/Archives/edgar/data/1/huge.xml', method: 'GET' })
      .reply(200, 'X'.repeat(4096));

    const smallCapClient = new EdgarClient({
      secUserAgent: 'NamekartResearch/1.0 (sec-ops@example.com)',
      rateGate: createMemoryTestRateGate({ sleepFn: async () => undefined }),
      maxResponseBytes: 1024,
      testHooks: { createDispatcher: () => mockAgent },
    });

    await expect(
      smallCapClient.getText('https://www.sec.gov/Archives/edgar/data/1/huge.xml'),
    ).rejects.toMatchObject({ code: 'xml_too_large' });
    await mockAgent.close();
  });

  it('defines signals schema without street addresses and separates MIGRATION_DATABASE_URL from runtime config', async () => {
    const sql = await fs.readFile(path.resolve('migrations/003_signals_schema.sql'), 'utf8');
    expect(sql).toContain('CREATE SCHEMA "signals"');
    expect(sql).toContain('"signals".funding_events');
    expect(sql).toContain('accession_no TEXT NOT NULL UNIQUE');
    expect(sql).toContain('"signals".funding_related_persons');
    expect(sql).toContain('"signals".collector_runs');
    expect(sql).toContain('"signals".funding_rounds_v');

    // Inspect funding_related_persons block only: must have NO street address columns
    const rpMatch = /CREATE TABLE IF NOT EXISTS "signals"\.funding_related_persons\s*\(([\s\S]*?)\);/i.exec(
      sql,
    );
    expect(rpMatch).not.toBeNull();
    const rpBody = rpMatch![1]!.toLowerCase();
    expect(rpBody).toContain('name text not null');
    expect(rpBody).toContain('roles text[]');
    expect(rpBody).not.toContain('street');
    expect(rpBody).not.toContain('address');
    expect(rpBody).not.toContain('zip');

    // Runtime loadConfig does not require or read MIGRATION_DATABASE_URL
    const runtimeCfg = loadConfig({
      DATABASE_URL: 'postgres://fetch_app:pw@127.0.0.1:5432/fetch_service',
    });
    expect('migrationDatabaseUrl' in runtimeCfg).toBe(false);

    // loadMigrationConfig requires MIGRATION_DATABASE_URL and rejects scripts/migrate.ts if missing/bad without leaking secrets
    expect(() => loadMigrationConfig({})).toThrowError('MIGRATION_DATABASE_URL environment variable is required');
    const fakeMigSecret = 'mig_owner_secret_pw_555';
    const fakeMigUrl = `postgres://postgres:${fakeMigSecret}@127.0.0.1:1/fetch_service`;
    const execFileAsync = promisify(execFile);
    let combined = '';
    try {
      await execFileAsync(
        process.execPath,
        ['--import', 'tsx', path.resolve('scripts/migrate.ts')],
        {
          env: buildChildProcessEnv({ MIGRATION_DATABASE_URL: fakeMigUrl }),
          timeout: 10_000,
        },
      );
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      combined = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
    }
    expect(combined).not.toContain(fakeMigSecret);
    expect(combined).not.toContain(fakeMigUrl);
  });

  it('detects empty/truncated daily indexes cleanly and verifies LATEST_SCHEMA_MIGRATION at startup', async () => {
    expect(() => parseDailyFormIndexStrict('')).toThrowError(EdgarClientError);
    expect(() => parseDailyFormIndexStrict('Form Type  Company Name\n')).toThrowError(
      EdgarClientError,
    );
    expect(() =>
      parseDailyFormIndexStrict('Form Type  Company Name\n----------\nD  CutOffCorpWithoutCikOrFile'),
    ).toThrowError(EdgarClientError);

    expect(LATEST_SCHEMA_MIGRATION).toBe('013_funding_rounds_root_identity.sql');

    const missingTablePool = {
      async query() {
        const err = new Error('relation "fetch.schema_migrations" does not exist') as Error & {
          code?: string;
        };
        err.code = '42P01';
        throw err;
      },
    } as unknown as Pick<Pool, 'query'>;
    await expect(verifyLatestMigration(missingTablePool)).rejects.toThrowError(
      /013_funding_rounds_root_identity\.sql/,
    );

    const outdatedPool = {
      async query() {
        return { rowCount: 0, rows: [] };
      },
    } as unknown as Pick<Pool, 'query'>;
    await expect(verifyLatestMigration(outdatedPool)).rejects.toThrowError(
      /013_funding_rounds_root_identity\.sql/,
    );

    const upToDatePool = {
      async query() {
        return { rowCount: 1, rows: [{ '?column?': 1 }] };
      },
    } as unknown as Pick<Pool, 'query'>;
    await expect(verifyLatestMigration(upToDatePool)).resolves.toBeUndefined();
  });
});
