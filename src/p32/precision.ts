import crypto from 'node:crypto';
import type { Pool } from 'pg';
import { CONFIG_DEFAULTS } from '../config.js';
import { TECH_INDUSTRY_GROUPS } from './domain-verify.js';
import { escapeCsvCell } from './routes.js';

/** Alias of the config default (P32_PRECISION_SAMPLE_SIZE; single source: src/config.ts). */
export const DEFAULT_PRECISION_SAMPLE_SIZE = CONFIG_DEFAULTS.p32PrecisionSampleSize;
/** Validation ceiling for a sample request (fixed; config enforces the same ceiling on the default). */
const PRECISION_SAMPLE_MAX = 1000;

export const PRECISION_CSV_HEADERS = [
  'accession_no',
  'filed_date',
  'cik',
  'company_name',
  'industry_group',
  'hq_city',
  'hq_state_or_country',
  'domain',
  'domain_confidence',
  'domain_source',
  'corroborating_signals',
  'correct_domain',
  'human_label',
  'notes',
] as const;

export const ALLOWED_HUMAN_LABELS = [
  'correct',
  'wrong',
  'no_domain_exists',
  'unknown',
] as const;

export type HumanLabel = (typeof ALLOWED_HUMAN_LABELS)[number];

export interface PrecisionSampleRow {
  accession_no: string;
  filed_date: string;
  cik: string;
  company_name: string;
  industry_group: string | null;
  hq_city: string | null;
  hq_state_or_country: string | null;
  domain: string | null;
  domain_confidence: 'none' | 'guess' | 'verified';
  domain_source: string | null;
  corroborating_signals: string[];
}

export interface PrecisionSampleResult {
  seed: string;
  totalEligible: number;
  rows: PrecisionSampleRow[];
}

export interface LabeledPrecisionRow {
  rowNumber: number;
  accession_no: string;
  filed_date: string;
  cik: string;
  company_name: string;
  industry_group: string;
  hq_city: string;
  hq_state_or_country: string;
  domain: string;
  domain_confidence: string;
  domain_source: string;
  corroborating_signals: string[];
  correct_domain: string;
  human_label: HumanLabel;
  notes: string;
}

export interface ConfidenceBucketScore {
  count: number;
  correct: number;
  wrong: number;
  labeledWrong: number;
  labeledNoDomainExists: number;
  unknown: number;
  evaluated: number;
  precision: number | null;
}

export interface PrecisionScoreReport {
  totalRows: number;
  predictedCount: number;
  hitRate: number;
  verifiedHitRate: number;
  missedCount: number;
  missedNoneWithDomainCount: number;
  labelCounts: Record<HumanLabel, number>;
  verified: ConfidenceBucketScore;
  guess: ConfidenceBucketScore;
  none: {
    count: number;
    correctOrNoDomain: number;
    missedWithDomain: number;
    unknown: number;
  };
  verifiedOnlyHqState: ConfidenceBucketScore;
  guessFromPlaceholder: ConfidenceBucketScore;
}

export interface InvalidLabelIssue {
  rowNumber: number;
  accessionNo: string;
  humanLabel: string;
  reason: 'blank' | 'invalid';
}

export class PrecisionScoringError extends Error {
  readonly issues: InvalidLabelIssue[];

  constructor(message: string, issues: InvalidLabelIssue[] = []) {
    super(message);
    this.name = 'PrecisionScoringError';
    this.issues = issues;
  }
}

function createMulberry32(seedText: string): () => number {
  const hash = crypto.createHash('sha256').update(seedText, 'utf8').digest();
  let state = hash.readUInt32BE(0) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministically shuffles items using SHA-256 + Mulberry32 so identical inputs and
 * seeds produce the exact same order across Postgres versions and hosts.
 */
export function seededShuffle<T>(items: readonly T[], seed: string): T[] {
  const out = [...items];
  const rand = createMulberry32(seed);
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

export function normalizeSeed(seed?: string): string {
  const trimmed = seed?.trim();
  if (trimmed && trimmed.length > 0) {
    return trimmed;
  }
  return `p32-${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * Draws a seeded random sample of up to `limit` (default from config, 50) in-scope technology-group
 * Form D issuers (including rows with domain_confidence = 'none').
 * Never selects raw_xml or related-person names.
 */
export async function selectPrecisionSample(
  pool: Pool,
  opts: { seed?: string; limit?: number; techGroups?: readonly string[] } = {},
): Promise<PrecisionSampleResult> {
  const seed = normalizeSeed(opts.seed);
  const limit = opts.limit ?? DEFAULT_PRECISION_SAMPLE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > PRECISION_SAMPLE_MAX) {
    throw new Error(`Sample limit must be an integer between 1 and ${PRECISION_SAMPLE_MAX}`);
  }

  const res = await pool.query<{
    accession_no: string;
    filed_date: string;
    cik: string;
    company_name: string;
    industry_group: string | null;
    hq_city: string | null;
    hq_state_or_country: string | null;
    domain: string | null;
    domain_confidence: 'none' | 'guess' | 'verified';
    domain_source: string | null;
    corroborating_signals: string[] | null;
  }>(
    `SELECT accession_no,
            filed_date::text AS filed_date,
            cik,
            company_name,
            industry_group,
            hq_city,
            hq_state_or_country,
            domain,
            domain_confidence,
            domain_source,
            domain_corroborating_signals AS corroborating_signals
     FROM "signals".funding_events_public_v
     WHERE form_type = 'D'
       AND NOT is_fund
       AND NOT looks_like_vehicle
       AND NOT orphan_amendment
       AND NOT deleted_in_sec_index
       AND industry_group = ANY($1::text[])
     ORDER BY accession_no ASC`,
    [[...(opts.techGroups ?? TECH_INDUSTRY_GROUPS)]],
  );

  const normalizedRows: PrecisionSampleRow[] = res.rows.map((r) => ({
    accession_no: r.accession_no,
    filed_date: r.filed_date,
    cik: r.cik,
    company_name: r.company_name,
    industry_group: r.industry_group,
    hq_city: r.hq_city,
    hq_state_or_country: r.hq_state_or_country,
    domain: r.domain,
    domain_confidence: r.domain_confidence,
    domain_source: r.domain_source,
    corroborating_signals: Array.isArray(r.corroborating_signals) ? r.corroborating_signals : [],
  }));

  const sampled = seededShuffle(normalizedRows, seed).slice(0, limit);
  return {
    seed,
    totalEligible: normalizedRows.length,
    rows: sampled,
  };
}

/**
 * Formats sampled rows into an RFC 4180 formula-safe CSV with blank human review columns.
 */
export function formatPrecisionSampleCsv(rows: readonly PrecisionSampleRow[]): string {
  const headerLine = PRECISION_CSV_HEADERS.join(',');
  const lines = rows.map((row) => {
    const cells = [
      row.accession_no,
      row.filed_date,
      row.cik,
      row.company_name,
      row.industry_group ?? '',
      row.hq_city ?? '',
      row.hq_state_or_country ?? '',
      row.domain ?? '',
      row.domain_confidence,
      row.domain_source ?? '',
      row.corroborating_signals.join('|'),
      '', // correct_domain (intentionally blank for human labeler)
      '', // human_label (intentionally blank for human labeler)
      '', // notes (intentionally blank for human labeler)
    ];
    return cells.map((cell) => escapeCsvCell(cell)).join(',');
  });

  return lines.length > 0 ? `${headerLine}\n${lines.join('\n')}\n` : `${headerLine}\n`;
}

/**
 * Parses RFC 4180 CSV text (supporting quotes, escaped quotes, embedded newlines, CRLF/LF, and BOM).
 */
export function parseCsvRecords(csvText: string): string[][] {
  const text = csvText.replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length !== 0) {
        throw new PrecisionScoringError('Malformed CSV: unexpected quote inside unquoted field');
      }
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') {
        i += 1;
      }
      row.push(field);
      records.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      records.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new PrecisionScoringError('Malformed CSV: unterminated quoted field');
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  return records.filter((r) => !r.every((cell) => cell.trim() === ''));
}

function parseSignalsCell(raw: string): string[] {
  return raw
    .split(/[|;,]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function computeConfidenceBucket(rows: readonly LabeledPrecisionRow[]): ConfidenceBucketScore {
  let correct = 0;
  let labeledWrong = 0;
  let labeledNoDomainExists = 0;
  let unknown = 0;

  for (const r of rows) {
    if (r.human_label === 'correct') correct += 1;
    else if (r.human_label === 'wrong') labeledWrong += 1;
    else if (r.human_label === 'no_domain_exists') labeledNoDomainExists += 1;
    else if (r.human_label === 'unknown') unknown += 1;
  }

  const wrong = labeledWrong + labeledNoDomainExists;
  const evaluated = correct + wrong;
  return {
    count: rows.length,
    correct,
    wrong,
    labeledWrong,
    labeledNoDomainExists,
    unknown,
    evaluated,
    precision: evaluated > 0 ? correct / evaluated : null,
  };
}

function isPlaceholderSource(domainSource: string): boolean {
  const s = domainSource.trim().toLowerCase();
  return (
    s === 'name_candidate_placeholder' ||
    s === 'sec_submissions_placeholder' ||
    s === 'placeholder' ||
    s.endsWith('_placeholder')
  );
}

/**
 * Validates and scores a human-labeled precision CSV sample.
 * Refuses to score if any row has a blank or unrecognized `human_label`, reporting exact rows.
 */
export function scorePrecisionSampleCsv(csvText: string): PrecisionScoreReport {
  const records = parseCsvRecords(csvText);
  if (records.length === 0) {
    throw new PrecisionScoringError('Precision CSV is empty');
  }

  const headerRow = records[0]!.map((h) => h.trim());
  const colIdx = new Map<string, number>();
  headerRow.forEach((col, idx) => {
    colIdx.set(col, idx);
  });

  const missingHeaders = PRECISION_CSV_HEADERS.filter((req) => !colIdx.has(req));
  if (missingHeaders.length > 0) {
    throw new PrecisionScoringError(
      `Precision CSV missing required columns: ${missingHeaders.join(', ')}`,
    );
  }

  const dataRecords = records.slice(1);
  if (dataRecords.length === 0) {
    throw new PrecisionScoringError('Precision CSV contains no data rows to score');
  }

  const allowedSet = new Set<string>(ALLOWED_HUMAN_LABELS);
  const issues: InvalidLabelIssue[] = [];
  const parsedRows: LabeledPrecisionRow[] = [];

  for (let i = 0; i < dataRecords.length; i += 1) {
    const rec = dataRecords[i]!;
    const rowNumber = i + 2; // 1-based CSV file line / row number (header is row 1)
    if (rec.length !== headerRow.length) {
      throw new PrecisionScoringError(
        `CSV row ${rowNumber} has ${rec.length} columns, expected ${headerRow.length}`,
      );
    }

    const get = (col: (typeof PRECISION_CSV_HEADERS)[number]): string =>
      (rec[colIdx.get(col)!] ?? '').trim();

    const rawAccessionNo = get('accession_no');
    if (!rawAccessionNo) {
      throw new PrecisionScoringError(`CSV row ${rowNumber} is missing accession_no`);
    }
    const accessionNo = rawAccessionNo;
    const rawLabel = get('human_label').toLowerCase();

    if (!rawLabel) {
      issues.push({ rowNumber, accessionNo, humanLabel: '', reason: 'blank' });
      continue;
    }
    if (!allowedSet.has(rawLabel)) {
      issues.push({ rowNumber, accessionNo, humanLabel: rawLabel, reason: 'invalid' });
      continue;
    }

    parsedRows.push({
      rowNumber,
      accession_no: get('accession_no'),
      filed_date: get('filed_date'),
      cik: get('cik'),
      company_name: get('company_name'),
      industry_group: get('industry_group'),
      hq_city: get('hq_city'),
      hq_state_or_country: get('hq_state_or_country'),
      domain: get('domain'),
      domain_confidence: get('domain_confidence').toLowerCase(),
      domain_source: get('domain_source'),
      corroborating_signals: parseSignalsCell(get('corroborating_signals')),
      correct_domain: get('correct_domain'),
      human_label: rawLabel as HumanLabel,
      notes: get('notes'),
    });
  }

  if (issues.length > 0) {
    const preview = issues
      .slice(0, 10)
      .map(
        (iss) =>
          `row ${iss.rowNumber} (${iss.accessionNo}): ${
            iss.reason === 'blank' ? 'blank human_label' : `invalid human_label "${iss.humanLabel}"`
          }`,
      )
      .join('; ');
    const suffix = issues.length > 10 ? ` (+${issues.length - 10} more)` : '';
    throw new PrecisionScoringError(
      `Refusing to score: ${issues.length} row(s) have missing or invalid human_label [${preview}${suffix}]. Allowed labels: ${ALLOWED_HUMAN_LABELS.join(', ')}.`,
      issues,
    );
  }

  const labelCounts: Record<HumanLabel, number> = {
    correct: 0,
    wrong: 0,
    no_domain_exists: 0,
    unknown: 0,
  };
  for (const r of parsedRows) {
    labelCounts[r.human_label] += 1;
  }

  const verifiedRows = parsedRows.filter((r) => r.domain_confidence === 'verified');
  const guessRows = parsedRows.filter((r) => r.domain_confidence === 'guess');
  const noneRows = parsedRows.filter((r) => r.domain_confidence === 'none');

  const verifiedOnlyHqStateRows = verifiedRows.filter(
    (r) => r.corroborating_signals.length === 1 && r.corroborating_signals[0] === 'hq_state',
  );
  const guessFromPlaceholderRows = guessRows.filter((r) => isPlaceholderSource(r.domain_source));

  const predictedCount = parsedRows.filter((r) => r.domain.length > 0).length;
  const hitRate = predictedCount / parsedRows.length;
  const verifiedHitRate = verifiedRows.length / parsedRows.length;

  let noneMissedWithDomain = 0;
  let noneCorrectOrNoDomain = 0;
  let noneUnknown = 0;
  for (const r of noneRows) {
    if (r.human_label === 'wrong') {
      noneMissedWithDomain += 1;
    } else if (r.human_label === 'unknown') {
      noneUnknown += 1;
    } else if (r.human_label === 'no_domain_exists' || r.human_label === 'correct') {
      if (r.correct_domain.length > 0) {
        noneMissedWithDomain += 1;
      } else {
        noneCorrectOrNoDomain += 1;
      }
    }
  }

  // Missed = rows labeled wrong OR none-confidence rows where a real domain exists
  const missedCount = parsedRows.filter(
    (r) =>
      r.human_label === 'wrong' ||
      (r.domain_confidence === 'none' &&
        r.correct_domain.length > 0 &&
        r.human_label !== 'no_domain_exists' &&
        r.human_label !== 'unknown'),
  ).length;

  return {
    totalRows: parsedRows.length,
    predictedCount,
    hitRate,
    verifiedHitRate,
    missedCount,
    missedNoneWithDomainCount: noneMissedWithDomain,
    labelCounts,
    verified: computeConfidenceBucket(verifiedRows),
    guess: computeConfidenceBucket(guessRows),
    none: {
      count: noneRows.length,
      correctOrNoDomain: noneCorrectOrNoDomain,
      missedWithDomain: noneMissedWithDomain,
      unknown: noneUnknown,
    },
    verifiedOnlyHqState: computeConfidenceBucket(verifiedOnlyHqStateRows),
    guessFromPlaceholder: computeConfidenceBucket(guessFromPlaceholderRows),
  };
}

function fmtPct(val: number | null): string {
  return val === null ? 'N/A' : `${(val * 100).toFixed(1)}%`;
}

export function formatPrecisionScoreReport(report: PrecisionScoreReport): string {
  return [
    `Precision Sample Score (${report.totalRows} rows):`,
    `  Hit rate (domain != null): ${report.predictedCount}/${report.totalRows} (${fmtPct(report.hitRate)})`,
    `  Verified share:            ${report.verified.count}/${report.totalRows} (${fmtPct(report.verifiedHitRate)})`,
    `  Missed count (wrong/none w/ domain): ${report.missedCount} (none-bucket missed: ${report.missedNoneWithDomainCount})`,
    `  verified:                  count=${report.verified.count}, correct=${report.verified.correct}, wrong=${report.verified.wrong}, unknown=${report.verified.unknown}, precision=${fmtPct(report.verified.precision)}`,
    `  guess:                     count=${report.guess.count}, correct=${report.guess.correct}, wrong=${report.guess.wrong}, unknown=${report.guess.unknown}, precision=${fmtPct(report.guess.precision)}`,
    `  verified (only hq_state):  count=${report.verifiedOnlyHqState.count}, correct=${report.verifiedOnlyHqState.correct}, wrong=${report.verifiedOnlyHqState.wrong}, unknown=${report.verifiedOnlyHqState.unknown}, precision=${fmtPct(report.verifiedOnlyHqState.precision)}`,
    `  guess (placeholder page):  count=${report.guessFromPlaceholder.count}, correct=${report.guessFromPlaceholder.correct}, wrong=${report.guessFromPlaceholder.wrong}, unknown=${report.guessFromPlaceholder.unknown}, precision=${fmtPct(report.guessFromPlaceholder.precision)}`,
    `  none:                      count=${report.none.count}, no_domain=${report.none.correctOrNoDomain}, missed_with_domain=${report.none.missedWithDomain}, unknown=${report.none.unknown}`,
  ].join('\n');
}
