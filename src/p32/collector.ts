import { performance } from 'node:perf_hooks';
import type { Pool, PoolClient } from 'pg';
import { CONFIG_DEFAULTS, type AppConfig } from '../config.js';
import { sanitizeErrorMessage } from '../shared/sanitize.js';
import { hasNonOrphanFiling, storeParsedFormD } from './dedupe.js';
import {
  EdgarClientError,
  parseDailyFormIndexStrict,
  type DailyIndexEntry,
  type EdgarClient,
} from './edgar-client.js';
import { buildVehicleRules, FormDParseError, parseFormDXml, type VehicleRules } from './parser.js';

export const COLLECTOR_ADVISORY_LOCK_ID = 70320002;
/** Aliases of the config defaults (single source: src/config.ts). */
export const WEEKLY_MAX_DELETE_RATIO = CONFIG_DEFAULTS.p32ReconcileMaxDeleteRatio;
export const PERMANENT_FAILURE_MAX_ATTEMPTS = CONFIG_DEFAULTS.p32PermanentFailureMaxAttempts;
export const CONSECUTIVE_403_ABORT_THRESHOLD = CONFIG_DEFAULTS.secAbortConsecutive403;

/** Per-run collector settings. Production callers build these from config with collectorOptionsFromConfig. */
export interface CollectorOptions {
  permanentFailureMaxAttempts?: number;
  consecutive403AbortThreshold?: number;
  maxDeleteRatio?: number;
  vehicleRules?: VehicleRules;
  formDMaxBytes?: number;
}

export function collectorOptionsFromConfig(config: AppConfig): CollectorOptions {
  return {
    permanentFailureMaxAttempts: config.p32PermanentFailureMaxAttempts,
    consecutive403AbortThreshold: config.secAbortConsecutive403,
    maxDeleteRatio: config.p32ReconcileMaxDeleteRatio,
    formDMaxBytes: config.formDMaxBytes,
    vehicleRules: buildVehicleRules({
      nameKeywords: config.p32VehicleNameKeywords,
      exemptions: config.p32VehicleExemptions,
      industryKeywords: config.p32VehicleIndustryKeywords,
    }),
  };
}

export interface DayIndexCount {
  day: string;
  skipped404: boolean;
  dCount: number;
  daCount: number;
  totalFormD: number;
}

export interface MultiIndexCountResult {
  daysChecked: number;
  skippedDays: number;
  daysWithData: number;
  totalD: number;
  totalDA: number;
  totalFormD: number;
  perDay: DayIndexCount[];
  entries: DailyIndexEntry[];
}

export interface CollectDayReport {
  day: string;
  skipped404: boolean;
  indexTotal: number;
  fetched: number;
  parsed: number;
  failed: number;
  skippedExisting: number;
  skippedPermanentFailure?: number;
  insertedNew: number;
  insertedAmendment: number;
  promotedOrphanRoot: number;
  durationMs: number;
  countCheck?: IndexDbComparison;
}

export interface CollectRunResult {
  exitedDueToLock: boolean;
  aborted?: boolean;
  abortReason?: string | null;
  message: string;
  days: CollectDayReport[];
  totalFailed: number;
  permanentFailuresMarked?: number;
  failuresByType?: Record<string, number>;
}

export interface IndexDbComparison {
  matched: boolean;
  indexCount: number;
  dbCount: number;
  permanentFailureCount: number;
  otherIndexDayCount: number;
  missingAccessions: string[];
  permanentFailureAccessions: string[];
  otherIndexDayAccessions: string[];
  extraDbAccessions: string[];
}

export interface WeeklyReconcileResult {
  exitedDueToLock: boolean;
  aborted: boolean;
  abortReason: string | null;
  inWindowCount: number;
  flaggedCount: number;
  restoredCount: number;
}

async function acquireCollectorSessionLock(
  pool: Pool,
): Promise<PoolClient | null> {
  const client = await pool.connect();
  try {
    const res = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS acquired',
      [COLLECTOR_ADVISORY_LOCK_ID],
    );
    if (!res.rows[0]?.acquired) {
      client.release();
      return null;
    }
    return client;
  } catch (err) {
    client.release();
    throw err;
  }
}

async function releaseCollectorSessionLock(client: PoolClient | null): Promise<void> {
  if (!client) return;
  try {
    await client.query('SELECT pg_advisory_unlock($1)', [COLLECTOR_ADVISORY_LOCK_ID]);
  } finally {
    client.release();
  }
}

export async function recordCollectorRun(
  pool: Pool,
  entry: {
    day: string;
    runType: 'daily' | 'weekly_reconcile' | 'backfill';
    status: 'ok' | 'skipped_404' | 'partial_failure' | 'aborted';
    rowsByType: Record<string, unknown>;
    fetched: number;
    parsed: number;
    failed: number;
    durationMs: number;
    errorSummary?: string | null;
  },
): Promise<void> {
  const safeSummary = entry.errorSummary ? sanitizeErrorMessage(entry.errorSummary) : null;
  await pool.query(
    `INSERT INTO "signals".collector_runs
      (day, run_type, status, rows_by_type, fetched, parsed, failed, duration_ms, error_summary)
     VALUES ($1::date, $2, $3, $4::jsonb, $5, $6, $7, $8, $9)`,
    [
      entry.day,
      entry.runType,
      entry.status,
      JSON.stringify(entry.rowsByType),
      entry.fetched,
      entry.parsed,
      entry.failed,
      entry.durationMs,
      safeSummary,
    ],
  );
}

/**
 * Counts D and D/A rows across N daily indexes (skipping 404 weekends/holidays).
 */
export async function countDailyIndexes(
  client: EdgarClient,
  days: string[],
): Promise<MultiIndexCountResult> {
  const perDay: DayIndexCount[] = [];
  const allEntries: DailyIndexEntry[] = [];
  let skippedDays = 0;
  let daysWithData = 0;
  let totalD = 0;
  let totalDA = 0;

  for (const day of days) {
    const res = await client.fetchDailyIndex(day);
    if (res.skipped) {
      skippedDays += 1;
      perDay.push({ day, skipped404: true, dCount: 0, daCount: 0, totalFormD: 0 });
      continue;
    }

    daysWithData += 1;
    let dCount = 0;
    let daCount = 0;
    for (const row of res.entries) {
      if (row.formType === 'D') dCount += 1;
      else daCount += 1;
      allEntries.push(row);
    }
    totalD += dCount;
    totalDA += daCount;
    perDay.push({
      day,
      skipped404: false,
      dCount,
      daCount,
      totalFormD: res.entries.length,
    });
  }

  return {
    daysChecked: days.length,
    skippedDays,
    daysWithData,
    totalD,
    totalDA,
    totalFormD: allEntries.length,
    perDay,
    entries: allEntries,
  };
}

async function getPermanentFailureSet(pool: Pool, accessions: string[]): Promise<Set<string>> {
  if (accessions.length === 0) return new Set();
  const res = await pool.query<{ accession_no: string }>(
    `SELECT accession_no
     FROM "signals".collector_filing_failures
     WHERE permanent_failure = true
       AND accession_no = ANY($1::text[])`,
    [accessions],
  );
  return new Set(res.rows.map((r) => r.accession_no));
}

async function recordFilingFailureAttempt(
  pool: Pool,
  params: {
    accessionNo: string;
    day: string;
    lastStatus: string;
    error: unknown;
    maxAttempts: number;
  },
): Promise<{ attemptCount: number; permanentFailure: boolean }> {
  const safeErr = sanitizeErrorMessage(params.error).slice(0, 500);
  const res = await pool.query<{ attempt_count: number; permanent_failure: boolean }>(
    `INSERT INTO "signals".collector_filing_failures
       (accession_no, day, attempt_count, permanent_failure, last_status, last_error, first_failed_at, last_failed_at)
     VALUES ($1, $2::date, 1, $3, $4, $5, now(), now())
     ON CONFLICT (accession_no) DO UPDATE SET
       day = EXCLUDED.day,
       attempt_count = "signals".collector_filing_failures.attempt_count + 1,
       permanent_failure = ("signals".collector_filing_failures.attempt_count + 1 >= $6),
       last_status = EXCLUDED.last_status,
       last_error = EXCLUDED.last_error,
       last_failed_at = now()
     RETURNING attempt_count, permanent_failure`,
    [
      params.accessionNo,
      params.day,
      1 >= params.maxAttempts,
      params.lastStatus,
      safeErr,
      params.maxAttempts,
    ],
  );
  return {
    attemptCount: res.rows[0]?.attempt_count ?? 1,
    permanentFailure: res.rows[0]?.permanent_failure ?? false,
  };
}

async function clearFilingFailureHistory(pool: Pool, accessionNo: string): Promise<void> {
  await pool.query(
    `DELETE FROM "signals".collector_filing_failures WHERE accession_no = $1`,
    [accessionNo],
  );
}

const ACCESSION_NO_RE = /^\d{10}-\d{2}-\d{6}$/;

/**
 * Clears tracked permanent-failure state for a single accession number or all accessions.
 */
export async function resetPermanentFailures(
  pool: Pool,
  opts: { accessionNo?: string; all?: boolean },
): Promise<{ clearedCount: number }> {
  const hasAccession = Boolean(opts.accessionNo?.trim());
  const hasAll = opts.all === true;
  if (hasAccession === hasAll) {
    throw new Error('Specify either --accession <accession_no> or --all');
  }
  if (hasAccession) {
    const acc = opts.accessionNo!.trim();
    if (!ACCESSION_NO_RE.test(acc)) {
      throw new Error(`Invalid accession_no format: ${acc}`);
    }
    const res = await pool.query(
      `DELETE FROM "signals".collector_filing_failures WHERE accession_no = $1`,
      [acc],
    );
    return { clearedCount: res.rowCount ?? 0 };
  }
  const res = await pool.query(`DELETE FROM "signals".collector_filing_failures`);
  return { clearedCount: res.rowCount ?? 0 };
}

/**
 * Classifies whether a filing failure is strictly filing-specific and eligible to count
 * toward the 3-attempt permanent-failure cap:
 * - XML parse errors, oversize rejection, or DTD/entity rejection (FormDParseError / xml_too_large)
 * - HTTP 404 for the filing document / index.json after fallback (filing_not_found)
 *
 * Transient / upstream errors (timeouts, connection errors, DNS errors, HTTP 5xx, 403, 429)
 * must NEVER count toward permanent failures.
 */
export function isPermanentCandidateFilingError(err: unknown): boolean {
  if (err instanceof FormDParseError) {
    return true;
  }
  if (err instanceof EdgarClientError) {
    return err.code === 'xml_too_large' || err.code === 'filing_not_found';
  }
  return false;
}

function classifyFailureType(err: unknown): string {
  if (err instanceof FormDParseError) {
    return `parse:${err.code}`;
  }
  if (err instanceof EdgarClientError) {
    if (err.httpStatus) {
      return `${err.code}:http_${err.httpStatus}`;
    }
    return err.code;
  }
  return 'unexpected_error';
}

/**
 * Verifies Postgres signals.funding_events row counts against expected daily index counts
 * matching strictly by index_day (never filed_date), reporting permanently failed accessions
 * and accessions already stored under an earlier index_day separately.
 */
export async function verifyIndexVsDbCounts(
  pool: Pool,
  indexEntries: DailyIndexEntry[],
  coveredDays: string[],
): Promise<IndexDbComparison> {
  const expectedSet = new Set(indexEntries.map((e) => e.accessionNo));
  const dbRes = await pool.query<{ accession_no: string }>(
    `SELECT accession_no
     FROM "signals".funding_events
     WHERE NOT orphan_amendment
       AND index_day = ANY($1::date[])`,
    [coveredDays],
  );

  const dbSet = new Set(dbRes.rows.map((r) => r.accession_no));
  const rawMissing = [...expectedSet].filter((acc) => !dbSet.has(acc));
  const permSet = await getPermanentFailureSet(pool, rawMissing);
  const permanentFailureAccessions = rawMissing.filter((acc) => permSet.has(acc));
  const nonPermMissing = rawMissing.filter((acc) => !permSet.has(acc));

  let priorIndexSet = new Set<string>();
  if (nonPermMissing.length > 0) {
    const priorRes = await pool.query<{ accession_no: string }>(
      `SELECT accession_no
       FROM "signals".funding_events
       WHERE NOT orphan_amendment
         AND index_day IS NOT NULL
         AND accession_no = ANY($1::text[])`,
      [nonPermMissing],
    );
    priorIndexSet = new Set(priorRes.rows.map((r) => r.accession_no));
  }

  const otherIndexDayAccessions = nonPermMissing.filter((acc) => priorIndexSet.has(acc));
  const missingAccessions = nonPermMissing.filter((acc) => !priorIndexSet.has(acc));
  const extraDbAccessions = [...dbSet].filter((acc) => !expectedSet.has(acc));

  return {
    matched:
      missingAccessions.length === 0 &&
      extraDbAccessions.length === 0 &&
      expectedSet.size ===
        dbSet.size + permanentFailureAccessions.length + otherIndexDayAccessions.length,
    indexCount: expectedSet.size,
    dbCount: dbSet.size,
    permanentFailureCount: permanentFailureAccessions.length,
    otherIndexDayCount: otherIndexDayAccessions.length,
    missingAccessions,
    permanentFailureAccessions,
    otherIndexDayAccessions,
    extraDbAccessions,
  };
}

async function processSingleFiling(deps: {
  pool: Pool;
  client: EdgarClient;
  day: string;
  entry: DailyIndexEntry;
  logWarning?: ((msg: string) => void) | undefined;
  options?: CollectorOptions | undefined;
}): Promise<{
  status: 'ok' | 'failed' | 'aborted';
  outcome?: 'inserted_new' | 'inserted_amendment' | 'promoted_orphan_root' | 'already_exists';
  markedPermanent?: boolean;
  failureType?: string;
  abortReason?: string;
}> {
  try {
    const xmlRes = await deps.client.fetchFormDXml(deps.entry);
    const parsedForm = parseFormDXml(xmlRes.rawXml, {
      ...(deps.options?.formDMaxBytes !== undefined ? { maxBytes: deps.options.formDMaxBytes } : {}),
      ...(deps.options?.vehicleRules ? { vehicleRules: deps.options.vehicleRules } : {}),
    });

    if (parsedForm.unknownElements.length > 0 && deps.logWarning) {
      deps.logWarning(
        `Form D ${deps.entry.accessionNo} contained unmapped tags: ${parsedForm.unknownElements.join(', ')}`,
      );
    }

    const dedupeRes = await storeParsedFormD(deps.pool, {
      accessionNo: deps.entry.accessionNo,
      filedDate: deps.entry.dateFiled || deps.day,
      indexDay: deps.day,
      rawXml: xmlRes.rawXml,
      sourceUrl: xmlRes.url,
      parsed: parsedForm,
    });

    await clearFilingFailureHistory(deps.pool, deps.entry.accessionNo);
    return { status: 'ok', outcome: dedupeRes.outcome };
  } catch (err) {
    const safeMsg = sanitizeErrorMessage(err);
    const failureType = classifyFailureType(err);
    const isRunAbortError =
      deps.client.getConsecutive403Count() >=
        (deps.options?.consecutive403AbortThreshold ?? CONSECUTIVE_403_ABORT_THRESHOLD) ||
      (err instanceof EdgarClientError &&
        (err.code === 'request_budget_exceeded' ||
          (err.code === 'sec_rate_limited' && /aborting run/i.test(err.message))));

    if (isRunAbortError) {
      return { status: 'aborted', failureType, abortReason: safeMsg };
    }

    let markedPermanent = false;
    if (isPermanentCandidateFilingError(err)) {
      const lastStatus =
        err instanceof EdgarClientError && err.httpStatus
          ? `http_${err.httpStatus}`
          : err instanceof Error
            ? err.name
            : 'error';
      const rec = await recordFilingFailureAttempt(deps.pool, {
        accessionNo: deps.entry.accessionNo,
        day: deps.day,
        lastStatus,
        error: safeMsg,
        maxAttempts: deps.options?.permanentFailureMaxAttempts ?? PERMANENT_FAILURE_MAX_ATTEMPTS,
      });
      markedPermanent = rec.permanentFailure;
    }

    if (deps.logWarning) {
      deps.logWarning(
        `Form D ${deps.entry.accessionNo} failed${markedPermanent ? ' (marked permanent_failure)' : ''}: ${safeMsg}`,
      );
    }
    return { status: 'failed', failureType, markedPermanent };
  }
}

/**
 * Runs P32 daily Form D / D/A collection across the target day list under a
 * session-level advisory lock (single concurrent collector only).
 */
export async function collectDays(deps: {
  pool: Pool;
  client: EdgarClient;
  days: string[];
  logWarning?: (msg: string) => void;
  options?: CollectorOptions;
}): Promise<CollectRunResult> {
  const lockClient = await acquireCollectorSessionLock(deps.pool);
  if (!lockClient) {
    return {
      exitedDueToLock: true,
      aborted: false,
      abortReason: null,
      message: 'Another P32 collector run holds the advisory lock; exiting cleanly with zero writes.',
      days: [],
      totalFailed: 0,
      permanentFailuresMarked: 0,
    };
  }

  deps.client.resetConsecutive403Count();
  const dayReports: CollectDayReport[] = [];
  let totalFailed = 0;
  let permanentFailuresMarked = 0;
  const failuresByType: Record<string, number> = {};

  try {
    for (const day of deps.days) {
      const start = performance.now();
      let idxResult;
      try {
        idxResult = await deps.client.fetchDailyIndex(day);
      } catch (err) {
        const reason = sanitizeErrorMessage(err);
        const durationMs = Math.round(performance.now() - start);
        const fType = classifyFailureType(err);
        failuresByType[fType] = (failuresByType[fType] ?? 0) + 1;
        const isAbort =
          deps.client.getConsecutive403Count() >=
            (deps.options?.consecutive403AbortThreshold ?? CONSECUTIVE_403_ABORT_THRESHOLD) ||
          (err instanceof EdgarClientError &&
            (err.code === 'request_budget_exceeded' ||
              err.httpStatus === 403 ||
              (err.code === 'sec_rate_limited' && /aborting run/i.test(err.message))));
        const status = isAbort ? 'aborted' : 'partial_failure';
        await recordCollectorRun(deps.pool, {
          day,
          runType: 'daily',
          status,
          rowsByType: { aborted: status === 'aborted', abort_reason: reason },
          fetched: 0,
          parsed: 0,
          failed: 1,
          durationMs,
          errorSummary: reason,
        });
        if (isAbort) {
          return {
            exitedDueToLock: false,
            aborted: true,
            abortReason: reason,
            message: reason,
            days: dayReports,
            totalFailed: totalFailed + 1,
            permanentFailuresMarked,
            failuresByType,
          };
        }
        totalFailed += 1;
        dayReports.push({
          day,
          skipped404: false,
          indexTotal: 0,
          fetched: 0,
          parsed: 0,
          failed: 1,
          skippedExisting: 0,
          skippedPermanentFailure: 0,
          insertedNew: 0,
          insertedAmendment: 0,
          promotedOrphanRoot: 0,
          durationMs,
        });
        continue;
      }

      if (idxResult.skipped) {
        const durationMs = Math.round(performance.now() - start);
        await recordCollectorRun(deps.pool, {
          day,
          runType: 'daily',
          status: 'skipped_404',
          rowsByType: { D: 0, 'D/A': 0 },
          fetched: 0,
          parsed: 0,
          failed: 0,
          durationMs,
        });
        dayReports.push({
          day,
          skipped404: true,
          indexTotal: 0,
          fetched: 0,
          parsed: 0,
          failed: 0,
          skippedExisting: 0,
          skippedPermanentFailure: 0,
          insertedNew: 0,
          insertedAmendment: 0,
          promotedOrphanRoot: 0,
          durationMs,
        });
        continue;
      }

      // Process D rows before D/A rows within the same day batch cleanly.
      const orderedEntries = [...idxResult.entries].sort((a, b) => {
        if (a.formType === b.formType) return a.accessionNo.localeCompare(b.accessionNo);
        return a.formType === 'D' ? -1 : 1;
      });

      const dCount = orderedEntries.filter((e) => e.formType === 'D').length;
      const daCount = orderedEntries.length - dCount;
      const permanentSet = await getPermanentFailureSet(
        deps.pool,
        orderedEntries.map((e) => e.accessionNo),
      );

      let fetched = 0;
      let parsed = 0;
      let failed = 0;
      let skippedExisting = 0;
      let skippedPermanentFailure = 0;
      let insertedNew = 0;
      let insertedAmendment = 0;
      let promotedOrphanRoot = 0;
      let aborted403Reason: string | null = null;

      for (const entry of orderedEntries) {
        if (await hasNonOrphanFiling(deps.pool, entry.accessionNo, day)) {
          skippedExisting += 1;
          continue;
        }
        if (permanentSet.has(entry.accessionNo)) {
          skippedPermanentFailure += 1;
          continue;
        }

        const res = await processSingleFiling({
          pool: deps.pool,
          client: deps.client,
          day,
          entry,
          logWarning: deps.logWarning,
          options: deps.options,
        });

        if (res.status === 'aborted') {
          failed += 1;
          totalFailed += 1;
          if (res.failureType) {
            failuresByType[res.failureType] = (failuresByType[res.failureType] ?? 0) + 1;
          }
          aborted403Reason = res.abortReason ?? 'SEC collector run aborted';
          break;
        }

        if (res.status === 'failed') {
          failed += 1;
          totalFailed += 1;
          if (res.failureType) {
            failuresByType[res.failureType] = (failuresByType[res.failureType] ?? 0) + 1;
          }
          if (res.markedPermanent) {
            permanentFailuresMarked += 1;
          }
          continue;
        }

        fetched += 1;
        parsed += 1;
        if (res.outcome === 'inserted_new') insertedNew += 1;
        else if (res.outcome === 'inserted_amendment') insertedAmendment += 1;
        else if (res.outcome === 'promoted_orphan_root') promotedOrphanRoot += 1;
      }

      const durationMs = Math.round(performance.now() - start);
      if (aborted403Reason) {
        await recordCollectorRun(deps.pool, {
          day,
          runType: 'daily',
          status: 'aborted',
          rowsByType: {
            D: dCount,
            'D/A': daCount,
            skipped_existing: skippedExisting,
            skipped_permanent_failure: skippedPermanentFailure,
            aborted: true,
            abort_reason: aborted403Reason,
          },
          fetched,
          parsed,
          failed,
          durationMs,
          errorSummary: aborted403Reason,
        });
        dayReports.push({
          day,
          skipped404: false,
          indexTotal: orderedEntries.length,
          fetched,
          parsed,
          failed,
          skippedExisting,
          skippedPermanentFailure,
          insertedNew,
          insertedAmendment,
          promotedOrphanRoot,
          durationMs,
        });
        return {
          exitedDueToLock: false,
          aborted: true,
          abortReason: aborted403Reason,
          message: aborted403Reason,
          days: dayReports,
          totalFailed,
          permanentFailuresMarked,
          failuresByType,
        };
      }

      const countCheck = await verifyIndexVsDbCounts(deps.pool, orderedEntries, [day]);
      const countMismatch = !countCheck.matched;
      const runStatus = failed > 0 || countMismatch ? 'partial_failure' : 'ok';
      const summaryParts: string[] = [];
      if (failed > 0) {
        summaryParts.push(`${failed} filing(s) failed fetch or parse`);
      }
      if (countMismatch) {
        summaryParts.push(
          `index-vs-DB count mismatch (index=${countCheck.indexCount}, db=${countCheck.dbCount}, otherIndexDay=${countCheck.otherIndexDayCount}, missing=${countCheck.missingAccessions.length}, extra=${countCheck.extraDbAccessions.length}, permFail=${countCheck.permanentFailureCount})`,
        );
      }

      await recordCollectorRun(deps.pool, {
        day,
        runType: 'daily',
        status: runStatus,
        rowsByType: {
          D: dCount,
          'D/A': daCount,
          skipped_existing: skippedExisting,
          skipped_permanent_failure: skippedPermanentFailure,
          other_index_day: countCheck.otherIndexDayCount,
          index_matched: countCheck.matched,
          count_mismatch: countMismatch,
        },
        fetched,
        parsed,
        failed,
        durationMs,
        errorSummary: summaryParts.length > 0 ? sanitizeErrorMessage(summaryParts.join('; ')) : null,
      });

      dayReports.push({
        day,
        skipped404: false,
        indexTotal: orderedEntries.length,
        fetched,
        parsed,
        failed,
        skippedExisting,
        skippedPermanentFailure,
        insertedNew,
        insertedAmendment,
        promotedOrphanRoot,
        durationMs,
        countCheck,
      });
    }

    return {
      exitedDueToLock: false,
      aborted: false,
      abortReason: null,
      message: 'Collector run completed.',
      days: dayReports,
      totalFailed,
      permanentFailuresMarked,
      failuresByType,
    };
  } finally {
    await releaseCollectorSessionLock(lockClient);
  }
}

/**
 * Reconciles stored filings against a rebuilt weekly EDGAR index.
 * Safety guards:
 * - Aborts and marks nothing if index fetch fails, is empty, or is truncated.
 * - Aborts and marks nothing if more than the configured ratio (default 5%) of in-window active rows would be flagged.
 * - Records every run and abort in signals.collector_runs.
 * - Only sets/clears deleted_in_sec_index (never deletes rows).
 */
export async function reconcileWeeklyIndex(deps: {
  pool: Pool;
  client: EdgarClient;
  weeklyIndexUrl: string;
  windowStart: string;
  windowEnd: string;
  maxDeleteRatio?: number;
  options?: CollectorOptions;
}): Promise<WeeklyReconcileResult> {
  const lockClient = await acquireCollectorSessionLock(deps.pool);
  if (!lockClient) {
    return {
      exitedDueToLock: true,
      aborted: true,
      abortReason: 'Another collector run holds the advisory lock',
      inWindowCount: 0,
      flaggedCount: 0,
      restoredCount: 0,
    };
  }

  deps.client.resetConsecutive403Count();
  const start = performance.now();
  const maxDeleteRatio =
    deps.maxDeleteRatio ?? deps.options?.maxDeleteRatio ?? WEEKLY_MAX_DELETE_RATIO;

  try {
    let entries: DailyIndexEntry[];
    try {
      const res = await deps.client.getText(deps.weeklyIndexUrl, { allowNotFound: false });
      const strictParsed = parseDailyFormIndexStrict(res.body);
      entries = strictParsed.entries;
    } catch (err) {
      const reason = sanitizeErrorMessage(err);
      await recordCollectorRun(deps.pool, {
        day: deps.windowEnd,
        runType: 'weekly_reconcile',
        status: 'aborted',
        rowsByType: {
          window_start: deps.windowStart,
          window_end: deps.windowEnd,
          aborted: true,
          abort_reason: reason,
        },
        fetched: 0,
        parsed: 0,
        failed: 1,
        durationMs: Math.round(performance.now() - start),
        errorSummary: reason,
      });
      return {
        exitedDueToLock: false,
        aborted: true,
        abortReason: reason,
        inWindowCount: 0,
        flaggedCount: 0,
        restoredCount: 0,
      };
    }

    const weeklySet = new Set(entries.map((e) => e.accessionNo));
    const dbRowsRes = await deps.pool.query<{
      accession_no: string;
      deleted_in_sec_index: boolean;
    }>(
      `SELECT accession_no, deleted_in_sec_index
       FROM "signals".funding_events
       WHERE NOT orphan_amendment
         AND filed_date BETWEEN $1::date AND $2::date`,
      [deps.windowStart, deps.windowEnd],
    );

    const dbRows = dbRowsRes.rows;
    const toFlag = dbRows
      .filter((r) => !r.deleted_in_sec_index && !weeklySet.has(r.accession_no))
      .map((r) => r.accession_no);
    const toRestore = dbRows
      .filter((r) => r.deleted_in_sec_index && weeklySet.has(r.accession_no))
      .map((r) => r.accession_no);

    const activeCount = dbRows.filter((r) => !r.deleted_in_sec_index).length;
    if (activeCount > 0 && toFlag.length / activeCount > maxDeleteRatio) {
      const reason = `Aborted weekly reconciliation: ${toFlag.length}/${activeCount} rows (${((toFlag.length / activeCount) * 100).toFixed(1)}%) exceed ${(maxDeleteRatio * 100).toFixed(0)}% threshold`;
      await recordCollectorRun(deps.pool, {
        day: deps.windowEnd,
        runType: 'weekly_reconcile',
        status: 'aborted',
        rowsByType: {
          window_start: deps.windowStart,
          window_end: deps.windowEnd,
          in_window: dbRows.length,
          candidate_flag_count: toFlag.length,
          aborted: true,
          abort_reason: reason,
        },
        fetched: 1,
        parsed: entries.length,
        failed: 0,
        durationMs: Math.round(performance.now() - start),
        errorSummary: reason,
      });
      return {
        exitedDueToLock: false,
        aborted: true,
        abortReason: reason,
        inWindowCount: dbRows.length,
        flaggedCount: 0,
        restoredCount: 0,
      };
    }

    const client = await deps.pool.connect();
    try {
      await client.query('BEGIN');
      if (toFlag.length > 0) {
        await client.query(
          `UPDATE "signals".funding_events
           SET deleted_in_sec_index = true, deleted_detected_at = now()
           WHERE accession_no = ANY($1::text[])`,
          [toFlag],
        );
      }
      if (toRestore.length > 0) {
        await client.query(
          `UPDATE "signals".funding_events
           SET deleted_in_sec_index = false, deleted_detected_at = NULL
           WHERE accession_no = ANY($1::text[])`,
          [toRestore],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    await recordCollectorRun(deps.pool, {
      day: deps.windowEnd,
      runType: 'weekly_reconcile',
      status: 'ok',
      rowsByType: {
        window_start: deps.windowStart,
        window_end: deps.windowEnd,
        in_window: dbRows.length,
        flagged_deleted: toFlag.length,
        restored: toRestore.length,
      },
      fetched: 1,
      parsed: entries.length,
      failed: 0,
      durationMs: Math.round(performance.now() - start),
    });

    return {
      exitedDueToLock: false,
      aborted: false,
      abortReason: null,
      inWindowCount: dbRows.length,
      flaggedCount: toFlag.length,
      restoredCount: toRestore.length,
    };
  } finally {
    await releaseCollectorSessionLock(lockClient);
  }
}

export interface BackfillDayReport {
  day: string;
  status: 'skipped_404' | 'already_complete' | 'backfilled' | 'partial_failure';
  indexCount: number;
  dbCountBefore: number;
  fetched: number;
  parsed: number;
  failed: number;
  durationMs: number;
}

export interface BackfillRunResult {
  exitedDueToLock: boolean;
  aborted?: boolean;
  abortReason?: string | null;
  message: string;
  days: BackfillDayReport[];
  totalFailed: number;
}

export function enumerateCalendarDays(
  since: string,
  until: string,
  maxDays: number = CONFIG_DEFAULTS.p32BackfillMaxDays,
): string[] {
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateRe.test(since) || !dateRe.test(until)) {
    throw new Error('since and until must be YYYY-MM-DD');
  }
  const start = new Date(`${since}T00:00:00Z`);
  const end = new Date(`${until}T00:00:00Z`);
  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    start.toISOString().slice(0, 10) !== since ||
    end.toISOString().slice(0, 10) !== until
  ) {
    throw new Error('Invalid calendar date in backfill window');
  }
  if (start > end) {
    throw new Error('since must not be after until');
  }
  const out: string[] = [];
  for (let cur = new Date(start); cur <= end; cur.setUTCDate(cur.getUTCDate() + 1)) {
    out.push(cur.toISOString().slice(0, 10));
    if (out.length > maxDays) {
      throw new Error(`Backfill window cannot exceed ${maxDays} calendar days per invocation`);
    }
  }
  return out;
}

/**
 * Resumable P32 backfill across a date window:
 * - Protected by single-collector pg_try_advisory_lock and EdgarClient Postgres 3 req/s gate.
 * - A day is considered complete ONLY when stored non-orphan rows match the day's full index count.
 * - Any partially ingested day is re-checked and only its missing accessions are fetched.
 */
export async function runBackfill(deps: {
  pool: Pool;
  client: EdgarClient;
  days: string[];
  logWarning?: (msg: string) => void;
  options?: CollectorOptions;
}): Promise<BackfillRunResult> {
  const lockClient = await acquireCollectorSessionLock(deps.pool);
  if (!lockClient) {
    return {
      exitedDueToLock: true,
      message: 'Another P32 collector/backfill run holds the advisory lock; exiting cleanly with zero writes.',
      days: [],
      totalFailed: 0,
    };
  }

  deps.client.resetConsecutive403Count();
  const reports: BackfillDayReport[] = [];
  let totalFailed = 0;

  try {
    for (const day of deps.days) {
      const start = performance.now();
      const idxRes = await deps.client.fetchDailyIndex(day);

      if (idxRes.skipped) {
        reports.push({
          day,
          status: 'skipped_404',
          indexCount: 0,
          dbCountBefore: 0,
          fetched: 0,
          parsed: 0,
          failed: 0,
          durationMs: Math.round(performance.now() - start),
        });
        continue;
      }

      const orderedEntries = [...idxRes.entries].sort((a, b) => {
        if (a.formType === b.formType) return a.accessionNo.localeCompare(b.accessionNo);
        return a.formType === 'D' ? -1 : 1;
      });

      const preCmp = await verifyIndexVsDbCounts(deps.pool, orderedEntries, [day]);
      for (const acc of preCmp.otherIndexDayAccessions) {
        await hasNonOrphanFiling(deps.pool, acc, day);
      }
      if (preCmp.matched) {
        reports.push({
          day,
          status: 'already_complete',
          indexCount: preCmp.indexCount,
          dbCountBefore: preCmp.dbCount,
          fetched: 0,
          parsed: 0,
          failed: 0,
          durationMs: Math.round(performance.now() - start),
        });
        continue;
      }

      const missingSet = new Set(preCmp.missingAccessions);
      const permanentSet = await getPermanentFailureSet(
        deps.pool,
        orderedEntries.map((e) => e.accessionNo),
      );
      let fetched = 0;
      let parsed = 0;
      let failed = 0;
      let dCount = 0;
      let daCount = 0;

      for (const entry of orderedEntries) {
        if (entry.formType === 'D') dCount += 1;
        else daCount += 1;
        if (!missingSet.has(entry.accessionNo) || permanentSet.has(entry.accessionNo)) {
          continue;
        }
        const res = await processSingleFiling({
          pool: deps.pool,
          client: deps.client,
          day,
          entry,
          logWarning: deps.logWarning,
          options: deps.options,
        });
        if (res.status === 'aborted') {
          failed += 1;
          totalFailed += 1;
          const durationMs = Math.round(performance.now() - start);
          const reason = res.abortReason ?? 'SEC backfill run aborted';
          await recordCollectorRun(deps.pool, {
            day,
            runType: 'backfill',
            status: 'aborted',
            rowsByType: { D: dCount, 'D/A': daCount, aborted: true, abort_reason: reason },
            fetched,
            parsed,
            failed,
            durationMs,
            errorSummary: reason,
          });
          reports.push({
            day,
            status: 'partial_failure',
            indexCount: preCmp.indexCount,
            dbCountBefore: preCmp.dbCount,
            fetched,
            parsed,
            failed,
            durationMs,
          });
          return {
            exitedDueToLock: false,
            aborted: true,
            abortReason: reason,
            message: reason,
            days: reports,
            totalFailed,
          };
        }
        if (res.status === 'failed') {
          failed += 1;
          totalFailed += 1;
          continue;
        }
        fetched += 1;
        parsed += 1;
      }

      const durationMs = Math.round(performance.now() - start);
      await recordCollectorRun(deps.pool, {
        day,
        runType: 'backfill',
        status: failed > 0 ? 'partial_failure' : 'ok',
        rowsByType: {
          D: dCount,
          'D/A': daCount,
          missing_before: preCmp.missingAccessions.length,
        },
        fetched,
        parsed,
        failed,
        durationMs,
        errorSummary: failed > 0 ? `${failed} filing(s) failed during backfill` : null,
      });

      reports.push({
        day,
        status: failed > 0 ? 'partial_failure' : 'backfilled',
        indexCount: preCmp.indexCount,
        dbCountBefore: preCmp.dbCount,
        fetched,
        parsed,
        failed,
        durationMs,
      });
    }

    return {
      exitedDueToLock: false,
      message: 'Backfill run completed.',
      days: reports,
      totalFailed,
    };
  } finally {
    await releaseCollectorSessionLock(lockClient);
  }
}
