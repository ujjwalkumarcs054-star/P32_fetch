export type MetricMode = 'static' | 'render';
export type MetricOutcome = 'ok' | 'error';

export const ALLOWED_METRIC_ERROR_CODES = [
  'none',
  'blocked_address',
  'bad_scheme',
  'robots_disallowed',
  'timeout',
  'too_large',
  'blocked_by_site',
  'rate_limited',
  'pool_busy',
  'render_failed',
  'unauthorized',
] as const;

export type MetricErrorCode = (typeof ALLOWED_METRIC_ERROR_CODES)[number];

export const ALLOWED_SSRF_LAYERS = ['layer1', 'layer2', 'robots'] as const;
export type MetricSsrfLayer = (typeof ALLOWED_SSRF_LAYERS)[number];

const ERROR_CODE_SET = new Set<string>(ALLOWED_METRIC_ERROR_CODES);
const LAYER_SET = new Set<string>(ALLOWED_SSRF_LAYERS);

const DURATION_BUCKETS_MS = [50, 100, 250, 500, 1000, 1500, 2500, 4000, 8000, 15000, 30000] as const;

interface DurationSeries {
  buckets: number[];
  sum: number;
  count: number;
}

export interface PoolGaugeSnapshot {
  activeCount: number;
  queueLength: number;
  recycleCount: number;
}

export const ALLOWED_COLLECTOR_RUN_TYPES = ['daily', 'weekly_reconcile', 'backfill'] as const;
export const ALLOWED_COLLECTOR_STATUSES = [
  'ok',
  'skipped_404',
  'partial_failure',
  'aborted',
] as const;

export type CollectorMetricRunType = (typeof ALLOWED_COLLECTOR_RUN_TYPES)[number];
export type CollectorMetricStatus = (typeof ALLOWED_COLLECTOR_STATUSES)[number];

export interface CollectorMetricsSnapshot {
  lastRunOk: 0 | 1;
  lastSuccessTimestampSeconds: number;
  runsByTypeAndStatus: Array<{
    runType: CollectorMetricRunType;
    status: CollectorMetricStatus;
    count: number;
  }>;
  permanentFailures: number;
}

/**
 * Low-cardinality Prometheus exposition registry (no external dependencies).
 * Bounded label allowlists prevent URL, hostname, caller, or token cardinality leaks.
 */
export class MetricsRegistry {
  private readonly requestsTotal = new Map<string, number>();
  private readonly ssrfBlockedTotal = new Map<MetricSsrfLayer, number>();
  private robotsDisallowedTotal = 0;
  private rateLimitedTotal = 0;
  private poolBusyTotal = 0;

  private readonly durationByMode: Record<MetricMode, DurationSeries> = {
    static: { buckets: new Array(DURATION_BUCKETS_MS.length).fill(0), sum: 0, count: 0 },
    render: { buckets: new Array(DURATION_BUCKETS_MS.length).fill(0), sum: 0, count: 0 },
  };

  normalizeErrorCode(code: string | undefined): MetricErrorCode {
    if (code && ERROR_CODE_SET.has(code)) {
      return code as MetricErrorCode;
    }
    return 'render_failed';
  }

  recordFetch(params: {
    modeUsed: MetricMode;
    outcome: MetricOutcome;
    errorCode?: string;
    durationMs: number;
  }): void {
    const mode: MetricMode = params.modeUsed === 'render' ? 'render' : 'static';
    const outcome: MetricOutcome = params.outcome === 'ok' ? 'ok' : 'error';
    const errorCode: MetricErrorCode =
      outcome === 'ok' ? 'none' : this.normalizeErrorCode(params.errorCode);

    const reqKey = `${mode}|${outcome}|${errorCode}`;
    this.requestsTotal.set(reqKey, (this.requestsTotal.get(reqKey) ?? 0) + 1);

    if (errorCode === 'blocked_address' || errorCode === 'bad_scheme') {
      this.recordSsrfBlocked(mode === 'render' ? 'layer2' : 'layer1');
    } else if (errorCode === 'robots_disallowed') {
      this.robotsDisallowedTotal += 1;
    } else if (errorCode === 'rate_limited') {
      this.rateLimitedTotal += 1;
    } else if (errorCode === 'pool_busy') {
      this.poolBusyTotal += 1;
    }

    const duration = Math.max(0, params.durationMs);
    const series = this.durationByMode[mode];
    series.sum += duration;
    series.count += 1;
    for (let i = 0; i < DURATION_BUCKETS_MS.length; i++) {
      if (duration <= DURATION_BUCKETS_MS[i]!) {
        series.buckets[i] = series.buckets[i]! + 1;
      }
    }
  }

  recordSsrfBlocked(layer: MetricSsrfLayer): void {
    if (!LAYER_SET.has(layer)) return;
    this.ssrfBlockedTotal.set(layer, (this.ssrfBlockedTotal.get(layer) ?? 0) + 1);
  }

  renderPrometheus(poolStats: PoolGaugeSnapshot, collectorStats?: CollectorMetricsSnapshot): string {
    const lines: string[] = [];

    lines.push('# HELP fetch_requests_total Total fetch requests handled by mode, outcome, and error code.');
    lines.push('# TYPE fetch_requests_total counter');
    if (this.requestsTotal.size === 0) {
      lines.push('fetch_requests_total{mode_used="static",outcome="ok",error_code="none"} 0');
    } else {
      for (const [key, count] of [...this.requestsTotal.entries()].sort()) {
        const [mode, outcome, errorCode] = key.split('|');
        lines.push(
          `fetch_requests_total{mode_used="${mode}",outcome="${outcome}",error_code="${errorCode}"} ${count}`,
        );
      }
    }

    lines.push('# HELP fetch_ssrf_blocked_total Total requests blocked by SSRF guards.');
    lines.push('# TYPE fetch_ssrf_blocked_total counter');
    for (const layer of ALLOWED_SSRF_LAYERS) {
      lines.push(`fetch_ssrf_blocked_total{layer="${layer}"} ${this.ssrfBlockedTotal.get(layer) ?? 0}`);
    }

    lines.push('# HELP fetch_robots_disallowed_total Total requests blocked by robots.txt or hard denylist.');
    lines.push('# TYPE fetch_robots_disallowed_total counter');
    lines.push(`fetch_robots_disallowed_total ${this.robotsDisallowedTotal}`);

    lines.push('# HELP fetch_rate_limited_total Total requests rejected with rate_limited.');
    lines.push('# TYPE fetch_rate_limited_total counter');
    lines.push(`fetch_rate_limited_total ${this.rateLimitedTotal}`);

    lines.push('# HELP fetch_pool_busy_total Total requests rejected with pool_busy (429).');
    lines.push('# TYPE fetch_pool_busy_total counter');
    lines.push(`fetch_pool_busy_total ${this.poolBusyTotal}`);

    lines.push('# HELP fetch_duration_ms Fetch duration histogram in milliseconds by mode.');
    lines.push('# TYPE fetch_duration_ms histogram');
    for (const mode of ['static', 'render'] as const) {
      const series = this.durationByMode[mode];
      for (let i = 0; i < DURATION_BUCKETS_MS.length; i++) {
        lines.push(
          `fetch_duration_ms_bucket{mode="${mode}",le="${DURATION_BUCKETS_MS[i]}"} ${series.buckets[i]}`,
        );
      }
      lines.push(`fetch_duration_ms_bucket{mode="${mode}",le="+Inf"} ${series.count}`);
      lines.push(`fetch_duration_ms_sum{mode="${mode}"} ${Math.round(series.sum)}`);
      lines.push(`fetch_duration_ms_count{mode="${mode}"} ${series.count}`);
    }

    lines.push('# HELP fetch_browser_active Active Playwright browser contexts.');
    lines.push('# TYPE fetch_browser_active gauge');
    lines.push(`fetch_browser_active ${poolStats.activeCount}`);

    lines.push('# HELP fetch_browser_queued Queued Playwright browser context requests.');
    lines.push('# TYPE fetch_browser_queued gauge');
    lines.push(`fetch_browser_queued ${poolStats.queueLength}`);

    lines.push('# HELP fetch_browser_recycles_total Total Chromium browser recycles.');
    lines.push('# TYPE fetch_browser_recycles_total counter');
    lines.push(`fetch_browser_recycles_total ${poolStats.recycleCount}`);

    lines.push('# HELP fetch_process_rss_bytes Node.js process resident set size in bytes.');
    lines.push('# TYPE fetch_process_rss_bytes gauge');
    lines.push(`fetch_process_rss_bytes ${process.memoryUsage().rss}`);

    const collector: CollectorMetricsSnapshot = collectorStats ?? {
      lastRunOk: 0,
      lastSuccessTimestampSeconds: 0,
      runsByTypeAndStatus: [],
      permanentFailures: 0,
    };

    lines.push(
      '# HELP p32_collector_last_run_ok Whether the most recent P32 collector run succeeded (1=ok/skipped_404, 0=failure/aborted/none).',
    );
    lines.push('# TYPE p32_collector_last_run_ok gauge');
    lines.push(`p32_collector_last_run_ok ${collector.lastRunOk}`);

    lines.push(
      '# HELP p32_collector_last_success_timestamp_seconds Unix epoch seconds of the most recent successful P32 collector run (0 if none).',
    );
    lines.push('# TYPE p32_collector_last_success_timestamp_seconds gauge');
    lines.push(`p32_collector_last_success_timestamp_seconds ${collector.lastSuccessTimestampSeconds}`);

    lines.push(
      '# HELP p32_collector_runs Stored P32 collector runs grouped by run_type and status.',
    );
    lines.push('# TYPE p32_collector_runs gauge');
    if (collector.runsByTypeAndStatus.length === 0) {
      lines.push('p32_collector_runs{run_type="daily",status="ok"} 0');
    } else {
      const sorted = [...collector.runsByTypeAndStatus].sort(
        (a, b) => a.runType.localeCompare(b.runType) || a.status.localeCompare(b.status),
      );
      const runTypeAllow = new Set<string>(ALLOWED_COLLECTOR_RUN_TYPES);
      const statusAllow = new Set<string>(ALLOWED_COLLECTOR_STATUSES);
      for (const item of sorted) {
        if (!runTypeAllow.has(item.runType) || !statusAllow.has(item.status)) {
          continue;
        }
        lines.push(
          `p32_collector_runs{run_type="${item.runType}",status="${item.status}"} ${item.count}`,
        );
      }
    }

    lines.push(
      '# HELP p32_collector_permanent_failures Count of filings marked permanent_failure after 3 failed fetch or parse attempts.',
    );
    lines.push('# TYPE p32_collector_permanent_failures gauge');
    lines.push(`p32_collector_permanent_failures ${collector.permanentFailures}`);

    return `${lines.join('\n')}\n`;
  }
}
