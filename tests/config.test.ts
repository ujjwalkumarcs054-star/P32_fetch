import { describe, expect, it } from 'vitest';
import {
  CONFIG_DEFAULTS,
  SAFETY_BOUNDS,
  SEC_DEFAULT_RPS,
  SEC_RATE_CEILING_RPS,
  loadConfig,
  loadMigrationConfig,
  withDefaults,
} from '../src/config.js';

const BASE_ENV = { DATABASE_URL: 'postgres://u:secret-pass@db.invalid:5432/x' };

function load(extra: Record<string, string> = {}) {
  return loadConfig({ ...BASE_ENV, ...extra });
}

function message(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('expected the call to throw');
}

describe('config defaults equal the values that were hard-coded before this change', () => {
  it('matches today\'s literals', () => {
    const c = load();
    const MIB = 1024 * 1024;
    expect({
      defaultTimeoutMs: c.defaultTimeoutMs,
      renderDefaultTimeoutMs: c.renderDefaultTimeoutMs,
      maxTimeoutMs: c.maxTimeoutMs,
      defaultMaxBytes: c.defaultMaxBytes,
      maxDecompressedBytes: c.maxDecompressedBytes,
      fetchMaxRedirects: c.fetchMaxRedirects,
      proxyIdleTimeoutMs: c.proxyIdleTimeoutMs,
      maxTextBytes: c.maxTextBytes,
      snapshotMaxTextBytes: c.snapshotMaxTextBytes,
      snapshotMaxRawHtmlBytes: c.snapshotMaxRawHtmlBytes,
      httpBodyLimitBytes: c.httpBodyLimitBytes,
      domainMinIntervalMs: c.domainMinIntervalMs,
      domainMaxSleepMs: c.domainMaxSleepMs,
      robotsCacheTtlMs: c.robotsCacheTtlMs,
      robotsNegativeCacheTtlMs: c.robotsNegativeCacheTtlMs,
      robotsFetchTimeoutMs: c.robotsFetchTimeoutMs,
      crawlDelayCapMs: c.crawlDelayCapMs,
      retryAfterCapMs: c.retryAfterCapMs,
      browserMaxConcurrent: c.browserMaxConcurrent,
      browserMaxQueue: c.browserMaxQueue,
      browserRecyclePages: c.browserRecyclePages,
      browserRecycleMinutes: c.browserRecycleMinutes,
      browserBusyRetryAfterSeconds: c.browserBusyRetryAfterSeconds,
      browserViewportWidth: c.browserViewportWidth,
      browserViewportHeight: c.browserViewportHeight,
      screenshotMaxHeightPx: c.screenshotMaxHeightPx,
      screenshotWebpQuality: c.screenshotWebpQuality,
      shotsMaxBytes: c.shotsMaxBytes,
      autoShellMinTextChars: c.autoShellMinTextChars,
      autoShellMarkerTextChars: c.autoShellMarkerTextChars,
      diffMaxLcsLines: c.diffMaxLcsLines,
    }).toEqual({
      defaultTimeoutMs: 10_000,
      renderDefaultTimeoutMs: 20_000,
      maxTimeoutMs: 30_000,
      defaultMaxBytes: 5 * MIB,
      maxDecompressedBytes: 20 * MIB,
      fetchMaxRedirects: 5,
      proxyIdleTimeoutMs: 25_000,
      maxTextBytes: 2 * MIB,
      snapshotMaxTextBytes: 2 * MIB,
      snapshotMaxRawHtmlBytes: 5 * MIB,
      httpBodyLimitBytes: 1_048_576,
      domainMinIntervalMs: 2_000,
      domainMaxSleepMs: 2_000,
      robotsCacheTtlMs: 86_400_000,
      robotsNegativeCacheTtlMs: 300_000,
      robotsFetchTimeoutMs: 5_000,
      crawlDelayCapMs: 60_000,
      retryAfterCapMs: 300_000,
      browserMaxConcurrent: 2,
      browserMaxQueue: 10,
      browserRecyclePages: 200,
      browserRecycleMinutes: 30,
      browserBusyRetryAfterSeconds: 5,
      browserViewportWidth: 1280,
      browserViewportHeight: 800,
      screenshotMaxHeightPx: 8000,
      screenshotWebpQuality: 85,
      shotsMaxBytes: 5_368_709_120,
      autoShellMinTextChars: 200,
      autoShellMarkerTextChars: 60,
      diffMaxLcsLines: 2500,
    });

    expect({
      retention: [c.retentionFetchLogsDays, c.retentionSnapshotMaxDays, c.retentionSnapshotsPerKey, c.retentionRateWindowHours, c.retentionScreenshotDays, c.retentionRawHtmlDays],
      token: [c.tokenDefaultRpm, c.tokenDefaultRenderBudget, c.tokenDefaultMaxBytes],
      db: [c.dbPoolMax, c.dbIdleTimeoutMs, c.dbConnectTimeoutMs, c.signalsRoStatementTimeoutMs],
      sec: [c.secMaxRps, c.secRequestTimeoutMs, c.secConnectTimeoutMs, c.secMaxRedirects, c.secMaxRetries, c.secBackoffBaseMs, c.secPauseOnBlockMs, c.secAbortConsecutive403, c.formDMaxBytes],
      collector: [c.p32PermanentFailureMaxAttempts, c.p32ReconcileMaxDeleteRatio, c.p32BackfillMaxDays, c.p32CollectDefaultMaxRequests],
      scheduler: [c.p32SchedulerDailyHourUtc, c.p32SchedulerWeeklyHourUtc, c.p32SchedulerWeeklyDayUtc, c.p32SchedulerTickMs, c.p32SchedulerDailyWindowDays, c.p32SchedulerWeeklyWindowDays, c.p32SchedulerCatchupMaxAgeHours, c.p32SchedulerMinAttemptSpacingHours, c.p32StaleAlertHours, c.p32AlertFailureRatio, c.slackAlertTimeoutMs],
      domainVerify: [c.p32DomainVerifyLimitIssuers, c.p32DomainVerifyMaxSecRequests, c.p32DomainVerifyMaxFetchCalls, c.p32DomainVerifyMaxConsecutiveNetworkFailures],
      api: [c.p32ApiMaxLimit, c.p32ApiCsvMaxRows, c.p32StatusRecentRuns, c.p32StatusRecentFailures, c.p32PrecisionSampleSize],
      relatedPersonRetentionDays: c.p32RelatedPersonRetentionDays,
    }).toEqual({
      retention: [90, 90, 30, 24, 30, 7],
      token: [60, 100, 5_242_880],
      db: [10, 30_000, 5_000, 5_000],
      sec: [3, 15_000, 10_000, 3, 2, 1_000, 600_000, 3, 10_485_760],
      collector: [3, 0.05, 366, 350],
      scheduler: [6, 7, 0, 60_000, 3, 7, 24, 6, 26, 0.05, 5_000],
      domainVerify: [100, 45, 150, 10],
      api: [100, 1_000, 30, 20, 50],
      relatedPersonRetentionDays: 90,
    });
  });

  it('keeps the default lists identical to the previous hard-coded lists', () => {
    const c = load();
    expect(c.p32DomainVerifyTlds).toEqual(['.com', '.ai', '.io', '.co']);
    expect(c.p32TechIndustryGroups).toEqual(['Other Technology', 'Technology', 'Computers', 'Telecommunications', 'Semiconductors', 'Electronics', 'Biotechnology']);
    expect(c.p32ParkedDomains).toHaveLength(25);
    expect(c.p32ForSalePatterns).toHaveLength(24);
    expect(c.p32PlaceholderPatterns).toHaveLength(7);
    expect(c.p32VehicleNameKeywords).toHaveLength(26);
    expect(c.p32VehicleExemptions).toEqual(['3c', '3c.1', '3c.7']);
    expect(c.p32VehicleIndustryKeywords).toEqual(['reit', 'reits']);
  });

  it('withDefaults fills every limit and lets a test override one', () => {
    const cfg = withDefaults({
      port: 1,
      host: 'h',
      logLevel: 'silent',
      databaseUrl: 'postgres://x',
      botInfoUrl: 'https://example.invalid/bot',
      userAgent: 'ua',
      shotsDir: '/tmp',
      metricsToken: null,
      domainMinIntervalMs: 1,
    });
    expect(cfg.domainMinIntervalMs).toBe(1);
    expect(cfg.maxTimeoutMs).toBe(CONFIG_DEFAULTS.maxTimeoutMs);
  });
});

describe('startup validation', () => {
  it('blank and unset mean the default; a set value is used', () => {
    expect(load({ BROWSER_VIEWPORT_WIDTH: '   ' }).browserViewportWidth).toBe(1280);
    expect(load({ BROWSER_VIEWPORT_WIDTH: '1024' }).browserViewportWidth).toBe(1024);
  });

  it('names the variable and never echoes the configured value or other secrets', () => {
    const secretish = 'hunter2-not-a-number';
    const msg = message(() => load({ DOMAIN_MAX_SLEEP_MS: secretish }));
    expect(msg).toContain('DOMAIN_MAX_SLEEP_MS');
    expect(msg).not.toContain(secretish);
    expect(msg).not.toContain('secret-pass');
    expect(message(() => load({ P32_ALERT_FAILURE_RATIO: '7.5x' }))).not.toContain('7.5x');
    expect(message(() => load({ P32_VEHICLE_NAME_KEYWORDS: 'fund,<script>' }))).not.toContain('<script>');
  });

  it('rejects non-integers, zero, negatives and out-of-range values', () => {
    for (const [name, value] of [
      ['SCREENSHOT_WEBP_QUALITY', '101'],
      ['SCREENSHOT_WEBP_QUALITY', '0'],
      ['SCREENSHOT_WEBP_QUALITY', '85.5'],
      ['P32_SCHEDULER_WEEKLY_DAY_UTC', '7'],
      ['P32_RELATED_PERSON_RETENTION_DAYS', '0'],
      ['P32_RELATED_PERSON_RETENTION_DAYS', '-3'],
      ['RETENTION_FETCH_LOGS_DAYS', '12abc'],
      ['P32_RECONCILE_MAX_DELETE_RATIO', '1.5'],
      ['P32_RECONCILE_MAX_DELETE_RATIO', '0'],
    ] as const) {
      expect(message(() => load({ [name]: value })), `${name}=${value}`).toContain(name);
    }
    expect(load({ P32_RELATED_PERSON_RETENTION_DAYS: '30' }).p32RelatedPersonRetentionDays).toBe(30);
    expect(load({ P32_RECONCILE_MAX_DELETE_RATIO: '1' }).p32ReconcileMaxDeleteRatio).toBe(1);
  });

  it('SEC rate: default 3 req/s, ceiling 10 req/s, anything above fails startup', () => {
    expect(SEC_DEFAULT_RPS).toBe(3);
    expect(SEC_RATE_CEILING_RPS).toBe(10);
    expect(load().secMaxRps).toBe(3);
    expect(load({ SEC_MAX_RPS: '1' }).secMaxRps).toBe(1);
    expect(load({ SEC_MAX_RPS: '10' }).secMaxRps).toBe(10);
    expect(message(() => load({ SEC_MAX_RPS: '11' }))).toContain('SEC_MAX_RPS');
    expect(message(() => load({ SEC_MAX_RPS: '0' }))).toContain('SEC_MAX_RPS');
    expect(message(() => load({ SEC_MAX_RPS: 'fast' }))).toContain('SEC_MAX_RPS');
  });

  it('safety limits only move in the safe direction', () => {
    // Redirects: ceiling 5.
    expect(load({ FETCH_MAX_REDIRECTS: '5' }).fetchMaxRedirects).toBe(5);
    expect(load({ FETCH_MAX_REDIRECTS: '2' }).fetchMaxRedirects).toBe(2);
    expect(message(() => load({ FETCH_MAX_REDIRECTS: '6' }))).toContain('FETCH_MAX_REDIRECTS');
    // SEC pause on 403/429: floor 10 minutes.
    expect(load({ SEC_PAUSE_ON_BLOCK_MS: '900000' }).secPauseOnBlockMs).toBe(900_000);
    expect(message(() => load({ SEC_PAUSE_ON_BLOCK_MS: '599999' }))).toContain('SEC_PAUSE_ON_BLOCK_MS');
    // 403 abort: ceiling 3.
    expect(load({ SEC_ABORT_CONSECUTIVE_403: '1' }).secAbortConsecutive403).toBe(1);
    expect(message(() => load({ SEC_ABORT_CONSECUTIVE_403: '4' }))).toContain('SEC_ABORT_CONSECUTIVE_403');
    // Scheduler attempt spacing: floor 6 hours.
    expect(load({ P32_SCHEDULER_MIN_ATTEMPT_SPACING_HOURS: '12' }).p32SchedulerMinAttemptSpacingHours).toBe(12);
    expect(message(() => load({ P32_SCHEDULER_MIN_ATTEMPT_SPACING_HOURS: '5' }))).toContain('P32_SCHEDULER_MIN_ATTEMPT_SPACING_HOURS');
    // Crawl-delay and Retry-After caps can only be raised.
    expect(load({ ROBOTS_CRAWL_DELAY_CAP_MS: '120000' }).crawlDelayCapMs).toBe(120_000);
    expect(message(() => load({ ROBOTS_CRAWL_DELAY_CAP_MS: '59999' }))).toContain('ROBOTS_CRAWL_DELAY_CAP_MS');
    expect(load({ RETRY_AFTER_CAP_MS: '600000' }).retryAfterCapMs).toBe(600_000);
    expect(message(() => load({ RETRY_AFTER_CAP_MS: '299999' }))).toContain('RETRY_AFTER_CAP_MS');
    expect(SAFETY_BOUNDS).toMatchObject({ maxRedirectsCeiling: 5, secPauseOnBlockMsFloor: 600_000, secAbortConsecutive403Ceiling: 3, schedulerMinAttemptSpacingHoursFloor: 6 });
  });

  it('cross-checks related values', () => {
    expect(message(() => load({ FETCH_DEFAULT_TIMEOUT_MS: '40000' }))).toContain('FETCH_DEFAULT_TIMEOUT_MS must not exceed FETCH_MAX_TIMEOUT_MS');
    expect(message(() => load({ FETCH_RENDER_TIMEOUT_MS: '40000' }))).toContain('FETCH_RENDER_TIMEOUT_MS must not exceed FETCH_MAX_TIMEOUT_MS');
    expect(message(() => load({ FETCH_DEFAULT_MAX_BYTES: '99999999' }))).toContain('FETCH_DEFAULT_MAX_BYTES');
    expect(message(() => load({ P32_STALE_ALERT_HOURS: '24' }))).toContain('P32_STALE_ALERT_HOURS');
    expect(message(() => load({ FETCH_AUTO_SHELL_MARKER_TEXT_CHARS: '500' }))).toContain('FETCH_AUTO_SHELL_MARKER_TEXT_CHARS');
    expect(message(() => load({ SCREENSHOT_MAX_HEIGHT_PX: '300' }))).toContain('SCREENSHOT_MAX_HEIGHT_PX');
    expect(message(() => load({ P32_API_CSV_MAX_ROWS: '50' }))).toContain('P32_API_CSV_MAX_ROWS');
    expect(message(() => load({ P32_SCHEDULER_DAILY_WINDOW_DAYS: '10', P32_SCHEDULER_WEEKLY_WINDOW_DAYS: '7' }))).toContain('P32_SCHEDULER_WEEKLY_WINDOW_DAYS');
  });
});

describe('list settings: a set value replaces the default, unset or empty means the default', () => {
  it('replaces rather than extends', () => {
    expect(load({ P32_DOMAIN_VERIFY_TLDS: '.com,.net' }).p32DomainVerifyTlds).toEqual(['.com', '.net']);
    expect(load({ P32_TECH_INDUSTRY_GROUPS: 'Technology' }).p32TechIndustryGroups).toEqual(['Technology']);
    expect(load({ P32_PARKED_DOMAINS: 'Example.PARK' }).p32ParkedDomains).toEqual(['example.park']);
    expect(load({ P32_VEHICLE_EXEMPTIONS: '3C' }).p32VehicleExemptions).toEqual(['3c']);
  });

  it('empty, blank or only-separators fall back to the default list', () => {
    expect(load({ P32_DOMAIN_VERIFY_TLDS: '' }).p32DomainVerifyTlds).toEqual(CONFIG_DEFAULTS.p32DomainVerifyTlds);
    expect(load({ P32_DOMAIN_VERIFY_TLDS: '  ' }).p32DomainVerifyTlds).toEqual(CONFIG_DEFAULTS.p32DomainVerifyTlds);
    expect(load({ P32_DOMAIN_VERIFY_TLDS: ' , ,' }).p32DomainVerifyTlds).toEqual(CONFIG_DEFAULTS.p32DomainVerifyTlds);
  });

  it('trims, drops empties and removes duplicates', () => {
    expect(load({ P32_VEHICLE_NAME_KEYWORDS: ' Fund , fund,, LP ' }).p32VehicleNameKeywords).toEqual(['fund', 'lp']);
  });

  it('accepts keywords only: raw regular expressions are rejected', () => {
    for (const value of ['(a+)+$', 'fund|trust', '.*', '[a-z]+', 'a\\b']) {
      expect(message(() => load({ P32_VEHICLE_NAME_KEYWORDS: value })), value).toContain('P32_VEHICLE_NAME_KEYWORDS');
    }
    expect(message(() => load({ P32_PARKED_DOMAINS: 'not a host' }))).toContain('P32_PARKED_DOMAINS');
    expect(message(() => load({ P32_DOMAIN_VERIFY_TLDS: 'com' }))).toContain('P32_DOMAIN_VERIFY_TLDS');
  });
});

describe('migration config', () => {
  it('reads the signals_ro statement timeout (default 5000 ms) and validates it', () => {
    const base = { MIGRATION_DATABASE_URL: 'postgres://m:pw@db.invalid:5432/x' };
    expect(loadMigrationConfig(base).signalsRoStatementTimeoutMs).toBe(5000);
    expect(loadMigrationConfig({ ...base, SIGNALS_RO_STATEMENT_TIMEOUT_MS: '8000' }).signalsRoStatementTimeoutMs).toBe(8000);
    expect(message(() => loadMigrationConfig({ ...base, SIGNALS_RO_STATEMENT_TIMEOUT_MS: 'x' }))).toContain('SIGNALS_RO_STATEMENT_TIMEOUT_MS');
  });
});
