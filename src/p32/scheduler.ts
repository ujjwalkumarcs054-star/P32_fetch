import type { Pool } from 'pg';
import { CONFIG_DEFAULTS, type ConfigLimits } from '../config.js';
import { sanitizeErrorMessage } from '../shared/sanitize.js';
import { sendSlackAlert, type SlackAlertTestHooks } from './alerts.js';
import {
  collectDays,
  enumerateCalendarDays,
  reconcileWeeklyIndex,
  recordCollectorRun,
  type CollectorOptions,
  type CollectRunResult,
  type WeeklyReconcileResult,
} from './collector.js';
import type { EdgarClient } from './edgar-client.js';

const HOUR_MS = 60 * 60 * 1000;

/** Scheduler thresholds. Production builds these from config with schedulerLimitsFromConfig. */
export interface SchedulerLimits {
  minAttemptSpacingMs: number;
  catchupMaxAgeMs: number;
  staleAlertHours: number;
  alertFailureRatio: number;
  tickMs: number;
  weeklyDayUtc: number;
  dailyWindowDays: number;
  weeklyWindowDays: number;
}

type SchedulerConfigFields = Pick<
  ConfigLimits,
  | 'p32SchedulerMinAttemptSpacingHours'
  | 'p32SchedulerCatchupMaxAgeHours'
  | 'p32StaleAlertHours'
  | 'p32AlertFailureRatio'
  | 'p32SchedulerTickMs'
  | 'p32SchedulerWeeklyDayUtc'
  | 'p32SchedulerDailyWindowDays'
  | 'p32SchedulerWeeklyWindowDays'
>;

/** The 6-hour spacing floor is enforced by loadConfig at startup (P32_SCHEDULER_MIN_ATTEMPT_SPACING_HOURS). */
export function schedulerLimitsFromConfig(c: SchedulerConfigFields): SchedulerLimits {
  return {
    minAttemptSpacingMs: c.p32SchedulerMinAttemptSpacingHours * HOUR_MS,
    catchupMaxAgeMs: c.p32SchedulerCatchupMaxAgeHours * HOUR_MS,
    staleAlertHours: c.p32StaleAlertHours,
    alertFailureRatio: c.p32AlertFailureRatio,
    tickMs: c.p32SchedulerTickMs,
    weeklyDayUtc: c.p32SchedulerWeeklyDayUtc,
    dailyWindowDays: c.p32SchedulerDailyWindowDays,
    weeklyWindowDays: c.p32SchedulerWeeklyWindowDays,
  };
}

export const DEFAULT_SCHEDULER_LIMITS: SchedulerLimits = schedulerLimitsFromConfig(CONFIG_DEFAULTS);

function resolveLimits(limits: SchedulerLimits | undefined): SchedulerLimits {
  return limits ?? DEFAULT_SCHEDULER_LIMITS;
}

/** Aliases of the config defaults (single source: src/config.ts). */
export const MIN_DAILY_ATTEMPT_SPACING_MS = DEFAULT_SCHEDULER_LIMITS.minAttemptSpacingMs;
export const DAILY_CATCHUP_MAX_AGE_MS = DEFAULT_SCHEDULER_LIMITS.catchupMaxAgeMs;
export const STALE_SUCCESS_ALERT_THRESHOLD_MS = DEFAULT_SCHEDULER_LIMITS.staleAlertHours * HOUR_MS;
export const DAILY_ALERT_FAILURE_RATIO = DEFAULT_SCHEDULER_LIMITS.alertFailureRatio;
export const SCHEDULER_TICK_MS = DEFAULT_SCHEDULER_LIMITS.tickMs;

export interface DailyScheduleDecision {
  run: boolean;
  reason: 'attempt_spacing_6h' | 'catchup_24h' | 'scheduled_daily' | 'not_due';
}

export interface WeeklyScheduleDecision {
  run: boolean;
  reason: 'scheduled_weekly' | 'not_due';
}

export interface CollectorRunHistoryTimes {
  lastDailyAttemptAt: Date | null;
  lastDailySuccessAt: Date | null;
  lastWeeklyAttemptAt: Date | null;
  earliestDailyAttemptAt: Date | null;
}

export interface SchedulerCycleOptions {
  pool: Pool;
  client: EdgarClient;
  dailyHourUtc: number;
  weeklyHourUtc: number;
  environment: string;
  slackWebhookUrl: string | null;
  /** Scheduler thresholds from config (defaults to the config defaults when omitted, e.g. in tests). */
  limits?: SchedulerLimits;
  /** Collector settings from config (permanent-failure attempts, 403 abort, reconcile ratio, vehicle rules). */
  collectorOptions?: CollectorOptions;
  /** Slack webhook timeout from config. */
  slackTimeoutMs?: number;
  /** Code-injected clock strictly for deterministic offline unit/integration tests. */
  nowFn?: () => Date;
  /** Code-injected Slack dispatcher strictly for offline tests/demos. */
  alertTestHooks?: SlackAlertTestHooks;
  /** Optional code hook to customize rebuilt quarterly index URL in offline tests. */
  weeklyIndexUrlBuilder?: (windowEndDay: string) => string;
  logInfo?: (msg: string) => void;
  logWarning?: (msg: string) => void;
}

export interface SchedulerCycleSummary {
  nowIso: string;
  dailyDecision: DailyScheduleDecision;
  weeklyDecision: WeeklyScheduleDecision;
  dailyResult: CollectRunResult | null;
  weeklyResult: WeeklyReconcileResult | null;
  alertsSent: string[];
}

function utcDayString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addUtcDays(day: string, deltaDays: number): string {
  const base = new Date(`${day}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return base.toISOString().slice(0, 10);
}

export function buildQuarterlyFormIndexUrl(day: string): string {
  const year = day.slice(0, 4);
  const month = Number.parseInt(day.slice(5, 7), 10);
  const qtr = Math.floor((month - 1) / 3) + 1;
  return `https://www.sec.gov/Archives/edgar/full-index/${year}/QTR${qtr}/form.idx`;
}

/**
 * Decides whether a scheduled or catch-up daily SEC collection should start,
 * enforcing the configured minimum spacing (config floor: 6 hours) between daily attempts of any status.
 */
export function shouldRunDailyCycle(params: {
  now: Date;
  lastDailyAttemptAt: Date | null;
  lastDailySuccessAt: Date | null;
  dailyHourUtc: number;
  limits?: SchedulerLimits;
}): DailyScheduleDecision {
  const limits = resolveLimits(params.limits);
  const nowMs = params.now.getTime();
  if (
    params.lastDailyAttemptAt !== null &&
    nowMs - params.lastDailyAttemptAt.getTime() < limits.minAttemptSpacingMs
  ) {
    return { run: false, reason: 'attempt_spacing_6h' };
  }

  if (
    params.lastDailySuccessAt === null ||
    nowMs - params.lastDailySuccessAt.getTime() > limits.catchupMaxAgeMs
  ) {
    return { run: true, reason: 'catchup_24h' };
  }

  const todayWindowMs = Date.UTC(
    params.now.getUTCFullYear(),
    params.now.getUTCMonth(),
    params.now.getUTCDate(),
    params.dailyHourUtc,
    0,
    0,
    0,
  );
  if (
    nowMs >= todayWindowMs &&
    (params.lastDailyAttemptAt === null || params.lastDailyAttemptAt.getTime() < todayWindowMs)
  ) {
    return { run: true, reason: 'scheduled_daily' };
  }

  return { run: false, reason: 'not_due' };
}

/**
 * Decides whether the weekly reconciliation (Sunday UTC by default) should execute in the current UTC window.
 */
export function shouldRunWeeklyCycle(params: {
  now: Date;
  lastWeeklyAttemptAt: Date | null;
  weeklyHourUtc: number;
  limits?: SchedulerLimits;
}): WeeklyScheduleDecision {
  if (params.now.getUTCDay() !== resolveLimits(params.limits).weeklyDayUtc) {
    return { run: false, reason: 'not_due' };
  }
  const todayWindowMs = Date.UTC(
    params.now.getUTCFullYear(),
    params.now.getUTCMonth(),
    params.now.getUTCDate(),
    params.weeklyHourUtc,
    0,
    0,
    0,
  );
  if (
    params.now.getTime() >= todayWindowMs &&
    (params.lastWeeklyAttemptAt === null || params.lastWeeklyAttemptAt.getTime() < todayWindowMs)
  ) {
    return { run: true, reason: 'scheduled_weekly' };
  }
  return { run: false, reason: 'not_due' };
}

/**
 * Determines whether a daily collector run crossed the alerting threshold:
 * unhandled exception, abort (e.g. 3 consecutive 403 responses), or more than the configured ratio (default 5%) of filings failed.
 */
export function evaluateDailyAlertTrigger(params: {
  threw: boolean;
  result: CollectRunResult | null;
  limits?: SchedulerLimits;
}): { shouldAlert: boolean; alertType: 'run_failed' | 'run_aborted'; status: string } | null {
  if (params.threw || !params.result) {
    return { shouldAlert: true, alertType: 'run_failed', status: 'failed' };
  }
  if (params.result.exitedDueToLock) {
    return null;
  }
  if (params.result.aborted) {
    return { shouldAlert: true, alertType: 'run_aborted', status: 'aborted' };
  }

  let totalIndexEntries = 0;
  let maxDayRatio = 0;
  for (const d of params.result.days) {
    if (d.skipped404 || d.indexTotal <= 0) continue;
    totalIndexEntries += d.indexTotal;
    const ratio = d.failed / d.indexTotal;
    if (ratio > maxDayRatio) maxDayRatio = ratio;
  }

  const aggregateRatio = totalIndexEntries > 0 ? params.result.totalFailed / totalIndexEntries : 0;
  const alertRatio = (params.limits ?? DEFAULT_SCHEDULER_LIMITS).alertFailureRatio;
  if (maxDayRatio > alertRatio || aggregateRatio > alertRatio) {
    return { shouldAlert: true, alertType: 'run_failed', status: 'partial_failure' };
  }
  return null;
}

export async function getLastCollectorHistoryTimes(pool: Pool): Promise<CollectorRunHistoryTimes> {
  const res = await pool.query<{
    last_daily_attempt: Date | null;
    last_daily_success: Date | null;
    last_weekly_attempt: Date | null;
    earliest_daily_attempt: Date | null;
  }>(
    `SELECT
       MAX(ran_at) FILTER (WHERE run_type = 'daily') AS last_daily_attempt,
       MAX(ran_at) FILTER (WHERE run_type = 'daily' AND status IN ('ok', 'skipped_404')) AS last_daily_success,
       MAX(ran_at) FILTER (WHERE run_type = 'weekly_reconcile') AS last_weekly_attempt,
       MIN(ran_at) FILTER (WHERE run_type = 'daily') AS earliest_daily_attempt
     FROM "signals".collector_runs`,
  );
  const row = res.rows[0];
  return {
    lastDailyAttemptAt: row?.last_daily_attempt ?? null,
    lastDailySuccessAt: row?.last_daily_success ?? null,
    lastWeeklyAttemptAt: row?.last_weekly_attempt ?? null,
    earliestDailyAttemptAt: row?.earliest_daily_attempt ?? null,
  };
}

/**
 * In-memory deduplicator for stale-collector alerts (default threshold 26h).
 * Note: intentionally kept in-memory per Phase 10 decision; a container restart
 * clears this state and can emit one extra stale alert if still overdue.
 */
export class SchedulerStaleTracker {
  private lastAlertedSuccessKey: number | null = null;
  private readonly baselineStartMs: number;
  private readonly staleAfterMs: number;

  constructor(nowMs: number = Date.now(), limits?: SchedulerLimits) {
    this.baselineStartMs = nowMs;
    this.staleAfterMs = (limits ?? DEFAULT_SCHEDULER_LIMITS).staleAlertHours * HOUR_MS;
  }

  shouldEmitStaleAlert(params: {
    nowMs: number;
    lastDailySuccessAt: Date | null;
    earliestDailyAttemptAt: Date | null;
  }): boolean {
    const referenceMs =
      params.lastDailySuccessAt?.getTime() ??
      params.earliestDailyAttemptAt?.getTime() ??
      this.baselineStartMs;

    if (params.nowMs - referenceMs <= this.staleAfterMs) {
      return false;
    }

    const successKey = params.lastDailySuccessAt?.getTime() ?? -1;
    if (this.lastAlertedSuccessKey === successKey) {
      return false;
    }
    this.lastAlertedSuccessKey = successKey;
    return true;
  }
}

/**
 * Runs one complete scheduler evaluation cycle (daily collection window, weekly reconciliation,
 * and stale alerting) under the configured clock and fake/real hooks.
 */
export async function runSchedulerCycle(
  opts: SchedulerCycleOptions,
  staleTracker: SchedulerStaleTracker = new SchedulerStaleTracker(
    (opts.nowFn?.() ?? new Date()).getTime(),
    opts.limits,
  ),
): Promise<SchedulerCycleSummary> {
  const limits = resolveLimits(opts.limits);
  const now = opts.nowFn ? opts.nowFn() : new Date();
  const nowIso = now.toISOString();
  const alertsSent: string[] = [];

  const history = await getLastCollectorHistoryTimes(opts.pool);
  const dailyDecision = shouldRunDailyCycle({
    now,
    lastDailyAttemptAt: history.lastDailyAttemptAt,
    lastDailySuccessAt: history.lastDailySuccessAt,
    dailyHourUtc: opts.dailyHourUtc,
    limits,
  });

  let dailyResult: CollectRunResult | null = null;
  let dailyThrew = false;
  let dailyAborted403 = false;

  if (dailyDecision.run) {
    const yesterday = addUtcDays(utcDayString(now), -1);
    const windowFirstDay = addUtcDays(yesterday, -(limits.dailyWindowDays - 1));
    const days = enumerateCalendarDays(windowFirstDay, yesterday);

    try {
      dailyResult = await collectDays({
        pool: opts.pool,
        client: opts.client,
        days,
        ...(opts.logWarning ? { logWarning: opts.logWarning } : {}),
        ...(opts.collectorOptions ? { options: opts.collectorOptions } : {}),
      });
      if (dailyResult.aborted) {
        dailyAborted403 = true;
      }
    } catch (err) {
      dailyThrew = true;
      const reason = sanitizeErrorMessage(err);
      opts.logWarning?.(`Scheduled daily run threw: ${reason}`);
      await recordCollectorRun(opts.pool, {
        day: yesterday,
        runType: 'daily',
        status: 'partial_failure',
        rowsByType: { unexpected_error: true },
        fetched: 0,
        parsed: 0,
        failed: 1,
        durationMs: 0,
        errorSummary: reason,
      }).catch(() => undefined);
    }

    const trigger = evaluateDailyAlertTrigger({ threw: dailyThrew, result: dailyResult, limits });
    if (trigger?.shouldAlert) {
      const totals = (dailyResult?.days ?? []).reduce(
        (acc, d) => {
          acc.fetched += d.fetched;
          acc.parsed += d.parsed;
          acc.failed += d.failed;
          acc.indexTotal += d.indexTotal;
          return acc;
        },
        { fetched: 0, parsed: 0, failed: dailyThrew ? 1 : 0, indexTotal: 0 },
      );
      await sendSlackAlert({
        webhookUrl: opts.slackWebhookUrl,
        payload: {
          environment: opts.environment,
          alertType: trigger.alertType,
          runType: 'daily',
          status: trigger.status,
          counts: totals,
          timestampUtc: nowIso,
        },
        logWarning: opts.logWarning,
        testHooks: opts.alertTestHooks,
        ...(opts.slackTimeoutMs !== undefined ? { timeoutMs: opts.slackTimeoutMs } : {}),
      });
      alertsSent.push(`daily:${trigger.alertType}`);
    }
  }

  const weeklyDecision = shouldRunWeeklyCycle({
    now,
    lastWeeklyAttemptAt: history.lastWeeklyAttemptAt,
    weeklyHourUtc: opts.weeklyHourUtc,
    limits,
  });

  let weeklyResult: WeeklyReconcileResult | null = null;
  if (weeklyDecision.run && !dailyAborted403) {
    const windowEnd = addUtcDays(utcDayString(now), -1);
    const windowStart = addUtcDays(windowEnd, -(limits.weeklyWindowDays - 1));
    const weeklyIndexUrl = opts.weeklyIndexUrlBuilder
      ? opts.weeklyIndexUrlBuilder(windowEnd)
      : buildQuarterlyFormIndexUrl(windowEnd);

    let weeklyThrew = false;
    try {
      weeklyResult = await reconcileWeeklyIndex({
        pool: opts.pool,
        client: opts.client,
        weeklyIndexUrl,
        windowStart,
        windowEnd,
        ...(opts.collectorOptions ? { options: opts.collectorOptions } : {}),
      });
    } catch (err) {
      weeklyThrew = true;
      const reason = sanitizeErrorMessage(err);
      opts.logWarning?.(`Scheduled weekly reconciliation threw: ${reason}`);
      await recordCollectorRun(opts.pool, {
        day: windowEnd,
        runType: 'weekly_reconcile',
        status: 'aborted',
        rowsByType: { window_start: windowStart, window_end: windowEnd, unexpected_error: true },
        fetched: 0,
        parsed: 0,
        failed: 1,
        durationMs: 0,
        errorSummary: reason,
      }).catch(() => undefined);
    }

    if (weeklyThrew || (weeklyResult && !weeklyResult.exitedDueToLock && weeklyResult.aborted)) {
      await sendSlackAlert({
        webhookUrl: opts.slackWebhookUrl,
        payload: {
          environment: opts.environment,
          alertType: 'run_aborted',
          runType: 'weekly_reconcile',
          status: 'aborted',
          counts: {
            inWindow: weeklyResult?.inWindowCount ?? 0,
            flagged: weeklyResult?.flaggedCount ?? 0,
            restored: weeklyResult?.restoredCount ?? 0,
          },
          timestampUtc: nowIso,
        },
        logWarning: opts.logWarning,
        testHooks: opts.alertTestHooks,
        ...(opts.slackTimeoutMs !== undefined ? { timeoutMs: opts.slackTimeoutMs } : {}),
      });
      alertsSent.push('weekly_reconcile:run_aborted');
    }
  }

  // Re-read post-run history so a fresh success resets the stale threshold cleanly.
  const latestHistory = await getLastCollectorHistoryTimes(opts.pool);
  if (
    staleTracker.shouldEmitStaleAlert({
      nowMs: now.getTime(),
      lastDailySuccessAt: latestHistory.lastDailySuccessAt,
      earliestDailyAttemptAt: latestHistory.earliestDailyAttemptAt,
    })
  ) {
    await sendSlackAlert({
      webhookUrl: opts.slackWebhookUrl,
      payload: {
        environment: opts.environment,
        alertType: 'stale_collector',
        runType: 'daily',
        status: `stale_over_${limits.staleAlertHours}h`,
        counts: { hoursSinceLastSuccessThreshold: limits.staleAlertHours },
        timestampUtc: nowIso,
      },
      logWarning: opts.logWarning,
      testHooks: opts.alertTestHooks,
      ...(opts.slackTimeoutMs !== undefined ? { timeoutMs: opts.slackTimeoutMs } : {}),
    });
    alertsSent.push('daily:stale_collector');
  }

  return {
    nowIso,
    dailyDecision,
    weeklyDecision,
    dailyResult,
    weeklyResult,
    alertsSent,
  };
}

export async function startSchedulerLoop(
  opts: SchedulerCycleOptions & { tickIntervalMs?: number },
): Promise<{ stop: () => Promise<void> }> {
  const tickIntervalMs = opts.tickIntervalMs ?? resolveLimits(opts.limits).tickMs;
  const staleTracker = new SchedulerStaleTracker((opts.nowFn?.() ?? new Date()).getTime(), opts.limits);
  let stopped = false;
  let runningCycle: Promise<unknown> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const executeCycle = async () => {
    if (stopped || runningCycle) return;
    runningCycle = runSchedulerCycle(opts, staleTracker)
      .catch((err) => {
        opts.logWarning?.(`Scheduler cycle error: ${sanitizeErrorMessage(err)}`);
      })
      .finally(() => {
        runningCycle = null;
      });
    await runningCycle;
  };

  await executeCycle();
  if (!stopped) {
    timer = setInterval(() => {
      void executeCycle();
    }, tickIntervalMs);
    timer.unref?.();
  }

  return {
    async stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (runningCycle) {
        await runningCycle;
      }
    },
  };
}
