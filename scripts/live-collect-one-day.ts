import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../src/config.js';
import { collectDays, verifyIndexVsDbCounts } from '../src/p32/collector.js';
import { buildDailyIndexUrl, createPgSecRateGate, EdgarClient } from '../src/p32/edgar-client.js';
import { createPool, verifyLatestMigration } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

const HARD_MAX_REQUESTS = 350;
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

function recentUsBusinessDays(now: Date = new Date(), count = 5): string[] {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const y = Number(parts.find((p) => p.type === 'year')!.value);
  const m = Number(parts.find((p) => p.type === 'month')!.value);
  const d = Number(parts.find((p) => p.type === 'day')!.value);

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

  const startedMs = performance.now();
  try {
    // 1. Find the single most recent weekday with a published daily index
    let publishedDay: string | null = null;
    for (const candidateDay of recentUsBusinessDays()) {
      const idxRes = await client.fetchDailyIndex(candidateDay);
      if (!idxRes.skipped) {
        publishedDay = candidateDay;
        const estimatedNeeded = client.getRequestCount() + 1 + idxRes.entries.length;
        if (estimatedNeeded > HARD_MAX_REQUESTS) {
          throw new Error(
            `Aborting before collection: ${publishedDay} has ${idxRes.entries.length} Form D/D/A rows which would exceed ${HARD_MAX_REQUESTS} request cap`,
          );
        }
        break;
      }
    }

    if (!publishedDay) {
      throw new Error('No published daily index found across recent business days');
    }

    // 2. Collect that single day via the normal collector (shared rate gate + session lock)
    const warnings: string[] = [];
    const runResult = await collectDays({
      pool: signalsPool,
      client,
      days: [publishedDay],
      logWarning: (w) => warnings.push(w),
    });

    // 3. Read index once more ONLY if within budget? Better: query expected entries via fetchDailyIndex ONLY if budget allows
    let indexComparison: Awaited<ReturnType<typeof verifyIndexVsDbCounts>> | null = null;
    if (client.getRequestCount() < HARD_MAX_REQUESTS) {
      const verifyIdx = await client.fetchDailyIndex(publishedDay);
      if (!verifyIdx.skipped) {
        indexComparison = await verifyIndexVsDbCounts(signalsPool, verifyIdx.entries, [publishedDay]);
      }
    }

    const totalDurationMs = Math.round(performance.now() - startedMs);

    const collectorRunRes = await signalsPool.query(
      `SELECT id, day::text AS day, run_type, status, rows_by_type, fetched, parsed, failed, duration_ms, error_summary, ran_at
       FROM "signals".collector_runs
       WHERE day = $1::date
       ORDER BY id DESC
       LIMIT 1`,
      [publishedDay],
    );

    const permCountRes = await signalsPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM "signals".collector_filing_failures WHERE permanent_failure = true`,
    );

    const dbSummaryRes = await signalsPool.query<{
      total_non_orphan: string;
      d_count: string;
      da_count: string;
      domain_verify_pool: string;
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
         )::bigint::text AS domain_verify_pool
       FROM "signals".funding_events
       WHERE filed_date = $1::date`,
      [publishedDay, DOMAIN_VERIFY_TECH_GROUPS],
    );

    console.log(
      JSON.stringify(
        {
          publishedDay,
          indexUrl: buildDailyIndexUrl(publishedDay),
          requestCount: client.getRequestCount(),
          hardMaxRequests: HARD_MAX_REQUESTS,
          durationMs: totalDurationMs,
          runResult,
          indexComparison,
          dbSummary: dbSummaryRes.rows[0],
          permanentFailuresTotal: Number.parseInt(permCountRes.rows[0]?.cnt ?? '0', 10),
          latestCollectorRunRow: collectorRunRes.rows[0] ?? null,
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
  console.error('live-collect-one-day failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
