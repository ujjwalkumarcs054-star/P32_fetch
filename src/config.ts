export interface AppConfig {
  port: number;
  host: string;
  logLevel: string;
  databaseUrl: string;
  botInfoUrl: string;
  userAgent: string;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  defaultMaxBytes: number;
  maxDecompressedBytes: number;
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
    maxTimeoutMs,
    defaultMaxBytes,
    maxDecompressedBytes,
  };
}
