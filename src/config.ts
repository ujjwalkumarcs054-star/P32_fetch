import fs from 'node:fs';

export const SEC_HARD_MAX_RPS = 3;

export interface AppConfig {
  port: number;
  host: string;
  logLevel: string;
  databaseUrl: string;
  signalsDatabaseUrl?: string | null;
  signalsRoDatabaseUrl?: string | null;
  botInfoUrl: string;
  userAgent: string;
  secUserAgent?: string | null;
  secMaxRps?: number;
  defaultTimeoutMs: number;
  renderDefaultTimeoutMs: number;
  maxTimeoutMs: number;
  defaultMaxBytes: number;
  maxDecompressedBytes: number;
  browserMaxConcurrent: number;
  browserMaxQueue: number;
  browserRecyclePages: number;
  browserRecycleMinutes: number;
  shotsDir: string;
  shotsMaxBytes: number;
  domainMinIntervalMs: number;
  robotsCacheTtlMs: number;
  metricsToken: string | null;
  p32SchedulerEnabled?: boolean;
  p32SchedulerDailyHourUtc?: number;
  p32SchedulerWeeklyHourUtc?: number;
  p32Environment?: string;
  slackAlertWebhookUrl?: string | null;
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
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') {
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
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive number for ${name}`);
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

function parseUtcHour(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 23) {
    throw new Error(`${name} must be an integer UTC hour between 0 and 23`);
  }
  return parsed;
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
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = env['DATABASE_URL']?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required');
  }

  const botInfoUrl = env['BOT_INFO_URL']?.trim() || 'https://example.com/bot';
  const defaultTimeoutMs = parsePositiveInt(
    env['FETCH_DEFAULT_TIMEOUT_MS'],
    10_000,
    'FETCH_DEFAULT_TIMEOUT_MS',
  );
  const renderDefaultTimeoutMs = parsePositiveInt(
    env['FETCH_RENDER_TIMEOUT_MS'],
    20_000,
    'FETCH_RENDER_TIMEOUT_MS',
  );
  const maxTimeoutMs = parsePositiveInt(
    env['FETCH_MAX_TIMEOUT_MS'],
    30_000,
    'FETCH_MAX_TIMEOUT_MS',
  );
  const defaultMaxBytes = parsePositiveInt(
    env['FETCH_DEFAULT_MAX_BYTES'],
    5 * 1024 * 1024,
    'FETCH_DEFAULT_MAX_BYTES',
  );
  const maxDecompressedBytes = parsePositiveInt(
    env['FETCH_MAX_DECOMPRESSED_BYTES'],
    20 * 1024 * 1024,
    'FETCH_MAX_DECOMPRESSED_BYTES',
  );

  const secMaxRps = Math.min(
    SEC_HARD_MAX_RPS,
    parsePositiveNumber(env['SEC_MAX_RPS'], SEC_HARD_MAX_RPS, 'SEC_MAX_RPS'),
  );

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
    secMaxRps,
    defaultTimeoutMs,
    renderDefaultTimeoutMs,
    maxTimeoutMs,
    defaultMaxBytes,
    maxDecompressedBytes,
    browserMaxConcurrent: parsePositiveInt(
      env['BROWSER_MAX_CONCURRENT'],
      2,
      'BROWSER_MAX_CONCURRENT',
    ),
    browserMaxQueue: parsePositiveInt(env['BROWSER_MAX_QUEUE'], 10, 'BROWSER_MAX_QUEUE'),
    browserRecyclePages: parsePositiveInt(
      env['BROWSER_RECYCLE_PAGES'],
      200,
      'BROWSER_RECYCLE_PAGES',
    ),
    browserRecycleMinutes: parsePositiveInt(
      env['BROWSER_RECYCLE_MINUTES'],
      30,
      'BROWSER_RECYCLE_MINUTES',
    ),
    shotsDir: env['SHOTS_DIR']?.trim() || '/data/shots',
    shotsMaxBytes: parsePositiveInt(
      env['SHOTS_MAX_BYTES'],
      5 * 1024 * 1024 * 1024,
      'SHOTS_MAX_BYTES',
    ),
    domainMinIntervalMs: parsePositiveInt(
      env['DOMAIN_MIN_INTERVAL_MS'],
      2_000,
      'DOMAIN_MIN_INTERVAL_MS',
    ),
    robotsCacheTtlMs: parsePositiveInt(
      env['ROBOTS_CACHE_TTL_MS'],
      24 * 60 * 60 * 1000,
      'ROBOTS_CACHE_TTL_MS',
    ),
    metricsToken: env['METRICS_TOKEN']?.trim() || null,
    p32SchedulerEnabled: env['P32_SCHEDULER_ENABLED']?.trim().toLowerCase() === 'true',
    p32SchedulerDailyHourUtc: parseUtcHour(
      env['P32_SCHEDULER_DAILY_HOUR_UTC'],
      6,
      'P32_SCHEDULER_DAILY_HOUR_UTC',
    ),
    p32SchedulerWeeklyHourUtc: parseUtcHour(
      env['P32_SCHEDULER_WEEKLY_HOUR_UTC'],
      7,
      'P32_SCHEDULER_WEEKLY_HOUR_UTC',
    ),
    p32Environment: (() => {
      const envLabel = env['P32_ENVIRONMENT']?.trim() || 'dev';
      if (!/^[A-Za-z0-9._-]{1,32}$/.test(envLabel)) {
        throw new Error('P32_ENVIRONMENT must match [A-Za-z0-9._-]{1,32}');
      }
      return envLabel;
    })(),
    slackAlertWebhookUrl: validateSlackWebhookUrl(env['SLACK_ALERT_WEBHOOK_URL']),
  };
}
