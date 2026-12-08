import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../src/config.js';
import { collectDays, collectorOptionsFromConfig } from '../src/p32/collector.js';
import {
  buildDailyIndexUrl,
  createPgSecRateGate,
  EdgarClient,
  edgarClientOptionsFromConfig,
} from '../src/p32/edgar-client.js';
import { createPool, poolLimitsFromConfig, verifyLatestMigration } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

function replaceDbHostForHostRunner(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.hostname === 'postgres' && !fs.existsSync('/.dockerenv')) {
    parsed.hostname = '127.0.0.1';
    parsed.port = '15432';
  }
  return parsed.toString();
}

function isValidCalendarDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return false;
  }
  const dt = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === day;
}

function parseCliArgs(
  argv: string[],
  defaultMaxRequests: number,
): { days: string[]; maxRequests: number } {
  const days: string[] = [];
  let maxRequests = defaultMaxRequests;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--day') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --day YYYY-MM-DD');
      }
      if (!isValidCalendarDay(value)) {
        throw new Error(`Invalid calendar date for --day: ${value} (expected YYYY-MM-DD)`);
      }
      if (!days.includes(value)) {
        days.push(value);
      }
      i += 1;
      continue;
    }

    if (arg.startsWith('--day=')) {
      const value = arg.slice('--day='.length);
      if (!isValidCalendarDay(value)) {
        throw new Error(`Invalid calendar date for --day: ${value} (expected YYYY-MM-DD)`);
      }
      if (!days.includes(value)) {
        days.push(value);
      }
      continue;
    }

    if (arg === '--max-requests') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --max-requests N');
      }
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || String(parsed) !== value || parsed <= 0) {
        throw new Error(`Invalid --max-requests value: ${value} (expected positive integer)`);
      }
      maxRequests = parsed;
      i += 1;
      continue;
    }

    if (arg.startsWith('--max-requests=')) {
      const value = arg.slice('--max-requests='.length);
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || String(parsed) !== value || parsed <= 0) {
        throw new Error(`Invalid --max-requests value: ${value} (expected positive integer)`);
      }
      maxRequests = parsed;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  if (days.length === 0) {
    throw new Error(
      'At least one --day YYYY-MM-DD is required (example: --day 2026-11-27 --max-requests 10)',
    );
  }

  days.sort((a, b) => a.localeCompare(b));
  return { days, maxRequests };
}

async function main(): Promise<void> {
  // The request budget defaults to P32_COLLECT_DEFAULT_MAX_REQUESTS; --max-requests overrides it per run.
  const config = loadConfig();
  const { days, maxRequests } = parseCliArgs(process.argv.slice(2), config.p32CollectDefaultMaxRequests);
  if (!config.secUserAgent || config.secUserAgent.toLowerCase().includes('example.com')) {
    throw new Error('SEC_USER_AGENT in .env must be set with a real contact email (not example.com)');
  }
  if (!config.signalsDatabaseUrl) {
    throw new Error('SIGNALS_DATABASE_URL is required');
  }

  const fetchDbUrl = replaceDbHostForHostRunner(config.databaseUrl);
  const signalsDbUrl = replaceDbHostForHostRunner(config.signalsDatabaseUrl);

  const fetchPool = createPool(fetchDbUrl, poolLimitsFromConfig(config));
  try {
    await verifyLatestMigration(fetchPool);
  } finally {
    await fetchPool.end();
  }

  const signalsPool = createPool(signalsDbUrl, poolLimitsFromConfig(config));
  const client = new EdgarClient({
    secUserAgent: config.secUserAgent,
    rateGate: createPgSecRateGate(signalsPool),
    ...edgarClientOptionsFromConfig(config),
    maxRetries: 0,
    maxTotalRequests: maxRequests,
    abortOnAny403: true,
    maxConsecutive429BeforeAbort: 2,
  });

  const totalStartedMs = performance.now();
  try {
    const warnings: string[] = [];
    const perDay: Array<Record<string, unknown>> = [];

    for (const day of days) {
      const reqBefore = client.getRequestCount();
      const dayStartedMs = performance.now();

      const runResult = await collectDays({
        pool: signalsPool,
        client,
        days: [day],
        logWarning: (w) => warnings.push(w),
        options: collectorOptionsFromConfig(config),
      });

      const dayDurationMs = Math.round(performance.now() - dayStartedMs);
      const dayRequests = client.getRequestCount() - reqBefore;

      const collectorRunRes = await signalsPool.query(
        `SELECT id, day::text AS day, run_type, status, rows_by_type, fetched, parsed, failed, duration_ms, error_summary, ran_at
         FROM "signals".collector_runs
         WHERE day = $1::date
         ORDER BY id DESC
         LIMIT 1`,
        [day],
      );

      // Funding events are rounds (one root D each). new_rounds counts root Ds first ingested on this index day;
      // revision_filings counts the D/As ingested that day; filings_non_orphan is the raw filing total (D + D/A).
      const dbDaySummaryRes = await signalsPool.query<{
        filings_non_orphan: string;
        new_rounds: string;
        revision_filings: string;
        domain_verify_pool_day: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE NOT orphan_amendment)::bigint::text AS filings_non_orphan,
           COUNT(*) FILTER (WHERE NOT orphan_amendment AND form_type = 'D')::bigint::text AS new_rounds,
           COUNT(*) FILTER (WHERE NOT orphan_amendment AND form_type = 'D/A')::bigint::text AS revision_filings,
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
        [day, [...config.p32TechIndustryGroups]],
      );

      perDay.push({
        day,
        indexUrl: buildDailyIndexUrl(day),
        requestCount: dayRequests,
        durationMs: dayDurationMs,
        exitedDueToLock: runResult.exitedDueToLock,
        aborted: runResult.aborted ?? false,
        abortReason: runResult.abortReason ?? null,
        failuresByType: runResult.failuresByType ?? {},
        permanentFailuresMarked: runResult.permanentFailuresMarked ?? 0,
        dayReport: runResult.days[0] ?? null,
        dbSummaryByIndexDay: dbDaySummaryRes.rows[0],
        latestCollectorRunRow: collectorRunRes.rows[0] ?? null,
      });

      if (runResult.exitedDueToLock || runResult.aborted) {
        break;
      }
    }

    const permCountRes = await signalsPool.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM "signals".collector_filing_failures WHERE permanent_failure = true`,
    );
    const domainCountRes = await signalsPool.query<{ populated_domains: string }>(
      `SELECT count(*) FILTER (WHERE domain IS NOT NULL)::text AS populated_domains FROM "signals".funding_events`,
    );

    console.log(
      JSON.stringify(
        {
          days,
          totalRequests: client.getRequestCount(),
          maxRequests,
          totalDurationMs: Math.round(performance.now() - totalStartedMs),
          perDay,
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
  console.error('collect-p32 failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
