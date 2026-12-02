export interface AppConfig {
  port: number;
  host: string;
  logLevel: string;
  databaseUrl: string;
  botInfoUrl: string;
  userAgent: string;
  defaultTimeoutMs: number;
  renderDefaultTimeoutMs: number;
  maxTimeoutMs: number;
  defaultMaxBytes: number;
  maxDecompressedBytes: number;
  browserMaxConcurrent: number;
  browserMaxQueue: number;
  browserRecyclePages: number;
  browserRecycleMinutes: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid positive integer for ${name}: ${raw}`);
  }
  return parsed;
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

  return {
    port: parsePositiveInt(env['PORT'], 3000, 'PORT'),
    host: env['HOST']?.trim() || '0.0.0.0',
    logLevel: env['LOG_LEVEL']?.trim() || 'info',
    databaseUrl,
    botInfoUrl,
    userAgent: `NamekartFetch/1.0 (+${botInfoUrl})`,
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
  };
}
