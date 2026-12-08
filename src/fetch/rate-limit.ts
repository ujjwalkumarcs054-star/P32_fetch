import type { Pool } from 'pg';
import { CONFIG_DEFAULTS } from '../config.js';
import { FetchServiceError } from './extract.js';

export interface CallerCurrentUsage {
  requests_this_minute: number;
  renders_today_utc: number;
}

export interface UsageLimiter {
  consumeRequest(callerName: string, requestsPerMinute: number): Promise<void>;
  consumeRender(callerName: string, renderBudgetPerDay: number): Promise<void>;
  getCurrentUsage(callerName: string): Promise<CallerCurrentUsage>;
}

/**
 * Postgres-backed atomic per-caller rate limit and daily render budget enforcer.
 */
export function createPgUsageLimiter(pool: Pool): UsageLimiter {
  return {
    async consumeRequest(callerName: string, requestsPerMinute: number): Promise<void> {
      const res = await pool.query<{ request_count: number }>(
        `INSERT INTO "fetch".caller_rate_windows (caller_name, window_start, request_count)
         VALUES ($1, date_trunc('minute', now()), 1)
         ON CONFLICT (caller_name, window_start) DO UPDATE
           SET request_count = "fetch".caller_rate_windows.request_count + 1
         RETURNING request_count`,
        [callerName],
      );
      const count = res.rows[0]?.request_count ?? 1;
      if (count > requestsPerMinute) {
        const retryAfter = Math.max(1, 60 - new Date().getUTCSeconds());
        throw new FetchServiceError(
          'rate_limited',
          `Caller "${callerName}" exceeded ${requestsPerMinute} requests/minute`,
          429,
          retryAfter,
        );
      }
    },

    async consumeRender(callerName: string, renderBudgetPerDay: number): Promise<void> {
      const res = await pool.query<{ render_count: number }>(
        `INSERT INTO "fetch".caller_daily_renders (caller_name, day_utc, render_count)
         VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 1)
         ON CONFLICT (caller_name, day_utc) DO UPDATE
           SET render_count = "fetch".caller_daily_renders.render_count + 1
         RETURNING render_count`,
        [callerName],
      );
      const count = res.rows[0]?.render_count ?? 1;
      if (count > renderBudgetPerDay) {
        const now = new Date();
        const nextMidnight = Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate() + 1,
        );
        const retryAfter = Math.max(1, Math.ceil((nextMidnight - now.getTime()) / 1000));
        throw new FetchServiceError(
          'rate_limited',
          `Caller "${callerName}" exceeded daily render budget (${renderBudgetPerDay})`,
          429,
          retryAfter,
        );
      }
    },

    async getCurrentUsage(callerName: string): Promise<CallerCurrentUsage> {
      const [rpmRes, dayRes] = await Promise.all([
        pool.query<{ request_count: number }>(
          `SELECT request_count
           FROM "fetch".caller_rate_windows
           WHERE caller_name = $1 AND window_start = date_trunc('minute', now())`,
          [callerName],
        ),
        pool.query<{ render_count: number }>(
          `SELECT render_count
           FROM "fetch".caller_daily_renders
           WHERE caller_name = $1 AND day_utc = (now() AT TIME ZONE 'UTC')::date`,
          [callerName],
        ),
      ]);
      return {
        requests_this_minute: rpmRes.rows[0]?.request_count ?? 0,
        renders_today_utc: dayRes.rows[0]?.render_count ?? 0,
      };
    },
  };
}

/**
 * In-memory UsageLimiter for unit tests running with pool: null.
 * Production server always uses createPgUsageLimiter(pool).
 */
export function createMemoryUsageLimiter(now: () => number = () => Date.now()): UsageLimiter {
  const rpmCounts = new Map<string, number>();
  const dailyCounts = new Map<string, number>();

  const minuteKey = (callerName: string, nowMs: number) =>
    `${callerName}:${Math.floor(nowMs / 60_000)}`;
  const dayKeyFor = (callerName: string, nowMs: number) => {
    const d = new Date(nowMs);
    return `${callerName}:${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`;
  };

  return {
    async consumeRequest(callerName: string, requestsPerMinute: number): Promise<void> {
      const nowMs = now();
      const key = minuteKey(callerName, nowMs);
      const next = (rpmCounts.get(key) ?? 0) + 1;
      rpmCounts.set(key, next);
      if (next > requestsPerMinute) {
        const secInMin = Math.floor((nowMs % 60_000) / 1000);
        throw new FetchServiceError(
          'rate_limited',
          `Caller "${callerName}" exceeded ${requestsPerMinute} requests/minute`,
          429,
          Math.max(1, 60 - secInMin),
        );
      }
    },

    async consumeRender(callerName: string, renderBudgetPerDay: number): Promise<void> {
      const nowMs = now();
      const dayKey = dayKeyFor(callerName, nowMs);
      const next = (dailyCounts.get(dayKey) ?? 0) + 1;
      dailyCounts.set(dayKey, next);
      if (next > renderBudgetPerDay) {
        throw new FetchServiceError(
          'rate_limited',
          `Caller "${callerName}" exceeded daily render budget (${renderBudgetPerDay})`,
          429,
          60,
        );
      }
    },

    async getCurrentUsage(callerName: string): Promise<CallerCurrentUsage> {
      const nowMs = now();
      return {
        requests_this_minute: rpmCounts.get(minuteKey(callerName, nowMs)) ?? 0,
        renders_today_utc: dailyCounts.get(dayKeyFor(callerName, nowMs)) ?? 0,
      };
    },
  };
}

export interface DomainRateLimiterOptions {
  /** Defaults come from config: DOMAIN_MIN_INTERVAL_MS, DOMAIN_MAX_SLEEP_MS, RETRY_AFTER_CAP_MS. */
  minIntervalMs?: number;
  maxSleepMs?: number;
  retryAfterCapMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function parseRetryAfterMs(
  headerValue: string | undefined,
  nowMs: number,
  capMs: number = CONFIG_DEFAULTS.retryAfterCapMs,
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const sec = Number.parseInt(trimmed, 10);
    return sec > 0 ? Math.min(sec * 1000, capMs) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - nowMs;
    return diff > 0 ? Math.min(diff, capMs) : null;
  }
  return null;
}

/**
 * Global per-target-domain politeness limiter across all callers.
 * Enforces >= 2s (or Crawl-delay / Retry-After) between requests to the same domain.
 * Sleeps up to 2s if within remaining timeout budget; otherwise throws 429 rate_limited.
 */
export class DomainRateLimiter {
  private readonly minIntervalMs: number;
  private readonly maxSleepMs: number;
  private readonly retryAfterCapMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly nextAllowedAt = new Map<string, number>();

  constructor(options: DomainRateLimiterOptions = {}) {
    this.minIntervalMs = options.minIntervalMs ?? CONFIG_DEFAULTS.domainMinIntervalMs;
    this.maxSleepMs = options.maxSleepMs ?? CONFIG_DEFAULTS.domainMaxSleepMs;
    this.retryAfterCapMs = options.retryAfterCapMs ?? CONFIG_DEFAULTS.retryAfterCapMs;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private normalizeDomain(hostname: string): string {
    return hostname.trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  }

  recordRetryAfter(hostname: string, retryAfterHeader: string | undefined): void {
    const nowMs = this.now();
    const waitMs = parseRetryAfterMs(retryAfterHeader, nowMs, this.retryAfterCapMs);
    if (waitMs === null) return;
    const domain = this.normalizeDomain(hostname);
    const current = this.nextAllowedAt.get(domain) ?? 0;
    this.nextAllowedAt.set(domain, Math.max(current, nowMs + waitMs));
  }

  async acquire(
    hostname: string,
    crawlDelayMs: number | null,
    remainingTimeoutMs: number,
  ): Promise<{ waitedMs: number }> {
    const domain = this.normalizeDomain(hostname);
    const interval = Math.max(this.minIntervalMs, crawlDelayMs ?? 0);
    const nowMs = this.now();
    const prevNext = this.nextAllowedAt.get(domain) ?? 0;
    const waitMs = Math.max(0, prevNext - nowMs);

    if (waitMs > this.maxSleepMs || waitMs >= remainingTimeoutMs) {
      const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000));
      throw new FetchServiceError(
        'rate_limited',
        `Rate limit active for domain ${domain}; retry after ${retryAfterSec}s`,
        429,
        retryAfterSec,
      );
    }

    // Reserve the next window synchronously before sleeping so concurrent callers serialize cleanly.
    const scheduledAt = Math.max(nowMs, prevNext);
    this.nextAllowedAt.set(domain, scheduledAt + interval);

    if (waitMs > 0) {
      await this.sleep(waitMs);
    }
    return { waitedMs: waitMs };
  }
}
