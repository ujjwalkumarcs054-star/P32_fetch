import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../src/config.js';
import { collectDays, verifyIndexVsDbCounts } from '../src/p32/collector.js';
import {
  buildDailyIndexUrl,
  createPgSecRateGate,
  type DailyIndexEntry,
  EdgarClient,
} from '../src/p32/edgar-client.js';
import { createPool, verifyLatestMigration } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

const HARD_MAX_REQUESTS = 700;
const ANCHOR_DAY = '2026-12-01';
const TARGET_DAY_COUNT = 2;

const DOMAIN_VERIFY_TECH_GROUPS = [
  'Other Technology',
  'Technology',
  'Computers',
  'Telecommunications',
  'Semiconductors',
  'Electronics',
  'Biotechnology',
];

function replaceDbHostForHostRunner(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.hostname === 'postgres' && !fs.existsSync('/.dockerenv')) {
    parsed.hostname = '127.0.0.1';
    parsed.port = '15432';
  }
  return parsed.toString();
}

function businessDaysStrictlyBefore(anchorDay: string, count = 10): string[] {
  const parts = anchorDay.split('-').map((v) => Number.parseInt(v, 10));
  const y = parts[0] ?? 2026;
  const m = parts[1] ?? 12;
  const d = parts[2] ?? 1;
  const cursor = new Date(Date.UTC(y, m - 1, d));
  const out: string[] = [];
  while (out.length < count) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    const dow = cursor.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      out.push(cursor.toISOString().slice(0, 10));
    }
  }
  return out;
}

interface PublishedDayInfo {
  day: string;
  entries: DailyIndexEntry[];
  indexDCount: number;
  indexDACount: number;
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.secUserAgent || config.secUserAgent.toLowerCase().includes('example.com')) {
    throw new Error('SEC_USER_AGENT in .env must be set with a real contact email (not example.com)');
  }
  if (!config.signalsDatabaseUrl) {
    throw new Error('SIGNALS_DATABASE_URL is required');
  }

  const fetchDbUrl = replaceDbHostForHostRunner(config.databaseUrl);
  const signalsDbUrl = replaceDbHostForHostRunner(config.signalsDatabaseUrl);

  const fetchPool = createPool(fetchDbUrl);
  try {
    await verifyLatestMigration(fetchPool);
  } finally {
    await fetchPool.end();
  }

  const signalsPool = createPool(signalsDbUrl);
  const client = new EdgarClient({
    secUserAgent: config.secUserAgent,
    rateGate: createPgSecRateGate(signalsPool),
    ...(config.secMaxRps !== undefined ? { maxRps: config.secMaxRps } : {}),
    maxRetries: 0,
    maxTotalRequests: HARD_MAX_REQUESTS,
    abortOnAny403: true,
    maxConsecutive429BeforeAbort: 2,
  });

  const totalStartedMs = performance.now();
  try {
    // 1. Probe strictly before 2026-12-01 for the two most recent published business days
    const publishedReverse: PublishedDayInfo[] = [];
    for (const candidateDay of businessDaysStrictlyBefore(ANCHOR_DAY, 10)) {
      const idxRes = await client.fetchDailyIndex(candidateDay);
      if (!idxRes.skipped) {
        const indexDCount = idxRes.entries.filter((e) => e.formType === 'D').length;
        const indexDACount = idxRes.entries.filter((e) => e.formType === 'D/A').length;
        publishedReverse.push({
          day: candidateDay,
          entries: idxRes.entries,
          indexDCount,
          indexDACount,
        });
        if (publishedReverse.length >= TARGET_DAY_COUNT) {
          break;
        }
      }
    }

    if (publishedReverse.length < TARGET_DAY_COUNT) {
      throw new Error(
        `Only found ${publishedReverse.length} published daily index(es) before ${ANCHOR_DAY}`,
      );
    }

    const probeRequests = client.getRequestCount();
    const targetDays = [...publishedReverse].reverse(); // Process chronologically oldest -> newest

    const warnings: string[] = [];
    const perDayReports: Array<Record<string, unknown>> = [];

    // 2. Collect each day cleanly through the normal collector (shared rate gate + session lock)
    for (const dayInfo of targetDays) {
      const reqBefore = client.getRequestCount();
      const dayStartedMs = performance.now();

      const runResult = await collectDays({
        pool: signalsPool,
        client,
        days: [dayInfo.day],
        logWarning: (w) => warnings.push(w),
      });

      const dayDurationMs = Math.round(performance.now() - dayStartedMs);
      const dayRequests = client.getRequestCount() - reqBefore;

      // Verify index vs DB using index_day with the already-fetched daily index entries (0 extra SEC reqs)
      const indexComparison = await verifyIndexVsDbCounts(signalsPool, dayInfo.entries, [dayInfo.day]);

      const collectorRunRes = await signalsPool.query(
        `SELECT id, day::text AS day, run_type, status, rows_by_type, fetched, parsed, failed, duration_ms, error_summary, ran_at
         FROM "signals".collector_runs
         WHERE day = $1::date
         ORDER BY id DESC
         LIMIT 1`,
        [dayInfo.day],
      );

      const dbDaySummaryRes = await signalsPool.query<{
        total_non_orphan: string;
        d_count: string;
        da_count: string;
        domain_verify_pool_day: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE NOT orphan_amendment)::bigint::text AS total_non_orphan,
           COUNT(*) FILTER (WHERE NOT orphan_amendment AND form_type = 'D')::bigint::text AS d_count,
           COUNT(*) FILTER (WHERE NOT orphan_amendment AND form_type = 'D/A')::bigint::text AS da_count,
           COUNT(*) FILTER (
             WHERE form_type = 'D'
               AND NOT is_fund
               AND NOT looks_like_vehicle
               AND NOT orphan_amendment
               AND NOT deleted_in_sec_index
               AND industry_group = ANY($2::text[])
           )::bigint::text AS domain_verify_pool_day
         FROM "signals".funding_events
         WHERE index_day = $1::date`,
        [dayInfo.day, DOMAIN_VERIFY_TECH_GROUPS],
      );

      perDayReports.push({
        day: dayInfo.day,
        indexUrl: buildDailyIndexUrl(dayInfo.day),
        requestCount: dayRequests,
        durationMs: dayDurationMs,
        indexCounts: {
          D: dayInfo.indexDCount,
          'D/A': dayInfo.indexDACount,
          total: dayInfo.entries.length,
        },
        dayReport: runResult.days[0] ?? null,
        aborted: runResult.aborted ?? false,
        abortReason: runResult.abortReason ?? null,
        failuresByType: runResult.failuresByType ?? {},
        permanentFailuresMarked: runResult.permanentFailuresMarked ?? 0,
        indexComparison,
        dbSummaryByIndexDay: dbDaySummaryRes.rows[0],
        latestCollectorRunRow: collectorRunRes.rows[0] ?? null,
      });

      if (runResult.aborted) {
        break;
      }
    }

    const allThreeDays = [ANCHOR_DAY, ...targetDays.map((d) => d.day)];
    const poolThreeDaysRes = await signalsPool.query<{
      total_non_orphan_3d: string;
      total_d_3d: string;
      total_da_3d: string;
      domain_verify_pool_3d: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE NOT orphan_amendment)::bigint::text AS total_non_orphan_3d,
         COUNT(*) FILTER (WHERE NOT orphan_amendment AND form_type = 'D')::bigint::text AS total_d_3d,
         COUNT(*) FILTER (WHERE NOT orphan_amendment AND form_type = 'D/A')::bigint::text AS total_da_3d,
         COUNT(*) FILTER (
           WHERE form_type = 'D'
             AND NOT is_fund
             AND NOT looks_like_vehicle
             AND NOT orphan_amendment
             AND NOT deleted_in_sec_index
             AND industry_group = ANY($2::text[])
         )::bigint::text AS domain_verify_pool_3d
       FROM "signals".funding_events
       WHERE index_day = ANY($1::date[])`,
      [allThreeDays, DOMAIN_VERIFY_TECH_GROUPS],
    );

    const permCountRes = await signalsPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM "signals".collector_filing_failures WHERE permanent_failure = true`,
    );

    const domainCountRes = await signalsPool.query<{ populated_domains: string }>(
      `SELECT count(*) FILTER (WHERE domain IS NOT NULL)::text AS populated_domains FROM "signals".funding_events`,
    );

    const totalDurationMs = Math.round(performance.now() - totalStartedMs);

    console.log(
      JSON.stringify(
        {
          anchorDay: ANCHOR_DAY,
          collectedDays: targetDays.map((d) => d.day),
          probeRequests,
          totalRequests: client.getRequestCount(),
          hardMaxRequests: HARD_MAX_REQUESTS,
          totalDurationMs,
          perDay: perDayReports,
          threeDayTotals: {
            days: allThreeDays,
            ...poolThreeDaysRes.rows[0],
          },
          permanentFailuresTotal: Number.parseInt(permCountRes.rows[0]?.cnt ?? '0', 10),
          populatedDomainsTotal: Number.parseInt(domainCountRes.rows[0]?.populated_domains ?? '0', 10),
          warningCount: warnings.length,
        },
        null,
        2,
      ),
    );
  } finally {
    await client.close();
    await signalsPool.end();
  }
}

main().catch((err) => {
  console.error('live-collect-two-days failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
