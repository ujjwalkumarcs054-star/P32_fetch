import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { buildChildProcessEnv } from '../src/config.js';
import {
  formatPrecisionSampleCsv,
  formatPrecisionScoreReport,
  parseCsvRecords,
  PRECISION_CSV_HEADERS,
  PrecisionScoringError,
  scorePrecisionSampleCsv,
  selectPrecisionSample,
} from '../src/p32/precision.js';
import { createThrowawayTestDb } from './helpers/throwaway-db.js';

const execFileAsync = promisify(execFile);

describe('Phase 9: Precision Sample Exporter & Scorer', { timeout: 90_000 }, () => {
  it('selects deterministic seeded sample up to 50 in-scope issuers including confidence none and escapes CSV cells safely', async () => {
    const db = await createThrowawayTestDb();
    try {
      // Insert 55 eligible non-fund tech Form D rows across verified, guess, placeholder, and none
      // plus 3 out-of-scope rows (fund, orphan amendment, deleted_in_sec_index) and a secret related person.
      for (let i = 1; i <= 55; i += 1) {
        const padded = String(i).padStart(6, '0');
        const acc = `0000900001-26-${padded}`;
        const cik = String(200000 + i).padStart(10, '0');
        const isFormulaName = i === 1;
        const companyName = isFormulaName
          ? '=HYPERLINK("https://evil.example","FormulaTech Corp")'
          : `SynthTech_${i}, "Labs" Inc.`;

        let confidence: 'none' | 'guess' | 'verified' = 'none';
        let domain: string | null = null;
        let domainSource: string | null = null;
        let signals: string[] = [];

        if (i % 4 === 1) {
          confidence = 'verified';
          domain = `synthtech${i}.com`;
          domainSource = 'name_candidate';
          signals = i === 5 ? ['hq_state'] : ['hq_city', 'hq_state'];
        } else if (i % 4 === 2) {
          confidence = 'guess';
          domain = `synthtech${i}.ai`;
          domainSource = i === 6 ? 'name_candidate_placeholder' : 'name_candidate';
        } else if (i % 4 === 3) {
          confidence = 'verified';
          domain = `sub${i}.example`;
          domainSource = 'sec_submissions';
          signals = ['sec_submissions'];
        }

        await db.signalsPool.query(
          `INSERT INTO "signals".funding_events (
             accession_no, form_type, filed_date, cik, company_name, normalized_name,
             hq_city, hq_state_or_country, industry_group, is_fund, looks_like_vehicle,
             round_root_accession, orphan_amendment, deleted_in_sec_index,
             domain, domain_confidence, domain_source, domain_corroborating_signals,
             source_url, raw_xml
           ) VALUES (
             $1, 'D', '2026-10-08', $2, $3, $4,
             'Austin', 'TX', 'Technology', false, false,
             $1, false, false,
             $5, $6, $7, $8,
             $9, '<sensitiveRawXmlMarker>SECRET_XML</sensitiveRawXmlMarker>'
           )`,
          [
            acc,
            cik,
            companyName,
            `synthtech ${i}`,
            domain,
            confidence,
            domainSource,
            signals,
            `https://www.sec.gov/Archives/edgar/data/${200000 + i}/000090000126${padded}/primary_doc.xml`,
          ],
        );

        if (i === 1) {
          await db.signalsPool.query(
            `INSERT INTO "signals".funding_related_persons (event_id, name, roles)
             SELECT id, 'Private Founder PersonName', ARRAY['Executive Officer']
             FROM "signals".funding_events WHERE accession_no = $1`,
            [acc],
          );
        }
      }

      // Out-of-scope rows that MUST NEVER appear in the sample (fund, orphan, deleted, looks_like_vehicle)
      await db.signalsPool.query(
        `INSERT INTO "signals".funding_events (
           accession_no, form_type, filed_date, cik, company_name, normalized_name,
           industry_group, is_fund, looks_like_vehicle, orphan_amendment, deleted_in_sec_index,
           round_root_accession, source_url, raw_xml
         ) VALUES
           ('0000999001-26-000001', 'D', '2026-10-08', '0000999001', 'Alpha Venture Fund LP', 'alpha venture fund', 'Pooled Investment Fund', true, false, false, false, '0000999001-26-000001', 'https://www.sec.gov/1.xml', '<xml/>'),
           ('0000999002-26-000001', 'D/A', '2026-10-08', '0000999002', 'Orphan Tech Inc', 'orphan tech', 'Technology', false, false, true, false, '0000999002-26-000000', 'https://www.sec.gov/2.xml', '<xml/>'),
           ('0000999003-26-000001', 'D', '2026-10-08', '0000999003', 'Deleted Tech Inc', 'deleted tech', 'Technology', false, false, false, true, '0000999003-26-000001', 'https://www.sec.gov/3.xml', '<xml/>'),
           ('0000999004-26-000001', 'D', '2026-10-08', '0000999004', 'Vehicle REIT Tech Trust', 'vehicle reit tech trust', 'REITs', false, true, false, false, '0000999004-26-000001', 'https://www.sec.gov/4.xml', '<xml/>'),
           ('0000999005-26-000001', 'D', '2026-10-08', '0000999005', 'Beta Tech Vehicle Fund III LP', 'beta tech fund iii', 'Technology', false, true, false, false, '0000999005-26-000001', 'https://www.sec.gov/5.xml', '<xml/>')`,
      );

      // Query through signalsRoPool to verify read-only view privileges include 006 column
      const sample1 = await selectPrecisionSample(db.signalsRoPool, { seed: 'seed-alpha-42', limit: 50 });
      const sample2 = await selectPrecisionSample(db.signalsRoPool, { seed: 'seed-alpha-42', limit: 50 });
      const sampleDiff = await selectPrecisionSample(db.signalsRoPool, { seed: 'seed-beta-99', limit: 50 });

      expect(sample1.seed).toBe('seed-alpha-42');
      expect(sample1.totalEligible).toBe(55);
      expect(sample1.rows).toHaveLength(50);
      expect(sample1.rows.map((r) => r.accession_no)).toEqual(sample2.rows.map((r) => r.accession_no));
      expect(sample1.rows.map((r) => r.accession_no)).not.toEqual(
        sampleDiff.rows.map((r) => r.accession_no),
      );

      // Includes rows with domain_confidence = 'none' and excludes out-of-scope rows
      expect(sample1.rows.some((r) => r.domain_confidence === 'none')).toBe(true);
      expect(sample1.rows.some((r) => r.accession_no.startsWith('0000999'))).toBe(false);

      const csv = formatPrecisionSampleCsv(sample1.rows);
      expect(csv).not.toContain('Private Founder PersonName');
      expect(csv).not.toContain('SECRET_XML');
      // Formula-starting cell must be prefixed with leading apostrophe
      if (sample1.rows.some((r) => r.accession_no === '0000900001-26-000001')) {
        expect(csv).toContain(`"'=HYPERLINK`);
      }

      const records = parseCsvRecords(csv);
      expect(records[0]).toEqual([...PRECISION_CSV_HEADERS]);
      expect(records).toHaveLength(51);

      // Blank correct_domain / human_label / notes on every exported row
      for (const row of records.slice(1)) {
        expect(row[11]).toBe('');
        expect(row[12]).toBe('');
        expect(row[13]).toBe('');
      }

      // Unlabeled CSV MUST fail scoring and name exact rows/accessions
      expect(() => scorePrecisionSampleCsv(csv)).toThrowError(PrecisionScoringError);
      try {
        scorePrecisionSampleCsv(csv);
      } catch (err) {
        expect(err).toBeInstanceOf(PrecisionScoringError);
        const scoringErr = err as PrecisionScoringError;
        expect(scoringErr.issues).toHaveLength(50);
        expect(scoringErr.message).toContain('row 2');
        expect(scoringErr.message).toContain(sample1.rows[0]!.accession_no);
      }
    } finally {
      await db.drop();
    }
  });

  it('scores labeled synthetic precision CSV accurately including hq_state-only verified and placeholder guess buckets', async () => {
    const header = PRECISION_CSV_HEADERS.join(',');
    const rows = [
      // 1: verified, multiple signals -> correct
      '0000100001-26-000001,2026-10-08,0000100001,Acme Robotics,Technology,Austin,TX,acmerobotics.com,verified,name_candidate,hq_city|hq_state,,correct,solid match',
      // 2: verified, ONLY hq_state -> correct
      '0000100002-26-000001,2026-10-08,0000100002,Cobalt Optics,Semiconductors,San Jose,CA,cobaltoptics.com,verified,name_candidate,hq_state,,correct,matches HQ',
      // 3: verified, ONLY hq_state -> wrong (false positive from generic state mention)
      '0000100003-26-000001,2026-10-08,0000100003,Delta Compute,Computers,Austin,TX,deltacompute.com,verified,name_candidate,hq_state,deltacompute.ai,wrong,different firm',
      // 4: verified, sec_submissions -> correct
      '0000100004-26-000001,2026-10-08,0000100004,Nova Bio,Biotechnology,Boston,MA,novabio.io,verified,sec_submissions,sec_submissions,,correct,',
      // 5: guess, regular name candidate -> correct
      '0000100005-26-000001,2026-10-08,0000100005,Quiet Chip,Semiconductors,Irvine,CA,quietchip.ai,guess,name_candidate,,,correct,',
      // 6: guess, from placeholder page -> wrong
      '0000100006-26-000001,2026-10-08,0000100006,ComingSoon Labs,Technology,Seattle,WA,comingsoonlabs.com,guess,name_candidate_placeholder,,realcomingsoon.ai,wrong,squatter page',
      // 7: guess, from sec_submissions placeholder page -> correct
      '0000100007-26-000001,2026-10-08,0000100007,StealthFab,Electronics,Austin,TX,stealthfab.co,guess,sec_submissions_placeholder,,,correct,confirmed stealth page',
      // 8: guess, unknown
      '0000100008-26-000001,2026-10-08,0000100008,Foggy Inc,Technology,Miami,FL,foggy.co,guess,name_candidate,,,unknown,ambiguous landing',
      // 9: none, truly has no domain
      '0000100009-26-000001,2026-10-08,0000100009,StealthVehicle One,Other Technology,Denver,CO,,none,,,,no_domain_exists,',
      // 10: none, missed (domain actually exists)
      '0000100010-26-000001,2026-10-08,0000100010,Hidden Photon,Semiconductors,Boulder,CO,,none,,,hiddenphoton.tech,wrong,missed .tech TLD',
    ];
    const csv = `${header}\n${rows.join('\n')}\n`;

    const report = scorePrecisionSampleCsv(csv);
    expect(report.totalRows).toBe(10);
    expect(report.predictedCount).toBe(8);
    expect(report.hitRate).toBeCloseTo(0.8);
    expect(report.verifiedHitRate).toBeCloseTo(0.4);

    // verified: 4 total, 3 correct, 1 wrong => precision 0.75
    expect(report.verified.count).toBe(4);
    expect(report.verified.correct).toBe(3);
    expect(report.verified.wrong).toBe(1);
    expect(report.verified.precision).toBeCloseTo(0.75);

    // verifiedOnlyHqState: 2 total (#2 and #3), 1 correct, 1 wrong => precision 0.50
    expect(report.verifiedOnlyHqState.count).toBe(2);
    expect(report.verifiedOnlyHqState.correct).toBe(1);
    expect(report.verifiedOnlyHqState.wrong).toBe(1);
    expect(report.verifiedOnlyHqState.precision).toBeCloseTo(0.5);

    // guess: 4 total, 2 correct, 1 wrong, 1 unknown => 2/3
    expect(report.guess.count).toBe(4);
    expect(report.guess.correct).toBe(2);
    expect(report.guess.wrong).toBe(1);
    expect(report.guess.unknown).toBe(1);
    expect(report.guess.precision).toBeCloseTo(2 / 3);

    // guessFromPlaceholder: 2 total (#6 wrong, #7 correct) => 0.50
    expect(report.guessFromPlaceholder.count).toBe(2);
    expect(report.guessFromPlaceholder.correct).toBe(1);
    expect(report.guessFromPlaceholder.wrong).toBe(1);
    expect(report.guessFromPlaceholder.precision).toBeCloseTo(0.5);

    // missedCount: rows labeled wrong (#3, #6, #10) = 3, including 1 none row with real domain (#10)
    expect(report.missedCount).toBe(3);
    expect(report.missedNoneWithDomainCount).toBe(1);

    const formatted = formatPrecisionScoreReport(report);
    expect(formatted).toContain('verified (only hq_state):');
    expect(formatted).toContain('guess (placeholder page):');
  });

  it('refuses invalid human_label values and CLI exits non-zero cleanly', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p32-precision-test-'));
    try {
      const badCsv = [
        PRECISION_CSV_HEADERS.join(','),
        '0000100001-26-000001,2026-10-08,0000100001,Acme,Technology,Austin,TX,acme.com,verified,name_candidate,hq_city,,maybe_ok,',
      ].join('\n');
      const badPath = path.join(tmpDir, 'bad-label.csv');
      await fs.writeFile(badPath, badCsv, 'utf8');

      let failed = false;
      let stderr = '';
      try {
        await execFileAsync(
          process.execPath,
          ['--import', 'tsx', 'scripts/score-precision-sample.ts', '--file', badPath],
          { env: buildChildProcessEnv() },
        );
      } catch (err) {
        failed = true;
        stderr = (err as { stderr?: string }).stderr ?? '';
      }
      expect(failed).toBe(true);
      expect(stderr).toContain('row 2');
      expect(stderr).toContain('0000100001-26-000001');
      expect(stderr).toContain('maybe_ok');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('matches rows by accession_no and tolerates Excel UTF-8 BOM, CRLF, reformatted dates, unpadded CIKs, and stripped apostrophe prefixes via CLI', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p32-precision-excel-'));
    try {
      // Simulate Excel re-saving the exported CSV:
      // - UTF-8 BOM (\uFEFF) and \r\n line endings
      // - Reordered rows & columns keyed by header name + accession_no
      // - Reformatted filed_date (12/1/2026, 27-Nov-26)
      // - Stripped leading zeros from numeric CIK (840715, 2015593)
      // - Stripped leading apostrophe prefix on previously escaped formula-like company_name
      // - Trailing all-blank Excel comma row (,,,,,,,,,,,,,)
      const excelCsv =
        '\uFEFF' +
        [
          PRECISION_CSV_HEADERS.join(','),
          '0002015593-26-000004,12/1/2026,2015593,"BioDynamik, Inc.",Biotechnology,LAKE FOREST,CA,biodynamik.com,verified,name_candidate,hq_city|hq_state,,correct,reordered verified row',
          '0000840715-26-000001,11/27/2026,840715,"=HYPERLINK(""https://example.invalid"",""CLEARONE INC"")",Other Technology,WEST JORDAN,UT,clearone.com,verified,name_candidate,hq_state,,correct,stripped apostrophe + unpadded CIK',
          '0002128177-26-000002,27-Nov-26,2128177,"Platform Golf, Ltd.",Other Technology,NEEDHAM,MA,platformgolf.com,guess,name_candidate_placeholder,,,wrong,placeholder miss',
          '0002139191-26-000004,12/1/2026,2139191,Batou XYZ Inc,Other Technology,BARCELONA,U3,,none,,,,no_domain_exists,',
          ',,,,,,,,,,,,,',
        ].join('\r\n') +
        '\r\n';

      const excelPath = path.join(tmpDir, 'excel-resaved.csv');
      await fs.writeFile(excelPath, excelCsv, 'utf8');

      const cliRes = await execFileAsync(
        process.execPath,
        ['--import', 'tsx', 'scripts/score-precision-sample.ts', '--file', excelPath, '--json'],
        {
          env: buildChildProcessEnv(),
          timeout: 15_000,
        },
      );
      const parsed = JSON.parse(cliRes.stdout) as {
        totalRows: number;
        predictedCount: number;
        verified: { count: number; correct: number; precision: number | null };
        guess: { count: number; wrong: number; precision: number | null };
        none: { count: number; correctOrNoDomain: number };
        verifiedOnlyHqState: { count: number; correct: number; precision: number | null };
        guessFromPlaceholder: { count: number; wrong: number; precision: number | null };
      };

      expect(parsed.totalRows).toBe(4);
      expect(parsed.predictedCount).toBe(3);
      expect(parsed.verified).toMatchObject({ count: 2, correct: 2, precision: 1 });
      expect(parsed.guess).toMatchObject({ count: 1, wrong: 1, precision: 0 });
      expect(parsed.none).toMatchObject({ count: 1, correctOrNoDomain: 1 });
      expect(parsed.verifiedOnlyHqState).toMatchObject({ count: 1, correct: 1, precision: 1 });
      expect(parsed.guessFromPlaceholder).toMatchObject({ count: 1, wrong: 1, precision: 0 });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
