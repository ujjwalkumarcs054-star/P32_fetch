import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig, type AppConfig } from './config.js';
import { BrowserPool, type BrowserPoolTestHooks } from './fetch/browser-pool.js';
import {
  createMemoryUsageLimiter,
  createPgUsageLimiter,
  DomainRateLimiter,
  type UsageLimiter,
} from './fetch/rate-limit.js';
import { RobotsChecker } from './fetch/robots.js';
import { registerFetchRoutes } from './fetch/routes.js';
import { registerP32Routes } from './p32/routes.js';
import { safeFetchStatic, type SafeFetchTestHooks } from './fetch/safe-fetch.js';
import {
  createMemorySnapshotStore,
  createPgSnapshotStore,
  type SnapshotStore,
} from './fetch/storage.js';
import {
  createPgTokenStore,
  verifyStaticBearerToken,
  type TokenStore,
} from './shared/auth.js';
import { createPool, healthCheckDb, verifyLatestMigration } from './shared/db.js';
import { MetricsRegistry } from './shared/metrics.js';
import { sanitizeErrorMessage } from './shared/sanitize.js';

export interface BuildServerOptions {
  config: AppConfig;
  pool: Pool | null;
  signalsRoPool?: Pool | null;
  tokenStore?: TokenStore;
  healthCheck?: () => Promise<boolean>;
  testHooks?: SafeFetchTestHooks;
  browserTestHooks?: BrowserPoolTestHooks;
  browserPool?: BrowserPool;
  robotsChecker?: RobotsChecker;
  rateLimiter?: DomainRateLimiter;
  usageLimiter?: UsageLimiter;
  snapshotStore?: SnapshotStore;
  metrics?: MetricsRegistry;
}

export async function buildServer(options: BuildServerOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: options.config.logLevel,
      // Never log caller bearer tokens, cookies, or proxy credentials
      redact: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["proxy-authorization"]',
      ],
    },
  });

  const tokenStore =
    options.tokenStore ??
    (options.pool ? createPgTokenStore(options.pool) : { listActiveTokens: async () => [] });

  const checkDb =
    options.healthCheck ??
    (options.pool ? () => healthCheckDb(options.pool!) : async () => true);

  const robotsChecker =
    options.robotsChecker ??
    new RobotsChecker({
      userAgent: options.config.userAgent,
      positiveTtlMs: options.config.robotsCacheTtlMs,
      ...(options.testHooks ? { testHooks: options.testHooks } : {}),
    });

  const rateLimiter =
    options.rateLimiter ??
    new DomainRateLimiter({
      minIntervalMs: options.config.domainMinIntervalMs,
      maxSleepMs: 2_000,
    });

  const usageLimiter =
    options.usageLimiter ??
    (options.pool ? createPgUsageLimiter(options.pool) : createMemoryUsageLimiter());

  const snapshotStore =
    options.snapshotStore ??
    (options.pool ? createPgSnapshotStore(options.pool) : createMemorySnapshotStore());

  const metrics = options.metrics ?? new MetricsRegistry();

  const ownsBrowserPool = !options.browserPool;
  const browserPool =
    options.browserPool ??
    new BrowserPool({
      maxConcurrent: options.config.browserMaxConcurrent,
      maxQueue: options.config.browserMaxQueue,
      defaultRenderTimeoutMs: options.config.renderDefaultTimeoutMs,
      maxRenderTimeoutMs: options.config.maxTimeoutMs,
      recyclePages: options.config.browserRecyclePages,
      recycleMs: options.config.browserRecycleMinutes * 60 * 1000,
      robotsChecker,
      ...(options.browserTestHooks ? { testHooks: options.browserTestHooks } : {}),
    });

  if (ownsBrowserPool) {
    app.addHook('onClose', async () => {
      await browserPool.close();
    });
  }

  app.get('/healthz', async (_request, reply) => {
    const dbOk = await checkDb();
    if (!dbOk) {
      return reply.code(503).send({ ok: false, db: 'unreachable' });
    }
    return reply.code(200).send({ ok: true, db: 'ok' });
  });

  app.get('/metrics', async (request, reply) => {
    if (!verifyStaticBearerToken(options.config.metricsToken, request.headers.authorization)) {
      return reply.code(401).send({
        error: 'unauthorized',
        message: 'Valid Bearer token required',
      });
    }
    return reply
      .code(200)
      .type('text/plain; version=0.0.4; charset=utf-8')
      .send(metrics.renderPrometheus(browserPool.getStats()));
  });

  await registerFetchRoutes(app, {
    config: options.config,
    pool: options.pool,
    tokenStore,
    browserPool,
    robotsChecker,
    rateLimiter,
    usageLimiter,
    metrics,
    snapshotStore,
    ...(options.testHooks ? { testHooks: options.testHooks } : {}),
  });

  await registerP32Routes(app, {
    tokenStore,
    signalsRoPool: options.signalsRoPool ?? null,
    usageLimiter,
  });

  return app;
}

async function start(): Promise<void> {
  const config = loadConfig();
  if (!config.metricsToken) {
    throw new Error('METRICS_TOKEN environment variable is required');
  }
  const pool = createPool(config.databaseUrl);
  const signalsRoPool = config.signalsRoDatabaseUrl
    ? createPool(config.signalsRoDatabaseUrl)
    : null;

  try {
    await verifyLatestMigration(pool);
  } catch (err) {
    await pool.end().catch(() => undefined);
    await signalsRoPool?.end().catch(() => undefined);
    throw err;
  }

  const app = await buildServer({ config, pool, signalsRoPool });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down fetch-service');
    await app.close();
    await pool.end();
    await signalsRoPool?.end();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  start().catch((err) => {
    console.error('Failed to start server:', sanitizeErrorMessage(err));
    process.exit(1);
  });
}
