import {
  evaluatePageVerification,
  isParkedOrPlaceholderPage,
} from '../src/p32/domain-verify.js';
import {
  formatPrecisionSampleCsv,
  formatPrecisionScoreReport,
  PRECISION_CSV_HEADERS,
  PrecisionScoringError,
  scorePrecisionSampleCsv,
  selectPrecisionSample,
} from '../src/p32/precision.js';
import { createThrowawayTestDb } from '../tests/helpers/throwaway-db.js';

async function main(): Promise<void> {
  const db = await createThrowawayTestDb();
  try {
    console.log('1. Checking Phase 9 parked host boundary & placeholder split (offline):');
    for (const host of ['https://jordan.com/', 'https://phantom.com/', 'https://nasav.com/']) {
      const res = isParkedOrPlaceholderPage({
        finalUrl: host,
        title: 'Operating Company',
        text: 'Enterprise software automation platform serving engineering teams.',
      });
      console.log(`   ${host} -> parked=${res.parked}`);
    }
    console.log(
      `   https://www.dan.com/ -> parked=${
        isParkedOrPlaceholderPage({ finalUrl: 'https://www.dan.com/', title: 'dan.com', text: 'Landing page' }).parked
      }`,
    );

    const placeholderWithCompany = evaluatePageVerification({
      issuer: {
        company_name: 'Demo Optics Inc.',
        normalized_name: 'demo optics',
        hq_city: 'Austin',
        hq_state_or_country: 'TX',
      },
      source: 'sec_submissions',
      page: {
        ok: true,
        httpStatus: 200,
        upstreamStatus: 200,
        finalUrl: 'https://demooptics.com/',
        title: 'Demo Optics Inc.',
        text: 'Website coming soon — Demo Optics Inc. Austin TX.',
      },
    });
    console.log(
      `   Placeholder page with company name (sec_submissions) -> confidence=${placeholderWithCompany.confidence}, isPlaceholder=${placeholderWithCompany.isPlaceholder}`,
    );

    console.log('\n2. Seeding 60 synthetic issuers into throwaway DB and exporting deterministic 50-row sample:');
    for (let i = 1; i <= 60; i += 1) {
      const acc = `0000800001-26-${String(i).padStart(6, '0')}`;
      const cik = String(300000 + i).padStart(10, '0');
      const bucket = i % 5;
      const confidence = bucket === 0 ? 'none' : bucket <= 2 ? 'guess' : 'verified';
      const domain = confidence === 'none' ? null : `demo${i}.example`;
      const source =
        confidence === 'none'
          ? null
          : bucket === 1
            ? 'name_candidate_placeholder'
            : bucket === 2
              ? 'name_candidate'
              : bucket === 3
                ? 'name_candidate'
                : 'sec_submissions';
      const signals = bucket === 3 ? ['hq_state'] : bucket === 4 ? ['sec_submissions'] : [];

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
           $9, '<edgarSubmission/>'
         )`,
        [
          acc,
          cik,
          `Demo Corp ${i} Inc.`,
          `demo corp ${i}`,
          domain,
          confidence,
          source,
          signals,
          `https://www.sec.gov/Archives/edgar/data/${300000 + i}/${acc.replace(/-/g, '')}/primary_doc.xml`,
        ],
      );
    }

    const seed = 'phase9-demo-seed-2026';
    const sample = await selectPrecisionSample(db.signalsRoPool, { seed, limit: 50 });
    const sampleAgain = await selectPrecisionSample(db.signalsRoPool, { seed, limit: 50 });
    console.log(
      `   Seed=${sample.seed}, eligible=${sample.totalEligible}, sampled=${sample.rows.length}, deterministicMatch=${
        sample.rows.map((r) => r.accession_no).join(',') ===
        sampleAgain.rows.map((r) => r.accession_no).join(',')
      }`,
    );

    const exportedCsv = formatPrecisionSampleCsv(sample.rows);
    console.log(`   CSV header: ${exportedCsv.split('\n')[0]}`);

    try {
      scorePrecisionSampleCsv(exportedCsv);
      throw new Error('Expected unlabeled sample to be rejected');
    } catch (err) {
      if (err instanceof PrecisionScoringError) {
        console.log(`   Unlabeled sample rejected as expected (${err.issues.length} blank rows).`);
      } else {
        throw err;
      }
    }

    console.log('\n3. Scoring synthetic labeled CSV fixture:');
    const syntheticLabeledCsv = [
      PRECISION_CSV_HEADERS.join(','),
      '0000800001-26-000003,2026-10-08,0000300003,Demo Corp 3,Technology,Austin,TX,demo3.example,verified,name_candidate,hq_state,,correct,synthetic',
      '0000800001-26-000004,2026-10-08,0000300004,Demo Corp 4,Technology,Austin,TX,demo4.example,verified,sec_submissions,sec_submissions,,correct,synthetic',
      '0000800001-26-000001,2026-10-08,0000300001,Demo Corp 1,Technology,Austin,TX,demo1.example,guess,name_candidate_placeholder,,real1.ai,wrong,synthetic placeholder',
      '0000800001-26-000005,2026-10-08,0000300005,Demo Corp 5,Technology,Austin,TX,,none,,,,no_domain_exists,synthetic',
    ].join('\n');

    console.log(formatPrecisionScoreReport(scorePrecisionSampleCsv(syntheticLabeledCsv)));
  } finally {
    await db.drop();
  }
}

main().catch((err) => {
  console.error('Phase 9 demo failed:', err);
  process.exit(1);
});
