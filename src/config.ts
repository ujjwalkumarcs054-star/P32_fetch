import fs from 'node:fs';

/**
 * Configuration for the whole service. This file is the ONLY place that reads `process.env` and the ONLY
 * place that holds default values for thresholds and limits (see docs/configuration.md for the full table).
 *
 * Rules (the same for every setting):
 * - An unset or blank variable means "use the default" below.
 * - A set list variable REPLACES the default list; it never adds to it.
 * - Invalid values fail at startup with the variable NAME only; the raw value is never echoed.
 * - Safety limits move in the safe direction only (floors and ceilings are noted per setting).
 */

/** SEC EDGAR published fair-access ceiling (10 requests/second). SEC_MAX_RPS may never exceed this. */
export const SEC_RATE_CEILING_RPS = 10;
/** Default SEC request rate (requests/second). Operators may raise it with SEC_MAX_RPS up to the ceiling. */
export const SEC_DEFAULT_RPS = 3;

/** Floors and ceilings for the safety limits that may only move in the safe direction. */
export const SAFETY_BOUNDS = Object.freeze({
  maxRedirectsCeiling: 5,
  secPauseOnBlockMsFloor: 10 * 60 * 1000,
  secAbortConsecutive403Ceiling: 3,
  schedulerMinAttemptSpacingHoursFloor: 6,
  crawlDelayCapMsFloor: 60_000,
  retryAfterCapMsFloor: 300_000,
});

const MIB = 1024 * 1024;

const VEHICLE_NAME_KEYWORDS_DEFAULT = [
  'fund',
  'funds',
  'lp',
  'l.p.',
  'llp',
  'partners',
  'partnership',
  'capital',
  'trust',
  'holdings',
  'ventures',
  'venture',
  'series',
  'real estate',
  'properties',
  'property',
  'realty',
  'investment',
  'investments',
  'investors',
  'equity',
  'feeder',
  'spv',
  'offshore',
  'associates',
  'management',
] as const;

/** Every default value for a threshold or limit. `loadConfig` builds from this object; nothing else may hold a copy. */
export const CONFIG_DEFAULTS = Object.freeze({
  // --- fetch: timeouts and byte caps ---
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
  httpBodyLimitBytes: 1 * MIB,
  // --- fetch: pacing, robots, browser ---
  domainMinIntervalMs: 2_000,
  domainMaxSleepMs: 2_000,
  robotsCacheTtlMs: 24 * 60 * 60 * 1000,
  robotsNegativeCacheTtlMs: 5 * 60 * 1000,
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
  shotsMaxBytes: 5 * 1024 * MIB,
  autoShellMinTextChars: 200,
  autoShellMarkerTextChars: 60,
  diffMaxLcsLines: 2_500,
  // --- fetch: retention (scripts/retention.ts) ---
  retentionFetchLogsDays: 90,
  retentionSnapshotMaxDays: 90,
  retentionSnapshotsPerKey: 30,
  retentionRateWindowHours: 24,
  retentionScreenshotDays: 30,
  retentionRawHtmlDays: 7,
  // --- tokens (scripts/create-token.ts defaults) ---
  tokenDefaultRpm: 60,
  tokenDefaultRenderBudget: 100,
  tokenDefaultMaxBytes: 5 * MIB,
  // --- database pools ---
  dbPoolMax: 10,
  dbIdleTimeoutMs: 30_000,
  dbConnectTimeoutMs: 5_000,
  signalsRoStatementTimeoutMs: 5_000,
  // --- SEC client ---
  secMaxRps: SEC_DEFAULT_RPS,
  secRequestTimeoutMs: 15_000,
  secConnectTimeoutMs: 10_000,
  secMaxRedirects: 3,
  secMaxRetries: 2,
  secBackoffBaseMs: 1_000,
  secPauseOnBlockMs: 10 * 60 * 1000,
  secAbortConsecutive403: 3,
  formDMaxBytes: 10 * MIB,
  // --- P32 collector and scheduler ---
  p32PermanentFailureMaxAttempts: 3,
  p32ReconcileMaxDeleteRatio: 0.05,
  p32BackfillMaxDays: 366,
  p32CollectDefaultMaxRequests: 350,
  p32SchedulerDailyHourUtc: 6,
  p32SchedulerWeeklyHourUtc: 7,
  p32SchedulerWeeklyDayUtc: 0,
  p32SchedulerTickMs: 60_000,
  p32SchedulerDailyWindowDays: 3,
  p32SchedulerWeeklyWindowDays: 7,
  p32SchedulerCatchupMaxAgeHours: 24,
  p32SchedulerMinAttemptSpacingHours: 6,
  p32StaleAlertHours: 26,
  p32AlertFailureRatio: 0.05,
  slackAlertTimeoutMs: 5_000,
  // --- P32 domain verification (library and CLI use the same values; CLI flags override per run) ---
  p32DomainVerifyLimitIssuers: 100,
  p32DomainVerifyMaxSecRequests: 45,
  p32DomainVerifyMaxFetchCalls: 150,
  p32DomainVerifyMaxConsecutiveNetworkFailures: 10,
  p32DomainVerifyTlds: ['.com', '.ai', '.io', '.co'] as readonly string[],
  p32TechIndustryGroups: [
    'Other Technology',
    'Technology',
    'Computers',
    'Telecommunications',
    'Semiconductors',
    'Electronics',
    'Biotechnology',
  ] as readonly string[],
  p32ParkedDomains: [
    'sedoparking.com',
    'sedo.com',
    'bodis.com',
    'hugedomains.com',
    'dan.com',
    'afternic.com',
    'parkingcrew.net',
    'above.com',
    'domainmarket.com',
    'buydomains.com',
    'undeveloped.com',
    'brandbucket.com',
    'squadhelp.com',
    'atom.com',
    'godaddy.com',
    'namecheap.com',
    'dynadot.com',
    'sav.com',
    'domainagents.com',
    'epik.com',
    'porkbun.com',
    'namesilo.com',
    'efty.com',
    'domainnamesales.com',
    'uniregistry.com',
  ] as readonly string[],
  p32ForSalePatterns: [
    'domain is for sale',
    'this domain is for sale',
    'domain name is for sale',
    'may be for sale',
    'buy this domain',
    'buy now for',
    'lease to own',
    'inquire about this domain',
    'make an offer on this domain',
    'this domain has expired',
    'this domain is parked',
    'domain parked',
    'parked by',
    'parked free courtesy',
    'courtesy of godaddy',
    'sedo domain parking',
    'related searches',
    'get this domain',
    'account suspended',
    'welcome to nginx',
    'apache2 ubuntu default page',
    'apache2 debian default page',
    'iis windows server',
    'default web page',
  ] as readonly string[],
  p32PlaceholderPatterns: [
    'website coming soon',
    'site coming soon',
    'coming soon',
    'launching soon',
    'page under construction',
    'under construction',
    'placeholder page',
  ] as readonly string[],
  // --- P32 vehicle rules (keywords only; the regex is built in code) ---
  p32VehicleNameKeywords: VEHICLE_NAME_KEYWORDS_DEFAULT as readonly string[],
  p32VehicleExemptions: ['3c', '3c.1', '3c.7'] as readonly string[],
  p32VehicleIndustryKeywords: ['reit', 'reits'] as readonly string[],
  // --- P32 query API ---
  p32ApiMaxLimit: 100,
  p32ApiCsvMaxRows: 1_000,
  p32StatusRecentRuns: 30,
  p32StatusRecentFailures: 20,
  p32PrecisionSampleSize: 50,
  // --- P32 related-person retention (decision #128) ---
  p32RelatedPersonRetentionDays: 90,
});

export type ConfigLimits = {
  -readonly [K in keyof typeof CONFIG_DEFAULTS]: (typeof CONFIG_DEFAULTS)[K] extends readonly string[]
    ? readonly string[]
    : number;
};

export interface AppConfigCore {
  port: number;
  host: string;
  logLevel: string;
  databaseUrl: string;
  signalsDatabaseUrl?: string | null;
  signalsRoDatabaseUrl?: string | null;
  botInfoUrl: string;
  userAgent: string;
  secUserAgent?: string | null;
  shotsDir: string;
  metricsToken: string | null;
  p32SchedulerEnabled?: boolean;
  p32Environment?: string;
  slackAlertWebhookUrl?: string | null;
}

/** Full runtime config: the core settings plus every threshold and limit (all required). */
export interface AppConfig extends AppConfigCore, ConfigLimits {}

/** Input accepted by `withDefaults`: core settings required, limits optional. */
export type AppConfigInput = AppConfigCore & Partial<ConfigLimits>;

/** Fills every limit that `input` leaves out with its default. For tests and demos that build a config by hand. */
export function withDefaults(input: AppConfigInput): AppConfig {
  return { ...CONFIG_DEFAULTS, ...input } as AppConfig;
}

export interface MigrationConfig {
  migrationDatabaseUrl: string;
  fetchDbUser: string;
  fetchDbPassword: string | null;
  signalsDbUser: string;
  signalsDbPassword: string | null;
  signalsRoDbUser: string;
  signalsRoDbPassword: string | null;
  postgresDb: string;
  signalsRoStatementTimeoutMs: number;
}

function isBlank(raw: string | undefined): raw is undefined {
  return raw === undefined || raw.trim() === '';
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (isBlank(raw)) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    // Do not echo the raw env value in the error message.
    throw new Error(`Invalid positive integer for ${name}`);
  }
  return parsed;
}

function parsePositiveNumber(raw: string | undefined, fallback: number, name: string): number {
  if (isBlank(raw)) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive number for ${name}`);
  }
  return parsed;
}

/** Strict integer in [min, max]. Rejects anything that is not a plain integer (no "12abc", no decimals). */
function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  if (isBlank(raw)) {
    return fallback;
  }
  const trimmed = raw.trim();
  const parsed = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    const upper = max === Number.MAX_SAFE_INTEGER ? 'no upper bound' : `at most ${max}`;
    throw new Error(`${name} must be an integer of at least ${min} (${upper})`);
  }
  return parsed;
}

/** Finite number in (0, max]. Used for ratios and rates. */
function parseRatio(raw: string | undefined, fallback: number, name: string, max: number): number {
  if (isBlank(raw)) {
    return fallback;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > max) {
    throw new Error(`${name} must be a number greater than 0 and at most ${max}`);
  }
  return parsed;
}

/**
 * Comma-separated list. A set value REPLACES the default; unset or blank means the default.
 * Entries are trimmed, empties dropped, duplicates removed. Each entry must satisfy `validate`.
 * Raw regular expressions are never accepted: callers build any regex in code from escaped keywords.
 */
function parseList(
  raw: string | undefined,
  fallback: readonly string[],
  name: string,
  validate: (entry: string) => boolean,
  transform: (entry: string) => string = (e) => e,
): readonly string[] {
  if (isBlank(raw)) {
    return fallback;
  }
  const out: string[] = [];
  for (const piece of raw.split(',')) {
    const entry = transform(piece.trim());
    if (entry === '') continue;
    if (!validate(entry)) {
      throw new Error(`${name} contains an invalid entry`);
    }
    if (!out.includes(entry)) out.push(entry);
  }
  if (out.length === 0) {
    return fallback;
  }
  return out;
}

const KEYWORD_RE = /^[A-Za-z0-9][A-Za-z0-9 .&'-]{0,63}$/;
const TLD_RE = /^\.[a-z][a-z0-9-]{0,22}$/;
const HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const PHRASE_RE = /^[A-Za-z0-9][A-Za-z0-9 .,&'!:/-]{1,79}$/;
const GROUP_RE = /^[A-Za-z][A-Za-z0-9 &,.'/-]{0,63}$/;
const EXEMPTION_RE = /^[a-z0-9][a-z0-9.()-]{0,15}$/;

function parseUtcHour(raw: string | undefined, fallback: number, name: string): number {
  if (isBlank(raw)) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 23) {
    throw new Error(`${name} must be an integer UTC hour between 0 and 23`);
  }
  return parsed;
}

function validatePgIdentifier(raw: string | undefined, fallback: string, name: string): string {
  const val = raw?.trim() || fallback;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(val)) {
    throw new Error(`Invalid SQL identifier for ${name}`);
  }
  return val;
}

export function validateSlackWebhookUrl(raw: string | undefined | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('SLACK_ALERT_WEBHOOK_URL must be a valid https://hooks.slack.com URL');
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'hooks.slack.com') {
    throw new Error('SLACK_ALERT_WEBHOOK_URL must use https://hooks.slack.com');
  }
  if (parsed.username || parsed.password) {
    throw new Error('SLACK_ALERT_WEBHOOK_URL must not contain embedded credentials');
  }
  return parsed.toString();
}

export interface TestDbUrls {
  migrationDatabaseUrl: string;
  signalsDatabaseUrl: string;
  signalsRoDatabaseUrl: string;
  fetchDatabaseUrl: string;
}

/**
 * Loads env values from local .env only when running tests or demos directly from workspace root
 * without --env-file; keeps all process.env reads centralized in src/config.ts.
 */
export function loadTestDbUrls(env: NodeJS.ProcessEnv = process.env): TestDbUrls {
  if (!env['MIGRATION_DATABASE_URL'] && fs.existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  const migrationDatabaseUrl = env['MIGRATION_DATABASE_URL']?.trim();
  const signalsDatabaseUrl = env['SIGNALS_DATABASE_URL']?.trim();
  const signalsRoDatabaseUrl = env['SIGNALS_RO_DATABASE_URL']?.trim();
  const fetchDatabaseUrl = env['DATABASE_URL']?.trim();
  if (!migrationDatabaseUrl || !signalsDatabaseUrl || !signalsRoDatabaseUrl || !fetchDatabaseUrl) {
    throw new Error(
      'MIGRATION_DATABASE_URL, SIGNALS_DATABASE_URL, SIGNALS_RO_DATABASE_URL, and DATABASE_URL are required for integration DB',
    );
  }
  return { migrationDatabaseUrl, signalsDatabaseUrl, signalsRoDatabaseUrl, fetchDatabaseUrl };
}

/**
 * OS-level variables a spawned test child (node, npx, tsx) needs to run. Everything else, in particular
 * every application secret loaded from `.env` (METRICS_TOKEN, SEC_USER_AGENT, SLACK_ALERT_WEBHOOK_URL,
 * DB URLs and role passwords), is deliberately NOT forwarded. Compared case-insensitively (Windows `Path`).
 */
const CHILD_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  'path',
  'pathext',
  'systemroot',
  'windir',
  'comspec',
  'temp',
  'tmp',
  'tmpdir',
  'home',
  'userprofile',
  'appdata',
  'localappdata',
  'programdata',
  'programfiles',
  'programfiles(x86)',
  'lang',
  'lc_all',
]);

/**
 * Environment for a child process spawned by a test: the allowlisted OS variables from `env`, plus the
 * explicitly named `extra` variables (entries with an undefined value are omitted). Replaces
 * `{ ...process.env, ... }`, which handed every `.env` secret to the child. Test-only use; kept in this
 * file because `src/config.ts` is the only place that reads `process.env`.
 */
export function buildChildProcessEnv(
  extra: Record<string, string | undefined> = {},
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && CHILD_ENV_ALLOWLIST.has(key.toLowerCase())) {
      out[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

export function loadMigrationConfig(env: NodeJS.ProcessEnv = process.env): MigrationConfig {
  const migrationDatabaseUrl = env['MIGRATION_DATABASE_URL']?.trim();
  if (!migrationDatabaseUrl) {
    throw new Error('MIGRATION_DATABASE_URL environment variable is required');
  }
  return {
    migrationDatabaseUrl,
    fetchDbUser: validatePgIdentifier(env['FETCH_DB_USER'], 'fetch_app', 'FETCH_DB_USER'),
    fetchDbPassword: env['FETCH_DB_PASSWORD']?.trim() || null,
    signalsDbUser: validatePgIdentifier(env['SIGNALS_DB_USER'], 'signals_app', 'SIGNALS_DB_USER'),
    signalsDbPassword: env['SIGNALS_DB_PASSWORD']?.trim() || null,
    signalsRoDbUser: validatePgIdentifier(env['SIGNALS_RO_DB_USER'], 'signals_ro', 'SIGNALS_RO_DB_USER'),
    signalsRoDbPassword: env['SIGNALS_RO_DB_PASSWORD']?.trim() || null,
    postgresDb: validatePgIdentifier(env['POSTGRES_DB'], 'fetch_service', 'POSTGRES_DB'),
    signalsRoStatementTimeoutMs: parsePositiveInt(
      env['SIGNALS_RO_STATEMENT_TIMEOUT_MS'],
      CONFIG_DEFAULTS.signalsRoStatementTimeoutMs,
      'SIGNALS_RO_STATEMENT_TIMEOUT_MS',
    ),
  };
}

function loadLimits(env: NodeJS.ProcessEnv): ConfigLimits {
  const D = CONFIG_DEFAULTS;
  const i = (name: string, fallback: number, min = 1, max?: number): number =>
    parseBoundedInt(env[name], fallback, name, min, max);

  // Existing variables keep their original (lenient) parsers so current deployments behave the same.
  const defaultTimeoutMs = parsePositiveInt(env['FETCH_DEFAULT_TIMEOUT_MS'], D.defaultTimeoutMs, 'FETCH_DEFAULT_TIMEOUT_MS');
  const renderDefaultTimeoutMs = parsePositiveInt(env['FETCH_RENDER_TIMEOUT_MS'], D.renderDefaultTimeoutMs, 'FETCH_RENDER_TIMEOUT_MS');
  const maxTimeoutMs = parsePositiveInt(env['FETCH_MAX_TIMEOUT_MS'], D.maxTimeoutMs, 'FETCH_MAX_TIMEOUT_MS');
  const defaultMaxBytes = parsePositiveInt(env['FETCH_DEFAULT_MAX_BYTES'], D.defaultMaxBytes, 'FETCH_DEFAULT_MAX_BYTES');
  const maxDecompressedBytes = parsePositiveInt(env['FETCH_MAX_DECOMPRESSED_BYTES'], D.maxDecompressedBytes, 'FETCH_MAX_DECOMPRESSED_BYTES');

  const limits: ConfigLimits = {
    defaultTimeoutMs,
    renderDefaultTimeoutMs,
    maxTimeoutMs,
    defaultMaxBytes,
    maxDecompressedBytes,
    fetchMaxRedirects: i('FETCH_MAX_REDIRECTS', D.fetchMaxRedirects, 0, SAFETY_BOUNDS.maxRedirectsCeiling),
    proxyIdleTimeoutMs: i('PROXY_IDLE_TIMEOUT_MS', D.proxyIdleTimeoutMs),
    maxTextBytes: i('FETCH_MAX_TEXT_BYTES', D.maxTextBytes),
    snapshotMaxTextBytes: i('SNAPSHOT_MAX_TEXT_BYTES', D.snapshotMaxTextBytes),
    snapshotMaxRawHtmlBytes: i('SNAPSHOT_MAX_RAW_HTML_BYTES', D.snapshotMaxRawHtmlBytes),
    httpBodyLimitBytes: i('HTTP_BODY_LIMIT_BYTES', D.httpBodyLimitBytes),

    domainMinIntervalMs: parsePositiveInt(env['DOMAIN_MIN_INTERVAL_MS'], D.domainMinIntervalMs, 'DOMAIN_MIN_INTERVAL_MS'),
    domainMaxSleepMs: i('DOMAIN_MAX_SLEEP_MS', D.domainMaxSleepMs),
    robotsCacheTtlMs: parsePositiveInt(env['ROBOTS_CACHE_TTL_MS'], D.robotsCacheTtlMs, 'ROBOTS_CACHE_TTL_MS'),
    robotsNegativeCacheTtlMs: i('ROBOTS_NEGATIVE_CACHE_TTL_MS', D.robotsNegativeCacheTtlMs),
    robotsFetchTimeoutMs: i('ROBOTS_FETCH_TIMEOUT_MS', D.robotsFetchTimeoutMs),
    // Safe direction only: these caps can be raised (more polite) but never lowered below today's value.
    crawlDelayCapMs: i('ROBOTS_CRAWL_DELAY_CAP_MS', D.crawlDelayCapMs, SAFETY_BOUNDS.crawlDelayCapMsFloor),
    retryAfterCapMs: i('RETRY_AFTER_CAP_MS', D.retryAfterCapMs, SAFETY_BOUNDS.retryAfterCapMsFloor),
    browserMaxConcurrent: parsePositiveInt(env['BROWSER_MAX_CONCURRENT'], D.browserMaxConcurrent, 'BROWSER_MAX_CONCURRENT'),
    browserMaxQueue: parsePositiveInt(env['BROWSER_MAX_QUEUE'], D.browserMaxQueue, 'BROWSER_MAX_QUEUE'),
    browserRecyclePages: parsePositiveInt(env['BROWSER_RECYCLE_PAGES'], D.browserRecyclePages, 'BROWSER_RECYCLE_PAGES'),
    browserRecycleMinutes: parsePositiveInt(env['BROWSER_RECYCLE_MINUTES'], D.browserRecycleMinutes, 'BROWSER_RECYCLE_MINUTES'),
    browserBusyRetryAfterSeconds: i('BROWSER_BUSY_RETRY_AFTER_SECONDS', D.browserBusyRetryAfterSeconds),
    browserViewportWidth: i('BROWSER_VIEWPORT_WIDTH', D.browserViewportWidth, 320, 3840),
    browserViewportHeight: i('BROWSER_VIEWPORT_HEIGHT', D.browserViewportHeight, 240, 2160),
    screenshotMaxHeightPx: i('SCREENSHOT_MAX_HEIGHT_PX', D.screenshotMaxHeightPx, 240, 32_000),
    screenshotWebpQuality: i('SCREENSHOT_WEBP_QUALITY', D.screenshotWebpQuality, 1, 100),
    shotsMaxBytes: parsePositiveInt(env['SHOTS_MAX_BYTES'], D.shotsMaxBytes, 'SHOTS_MAX_BYTES'),
    autoShellMinTextChars: i('FETCH_AUTO_SHELL_MIN_TEXT_CHARS', D.autoShellMinTextChars),
    autoShellMarkerTextChars: i('FETCH_AUTO_SHELL_MARKER_TEXT_CHARS', D.autoShellMarkerTextChars),
    diffMaxLcsLines: i('DIFF_MAX_LCS_LINES', D.diffMaxLcsLines, 10),

    retentionFetchLogsDays: i('RETENTION_FETCH_LOGS_DAYS', D.retentionFetchLogsDays),
    retentionSnapshotMaxDays: i('RETENTION_SNAPSHOT_MAX_DAYS', D.retentionSnapshotMaxDays),
    retentionSnapshotsPerKey: i('RETENTION_SNAPSHOTS_PER_KEY', D.retentionSnapshotsPerKey),
    retentionRateWindowHours: i('RETENTION_RATE_WINDOW_HOURS', D.retentionRateWindowHours),
    retentionScreenshotDays: i('RETENTION_SCREENSHOT_DAYS', D.retentionScreenshotDays),
    retentionRawHtmlDays: i('RETENTION_RAW_HTML_DAYS', D.retentionRawHtmlDays),

    tokenDefaultRpm: i('TOKEN_DEFAULT_RPM', D.tokenDefaultRpm),
    tokenDefaultRenderBudget: i('TOKEN_DEFAULT_RENDER_BUDGET', D.tokenDefaultRenderBudget, 0),
    tokenDefaultMaxBytes: i('TOKEN_DEFAULT_MAX_BYTES', D.tokenDefaultMaxBytes),

    dbPoolMax: i('DB_POOL_MAX', D.dbPoolMax, 1, 200),
    dbIdleTimeoutMs: i('DB_IDLE_TIMEOUT_MS', D.dbIdleTimeoutMs),
    dbConnectTimeoutMs: i('DB_CONNECT_TIMEOUT_MS', D.dbConnectTimeoutMs),
    signalsRoStatementTimeoutMs: i('SIGNALS_RO_STATEMENT_TIMEOUT_MS', D.signalsRoStatementTimeoutMs),

    // SEC rate: default 3 req/s, hard ceiling 10 req/s (SEC's published limit); above the ceiling fails startup.
    secMaxRps: parseRatio(env['SEC_MAX_RPS'], D.secMaxRps, 'SEC_MAX_RPS', SEC_RATE_CEILING_RPS),
    secRequestTimeoutMs: i('SEC_REQUEST_TIMEOUT_MS', D.secRequestTimeoutMs),
    secConnectTimeoutMs: i('SEC_CONNECT_TIMEOUT_MS', D.secConnectTimeoutMs),
    secMaxRedirects: i('SEC_MAX_REDIRECTS', D.secMaxRedirects, 0, 10),
    secMaxRetries: i('SEC_MAX_RETRIES', D.secMaxRetries, 0, 10),
    secBackoffBaseMs: i('SEC_BACKOFF_BASE_MS', D.secBackoffBaseMs),
    // Safe direction only: the pause can be longer than 10 minutes, never shorter.
    secPauseOnBlockMs: i('SEC_PAUSE_ON_BLOCK_MS', D.secPauseOnBlockMs, SAFETY_BOUNDS.secPauseOnBlockMsFloor),
    // Safe direction only: abort after 1 to 3 consecutive 403s, never more.
    secAbortConsecutive403: i('SEC_ABORT_CONSECUTIVE_403', D.secAbortConsecutive403, 1, SAFETY_BOUNDS.secAbortConsecutive403Ceiling),
    formDMaxBytes: i('P32_FORM_D_MAX_BYTES', D.formDMaxBytes),

    p32PermanentFailureMaxAttempts: i('P32_PERMANENT_FAILURE_MAX_ATTEMPTS', D.p32PermanentFailureMaxAttempts, 1, 100),
    p32ReconcileMaxDeleteRatio: parseRatio(env['P32_RECONCILE_MAX_DELETE_RATIO'], D.p32ReconcileMaxDeleteRatio, 'P32_RECONCILE_MAX_DELETE_RATIO', 1),
    p32BackfillMaxDays: i('P32_BACKFILL_MAX_DAYS', D.p32BackfillMaxDays, 1, 3660),
    p32CollectDefaultMaxRequests: i('P32_COLLECT_DEFAULT_MAX_REQUESTS', D.p32CollectDefaultMaxRequests),
    p32SchedulerDailyHourUtc: parseUtcHour(env['P32_SCHEDULER_DAILY_HOUR_UTC'], D.p32SchedulerDailyHourUtc, 'P32_SCHEDULER_DAILY_HOUR_UTC'),
    p32SchedulerWeeklyHourUtc: parseUtcHour(env['P32_SCHEDULER_WEEKLY_HOUR_UTC'], D.p32SchedulerWeeklyHourUtc, 'P32_SCHEDULER_WEEKLY_HOUR_UTC'),
    p32SchedulerWeeklyDayUtc: i('P32_SCHEDULER_WEEKLY_DAY_UTC', D.p32SchedulerWeeklyDayUtc, 0, 6),
    p32SchedulerTickMs: i('P32_SCHEDULER_TICK_MS', D.p32SchedulerTickMs, 1_000),
    p32SchedulerDailyWindowDays: i('P32_SCHEDULER_DAILY_WINDOW_DAYS', D.p32SchedulerDailyWindowDays, 1, 31),
    p32SchedulerWeeklyWindowDays: i('P32_SCHEDULER_WEEKLY_WINDOW_DAYS', D.p32SchedulerWeeklyWindowDays, 1, 31),
    p32SchedulerCatchupMaxAgeHours: i('P32_SCHEDULER_CATCHUP_MAX_AGE_HOURS', D.p32SchedulerCatchupMaxAgeHours),
    // Safe direction only: never start a daily run sooner than 6 hours after the last attempt.
    p32SchedulerMinAttemptSpacingHours: i('P32_SCHEDULER_MIN_ATTEMPT_SPACING_HOURS', D.p32SchedulerMinAttemptSpacingHours, SAFETY_BOUNDS.schedulerMinAttemptSpacingHoursFloor),
    p32StaleAlertHours: i('P32_STALE_ALERT_HOURS', D.p32StaleAlertHours),
    p32AlertFailureRatio: parseRatio(env['P32_ALERT_FAILURE_RATIO'], D.p32AlertFailureRatio, 'P32_ALERT_FAILURE_RATIO', 1),
    slackAlertTimeoutMs: i('SLACK_ALERT_TIMEOUT_MS', D.slackAlertTimeoutMs),

    p32DomainVerifyLimitIssuers: i('P32_DOMAIN_VERIFY_LIMIT_ISSUERS', D.p32DomainVerifyLimitIssuers),
    p32DomainVerifyMaxSecRequests: i('P32_DOMAIN_VERIFY_MAX_SEC_REQUESTS', D.p32DomainVerifyMaxSecRequests),
    p32DomainVerifyMaxFetchCalls: i('P32_DOMAIN_VERIFY_MAX_FETCH_CALLS', D.p32DomainVerifyMaxFetchCalls),
    p32DomainVerifyMaxConsecutiveNetworkFailures: i('P32_DOMAIN_VERIFY_MAX_CONSECUTIVE_NETWORK_FAILURES', D.p32DomainVerifyMaxConsecutiveNetworkFailures),
    p32DomainVerifyTlds: parseList(env['P32_DOMAIN_VERIFY_TLDS'], D.p32DomainVerifyTlds, 'P32_DOMAIN_VERIFY_TLDS', (e) => TLD_RE.test(e), (e) => e.toLowerCase()),
    p32TechIndustryGroups: parseList(env['P32_TECH_INDUSTRY_GROUPS'], D.p32TechIndustryGroups, 'P32_TECH_INDUSTRY_GROUPS', (e) => GROUP_RE.test(e)),
    p32ParkedDomains: parseList(env['P32_PARKED_DOMAINS'], D.p32ParkedDomains, 'P32_PARKED_DOMAINS', (e) => HOSTNAME_RE.test(e), (e) => e.toLowerCase()),
    p32ForSalePatterns: parseList(env['P32_FOR_SALE_PATTERNS'], D.p32ForSalePatterns, 'P32_FOR_SALE_PATTERNS', (e) => PHRASE_RE.test(e), (e) => e.toLowerCase()),
    p32PlaceholderPatterns: parseList(env['P32_PLACEHOLDER_PATTERNS'], D.p32PlaceholderPatterns, 'P32_PLACEHOLDER_PATTERNS', (e) => PHRASE_RE.test(e), (e) => e.toLowerCase()),

    p32VehicleNameKeywords: parseList(env['P32_VEHICLE_NAME_KEYWORDS'], D.p32VehicleNameKeywords, 'P32_VEHICLE_NAME_KEYWORDS', (e) => KEYWORD_RE.test(e), (e) => e.toLowerCase()),
    p32VehicleExemptions: parseList(env['P32_VEHICLE_EXEMPTIONS'], D.p32VehicleExemptions, 'P32_VEHICLE_EXEMPTIONS', (e) => EXEMPTION_RE.test(e), (e) => e.toLowerCase()),
    p32VehicleIndustryKeywords: parseList(env['P32_VEHICLE_INDUSTRY_KEYWORDS'], D.p32VehicleIndustryKeywords, 'P32_VEHICLE_INDUSTRY_KEYWORDS', (e) => KEYWORD_RE.test(e), (e) => e.toLowerCase()),

    p32ApiMaxLimit: i('P32_API_MAX_LIMIT', D.p32ApiMaxLimit, 1, 10_000),
    p32ApiCsvMaxRows: i('P32_API_CSV_MAX_ROWS', D.p32ApiCsvMaxRows, 1, 100_000),
    p32StatusRecentRuns: i('P32_STATUS_RECENT_RUNS', D.p32StatusRecentRuns, 1, 1_000),
    p32StatusRecentFailures: i('P32_STATUS_RECENT_FAILURES', D.p32StatusRecentFailures, 1, 1_000),
    p32PrecisionSampleSize: i('P32_PRECISION_SAMPLE_SIZE', D.p32PrecisionSampleSize, 1, 1_000),

    p32RelatedPersonRetentionDays: i('P32_RELATED_PERSON_RETENTION_DAYS', D.p32RelatedPersonRetentionDays),
  };

  validateCrossChecks(limits);
  return limits;
}

/** Cross-value checks. Messages name the settings involved and never contain configured values. */
function validateCrossChecks(l: ConfigLimits): void {
  if (l.defaultTimeoutMs > l.maxTimeoutMs) {
    throw new Error('FETCH_DEFAULT_TIMEOUT_MS must not exceed FETCH_MAX_TIMEOUT_MS');
  }
  if (l.renderDefaultTimeoutMs > l.maxTimeoutMs) {
    throw new Error('FETCH_RENDER_TIMEOUT_MS must not exceed FETCH_MAX_TIMEOUT_MS');
  }
  if (l.defaultMaxBytes > l.maxDecompressedBytes) {
    throw new Error('FETCH_DEFAULT_MAX_BYTES must not exceed FETCH_MAX_DECOMPRESSED_BYTES');
  }
  if (l.autoShellMarkerTextChars > l.autoShellMinTextChars) {
    throw new Error('FETCH_AUTO_SHELL_MARKER_TEXT_CHARS must not exceed FETCH_AUTO_SHELL_MIN_TEXT_CHARS');
  }
  if (l.screenshotMaxHeightPx < l.browserViewportHeight) {
    throw new Error('SCREENSHOT_MAX_HEIGHT_PX must be at least BROWSER_VIEWPORT_HEIGHT');
  }
  if (l.p32StaleAlertHours <= l.p32SchedulerCatchupMaxAgeHours) {
    throw new Error('P32_STALE_ALERT_HOURS must be greater than P32_SCHEDULER_CATCHUP_MAX_AGE_HOURS');
  }
  if (l.p32SchedulerWeeklyWindowDays < l.p32SchedulerDailyWindowDays) {
    throw new Error('P32_SCHEDULER_WEEKLY_WINDOW_DAYS must be at least P32_SCHEDULER_DAILY_WINDOW_DAYS');
  }
  if (l.p32ApiCsvMaxRows < l.p32ApiMaxLimit) {
    throw new Error('P32_API_CSV_MAX_ROWS must be at least P32_API_MAX_LIMIT');
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = env['DATABASE_URL']?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required');
  }

  const botInfoUrl = env['BOT_INFO_URL']?.trim() || 'https://example.com/bot';
  const limits = loadLimits(env);

  return {
    port: parsePositiveInt(env['PORT'], 3000, 'PORT'),
    host: env['HOST']?.trim() || '0.0.0.0',
    logLevel: env['LOG_LEVEL']?.trim() || 'info',
    databaseUrl,
    signalsDatabaseUrl: env['SIGNALS_DATABASE_URL']?.trim() || null,
    signalsRoDatabaseUrl: env['SIGNALS_RO_DATABASE_URL']?.trim() || null,
    botInfoUrl,
    userAgent: `NamekartFetch/1.0 (+${botInfoUrl})`,
    secUserAgent: env['SEC_USER_AGENT']?.trim() || null,
    shotsDir: env['SHOTS_DIR']?.trim() || '/data/shots',
    metricsToken: env['METRICS_TOKEN']?.trim() || null,
    p32SchedulerEnabled: env['P32_SCHEDULER_ENABLED']?.trim().toLowerCase() === 'true',
    p32Environment: (() => {
      const envLabel = env['P32_ENVIRONMENT']?.trim() || 'dev';
      if (!/^[A-Za-z0-9._-]{1,32}$/.test(envLabel)) {
        throw new Error('P32_ENVIRONMENT must match [A-Za-z0-9._-]{1,32}');
      }
      return envLabel;
    })(),
    slackAlertWebhookUrl: validateSlackWebhookUrl(env['SLACK_ALERT_WEBHOOK_URL']),
    ...limits,
  };
}
