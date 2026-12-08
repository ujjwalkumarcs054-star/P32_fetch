import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withDefaults } from '../src/config.js';
import { storeParsedFormD } from '../src/p32/dedupe.js';
import { parseFormDXml } from '../src/p32/parser.js';
import {
  containsPersonData,
  redactExpired,
  redactForStorage,
  removeElements,
  stripRelatedPersonAddresses,
} from '../src/p32/redact.js';
import { runRelatedPersonRetention } from '../src/p32/retention.js';
import { runAllRetention } from '../scripts/retention.js';
import { createThrowawayTestDb, type ThrowawayTestDb } from './helpers/throwaway-db.js';

// SYNTHETIC fixtures only. All names and addresses below are invented.
function formDXml(opts: { companyName: string; cik: string; persons: Array<{ first: string; last: string; street: string }> }): string {
  const people = opts.persons
    .map(
      (p) => `
    <relatedPersonInfo>
      <relatedPersonName><firstName>${p.first}</firstName><lastName>${p.last}</lastName></relatedPersonName>
      <relatedPersonAddress>
        <street1>${p.street}</street1>
        <city>Austin</city>
        <stateOrCountry>TX</stateOrCountry>
        <zipCode>78702</zipCode>
      </relatedPersonAddress>
      <relatedPersonRelationshipList><relationship>Executive Officer</relationship><relationship>Director</relationship></relatedPersonRelationshipList>
    </relatedPersonInfo>`,
    )
    .join('');
  return `<?xml version="1.0"?>
<edgarSubmission>
  <submissionType>D</submissionType>
  <primaryIssuer>
    <cik>${opts.cik}</cik>
    <entityName>${opts.companyName}</entityName>
    <issuerAddress>
      <street1>100 Company Plaza</street1>
      <city>Austin</city>
      <stateOrCountry>TX</stateOrCountry>
      <zipCode>78701</zipCode>
    </issuerAddress>
    <entityType>Corporation</entityType>
  </primaryIssuer>
  <relatedPersonsList>${people}
  </relatedPersonsList>
  <offeringData>
    <industryGroup><industryGroupType>Other Technology</industryGroupType></industryGroup>
    <typeOfFiling>
      <newOrAmendment><isAmendment>false</isAmendment></newOrAmendment>
      <dateOfFirstSale><value>2026-11-01</value></dateOfFirstSale>
    </typeOfFiling>
    <offeringSalesAmounts><totalOfferingAmount>1000000</totalOfferingAmount><totalAmountSold>250000</totalAmountSold></offeringSalesAmounts>
    <investors><totalNumberAlreadyInvested>2</totalNumberAlreadyInvested></investors>
    <signatureBlock>
      <authorizedRepresentative>false</authorizedRepresentative>
      <signature>
        <issuerName>${opts.companyName}</issuerName>
        <signatureName>/s/Quentin Signerson</signatureName>
        <nameOfSigner>Quentin Signerson</nameOfSigner>
        <signatureTitle>Chief Signing Officer</signatureTitle>
        <signatureDate>2026-11-20</signatureDate>
      </signature>
    </signatureBlock>
  </offeringData>
</edgarSubmission>`;
}

const TWO_PERSONS = [
  { first: 'Ada', last: 'Lovelace', street: '42 Secret Home St' },
  { first: 'Grace', last: 'Hopper', street: '7 Hidden Hollow Rd' },
];

function withoutPersons<T extends { relatedPersons?: unknown }>(parsed: T): Omit<T, 'relatedPersons'> {
  const { relatedPersons: _ignored, ...rest } = parsed;
  return rest;
}

describe('redact.ts: element removal (decision #128)', () => {
  it('removes related-person addresses only, keeps the issuer address, and the result still parses to the same fields', () => {
    const xml = formDXml({ companyName: 'Acme Robotics Inc.', cik: '0001987654', persons: TWO_PERSONS });
    const stripped = redactForStorage(xml);

    expect(stripped).not.toMatch(/relatedPersonAddress/i);
    expect(stripped).not.toContain('42 Secret Home St');
    expect(stripped).not.toContain('7 Hidden Hollow Rd');
    // Company (issuer) address, person names and roles are all still there at ingest.
    expect(stripped).toContain('100 Company Plaza');
    expect(stripped).toContain('Lovelace');
    expect(stripped).toContain('Hopper');
    expect(stripped).toContain('<relationship>Director</relationship>');

    const before = parseFormDXml(xml);
    const after = parseFormDXml(stripped);
    expect(after.relatedPersons).toEqual(before.relatedPersons);
    expect(withoutPersons(after)).toEqual(withoutPersons(before));
    // Idempotent.
    expect(redactForStorage(stripped)).toBe(stripped);
  });

  it('removes the related-persons list and the signer name/title for expired filings, keeps everything else', () => {
    const xml = formDXml({ companyName: 'Acme Robotics Inc.', cik: '0001987654', persons: TWO_PERSONS });
    const expired = redactExpired(xml);

    for (const gone of ['relatedPerson', 'Lovelace', 'Hopper', 'Secret Home', 'Quentin', 'Signerson', 'Chief Signing Officer', 'nameOfSigner', 'signatureName', 'signatureTitle']) {
      expect(expired).not.toContain(gone);
    }
    // Kept: issuer and its address, offering data, the rest of the signature block.
    for (const kept of ['100 Company Plaza', '<entityName>Acme Robotics Inc.</entityName>', '<totalOfferingAmount>1000000</totalOfferingAmount>', '<authorizedRepresentative>false</authorizedRepresentative>', '<issuerName>Acme Robotics Inc.</issuerName>', '<signatureDate>2026-11-20</signatureDate>']) {
      expect(expired).toContain(kept);
    }
    const before = parseFormDXml(xml);
    const after = parseFormDXml(expired);
    expect(after.relatedPersons).toEqual([]);
    expect(withoutPersons(after)).toEqual(withoutPersons(before));
    expect(containsPersonData(expired)).toBe(false);
    expect(redactExpired(expired)).toBe(expired);
  });

  it('handles namespace prefixes, attributes (including > inside quotes), self-closing tags, nesting and comments', () => {
    const xml = [
      '<root>',
      '<!-- <relatedPersonAddress><street1>in a comment</street1></relatedPersonAddress> -->',
      '<ns:relatedPersonAddress kind="home>x"><street1>A St</street1></ns:relatedPersonAddress>',
      '<relatedPersonAddress/>',
      '<relatedPersonAddress a="1" />',
      '<relatedPersonAddress><relatedPersonAddress>inner</relatedPersonAddress>outer</relatedPersonAddress>',
      '<issuerAddress><street1>Keep Me</street1></issuerAddress>',
      '</root>',
    ].join('\n');
    const out = stripRelatedPersonAddresses(xml);
    expect(out).toContain('Keep Me');
    expect(out).not.toContain('A St');
    expect(out).not.toContain('inner');
    expect(out).not.toContain('outer');
    // The comment is not an element: the generic remover leaves it, redactForStorage then removes it (fail closed).
    expect(out).toContain('in a comment');
    expect(redactForStorage(xml)).not.toMatch(/relatedPersonAddress/i);
    expect(redactForStorage(xml)).toContain('Keep Me');
    expect(removeElements('<a><b>x</b></a>', 'b')).toBe('<a></a>');
  });

  it('fails closed to a fixed placeholder when the element name cannot be removed (for example inside CDATA)', () => {
    const xml = '<edgarSubmission><note><![CDATA[<relatedPersonAddress>x</relatedPersonAddress>]]></note></edgarSubmission>';
    const out = redactForStorage(xml);
    expect(out).not.toMatch(/relatedPersonAddress/i);
    expect(out).toContain('<redacted');
  });
});

describe('Related-person retention on a throwaway database (decision #128)', { timeout: 120_000 }, () => {
  let db: ThrowawayTestDb;

  beforeAll(async () => {
    db = await createThrowawayTestDb({ log: () => undefined });
  });

  afterAll(async () => {
    if (db) await db.drop();
  });

  async function ingest(accession: string, companyName: string, cik: string, persons = TWO_PERSONS): Promise<string> {
    const xml = formDXml({ companyName, cik, persons });
    await storeParsedFormD(db.signalsPool, {
      accessionNo: accession,
      filedDate: '2026-11-10',
      rawXml: xml,
      sourceUrl: 'https://example.invalid/synthetic',
      parsed: parseFormDXml(xml),
    });
    return xml;
  }

  it('never stores a related-person address at ingest, and keeps names until the period has passed', async () => {
    await ingest('0001000001-26-000001', 'Ingest Check Corp', '0001000001');
    const row = await db.signalsPool.query<{ raw_xml: string; n: string }>(
      `SELECT fe.raw_xml, (SELECT count(*) FROM "signals".funding_related_persons p WHERE p.event_id = fe.id)::text AS n
         FROM "signals".funding_events fe WHERE accession_no = '0001000001-26-000001'`,
    );
    expect(row.rows[0]!.raw_xml).not.toMatch(/relatedPersonAddress/i);
    expect(row.rows[0]!.raw_xml).not.toContain('42 Secret Home St');
    expect(row.rows[0]!.raw_xml).toContain('100 Company Plaza');
    expect(row.rows[0]!.n).toBe('2');
  });

  it('purges names and signer from expired filings only, scrubs legacy addresses, leaves everything else intact, and is idempotent', async () => {
    const now = new Date('2026-12-08T12:00:00Z');
    await ingest('0001000002-26-000002', 'Expired Filing Corp', '0001000002'); // will be 100 days old
    await ingest('0001000003-26-000003', 'Recent Filing Corp', '0001000003'); // 10 days old
    await ingest('0001000004-26-000004', 'Legacy Row Corp', '0001000004'); // 10 days old, legacy XML with addresses
    await db.signalsPool.query(
      `UPDATE "signals".funding_events SET first_seen_at = $2::timestamptz WHERE accession_no = $1`,
      ['0001000002-26-000002', new Date(now.getTime() - 100 * 86_400_000)],
    );
    await db.signalsPool.query(
      `UPDATE "signals".funding_events SET first_seen_at = $2::timestamptz WHERE accession_no = ANY($1::text[])`,
      [['0001000003-26-000003', '0001000004-26-000004'], new Date(now.getTime() - 10 * 86_400_000)],
    );
    await db.signalsPool.query(
      `UPDATE "signals".funding_events SET first_seen_at = $2::timestamptz WHERE accession_no = $1`,
      ['0001000001-26-000001', new Date(now.getTime() - 86_400_000)],
    );
    // Simulate a row stored before addresses were stripped at ingest.
    const legacyXml = formDXml({ companyName: 'Legacy Row Corp', cik: '0001000004', persons: TWO_PERSONS });
    await db.signalsPool.query(`UPDATE "signals".funding_events SET raw_xml = $2 WHERE accession_no = $1`, [
      '0001000004-26-000004',
      legacyXml,
    ]);

    const snapshot = async () =>
      (
        await db.signalsPool.query(
          `SELECT accession_no, company_name, cik, offering_amount::text, amount_sold::text, is_fund, looks_like_vehicle,
                  round_root_accession, orphan_amendment, first_seen_at
             FROM "signals".funding_events ORDER BY accession_no`,
        )
      ).rows;
    const eventsBefore = await snapshot();

    const report = await runRelatedPersonRetention(db.signalsPool, { retentionDays: 90, now, batchSize: 2 });
    expect(report).toEqual({
      relatedPersonRowsDeleted: 2,
      rawXmlListsRemoved: 1,
      rawXmlSignersRemoved: 1,
      rawXmlAddressesScrubbed: 1,
    });
    expect(Object.values(report).every((v) => typeof v === 'number')).toBe(true);

    // Everything outside raw_xml and the persons table is unchanged.
    expect(await snapshot()).toEqual(eventsBefore);

    const state = async (accession: string) =>
      (
        await db.signalsPool.query<{ raw_xml: string; n: string }>(
          `SELECT fe.raw_xml, (SELECT count(*) FROM "signals".funding_related_persons p WHERE p.event_id = fe.id)::text AS n
             FROM "signals".funding_events fe WHERE accession_no = $1`,
          [accession],
        )
      ).rows[0]!;

    const expired = await state('0001000002-26-000002');
    expect(expired.n).toBe('0');
    for (const gone of ['Lovelace', 'Hopper', 'Secret Home', 'Hidden Hollow', 'relatedPerson', 'Signerson', 'Chief Signing Officer']) {
      expect(expired.raw_xml).not.toContain(gone);
    }
    for (const kept of ['100 Company Plaza', 'Expired Filing Corp', '<totalOfferingAmount>1000000</totalOfferingAmount>', '<signatureDate>2026-11-20</signatureDate>', '<authorizedRepresentative>false</authorizedRepresentative>']) {
      expect(expired.raw_xml).toContain(kept);
    }

    const recent = await state('0001000003-26-000003');
    expect(recent.n).toBe('2');
    expect(recent.raw_xml).toContain('Lovelace');
    expect(recent.raw_xml).toContain('Signerson');
    expect(recent.raw_xml).not.toMatch(/relatedPersonAddress/i);

    const legacy = await state('0001000004-26-000004');
    expect(legacy.n).toBe('2');
    expect(legacy.raw_xml).toContain('Lovelace');
    expect(legacy.raw_xml).not.toMatch(/relatedPersonAddress/i);
    expect(legacy.raw_xml).not.toContain('42 Secret Home St');
    expect(legacy.raw_xml).toContain('100 Company Plaza');

    // Second run changes nothing.
    const again = await runRelatedPersonRetention(db.signalsPool, { retentionDays: 90, now, batchSize: 2 });
    expect(again).toEqual({
      relatedPersonRowsDeleted: 0,
      rawXmlListsRemoved: 0,
      rawXmlSignersRemoved: 0,
      rawXmlAddressesScrubbed: 0,
    });

    // A shorter period reaches the 10-day-old rows too.
    const shorter = await runRelatedPersonRetention(db.signalsPool, { retentionDays: 5, now });
    expect(shorter.relatedPersonRowsDeleted).toBe(4);
    expect((await state('0001000003-26-000003')).n).toBe('0');
  });

  it('rejects a non-positive retention period', async () => {
    await expect(runRelatedPersonRetention(db.signalsPool, { retentionDays: 0 })).rejects.toThrow(/positive integer/);
  });

  it('runAllRetention exits 1 with a clear line when SIGNALS_DATABASE_URL is missing, and 0 when both jobs run', async () => {
    const shotsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'retention-p32-'));
    const base = {
      port: 3000,
      host: '127.0.0.1',
      logLevel: 'silent',
      databaseUrl: db.fetchUrl,
      botInfoUrl: 'https://example.invalid/bot',
      userAgent: 'NamekartFetch/1.0 (+https://example.invalid/bot)',
      shotsDir,
      metricsToken: null,
    };
    const errors: string[] = [];
    const logs: string[] = [];
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...args) => void errors.push(args.join(' ')));
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => void logs.push(args.join(' ')));
    try {
      expect(await runAllRetention(withDefaults({ ...base, signalsDatabaseUrl: null }))).toBe(1);
      expect(errors.join('\n')).toMatch(/Related-person retention NOT run: SIGNALS_DATABASE_URL is not set/);
      // The fetch-side job still ran.
      expect(logs.join('\n')).toMatch(/Retention completed/);

      errors.length = 0;
      logs.length = 0;
      expect(await runAllRetention(withDefaults({ ...base, signalsDatabaseUrl: db.signalsUrl }))).toBe(0);
      expect(errors).toEqual([]);
      const related = logs.find((l) => l.startsWith('Related-person retention completed'));
      expect(related).toBeDefined();
      // Counts only: no names, accessions, XML or URLs in the log line.
      expect(related).toMatch(/^Related-person retention completed: \{("\w+":\d+,?)+\}$/);
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      await fs.rm(shotsDir, { recursive: true, force: true });
    }
  });
});
