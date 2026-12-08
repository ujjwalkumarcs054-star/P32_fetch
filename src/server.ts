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
import { p32ApiLimitsFromConfig, registerP32Routes } from './p32/routes.js';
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
import { createPool, healthCheckDb, poolLimitsFromConfig, verifyLatestMigration } from './shared/db.js';
import {
  ALLOWED_COLLECTOR_RUN_TYPES,
  ALLOWED_COLLECTOR_STATUSES,
  type CollectorMetricRunType,
  type CollectorMetricsSnapshot,
  type CollectorMetricStatus,
  MetricsRegistry,
} from './shared/metrics.js';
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

async function readCollectorMetricsSnapshot(
  signalsRoPool: Pool | null | undefined,
): Promise<CollectorMetricsSnapshot | undefined> {
  if (!signalsRoPool) {
    return undefined;
  }
  try {
    const latestRes = await signalsRoPool.query<{ status: string }>(
      `SELECT status FROM "signals".collector_status_v ORDER BY ran_at DESC, id DESC LIMIT 1`,
    );
    const latestStatus = latestRes.rows[0]?.status;
    const lastRunOk: 0 | 1 =
      latestStatus === 'ok' || latestStatus === 'skipped_404' ? 1 : 0;

    const lastSuccessRes = await signalsRoPool.query<{ ts_sec: string }>(
      `SELECT COALESCE(FLOOR(EXTRACT(EPOCH FROM MAX(ran_at))), 0)::bigint::text AS ts_sec
       FROM "signals".collector_status_v
       WHERE status IN ('ok', 'skipped_404')`,
    );
    const lastSuccessTimestampSeconds = Number.parseInt(
      lastSuccessRes.rows[0]?.ts_sec ?? '0',
      10,
    );

    const groupedRes = await signalsRoPool.query<{
      run_type: string;
      status: string;
      cnt: string;
    }>(
      `SELECT run_type, status, COUNT(*)::bigint::text AS cnt
       FROM "signals".collector_status_v
       GROUP BY run_type, status`,
    );
    const runTypeAllow = new Set<string>(ALLOWED_COLLECTOR_RUN_TYPES);
    const statusAllow = new Set<string>(ALLOWED_COLLECTOR_STATUSES);
    const runsByTypeAndStatus: CollectorMetricsSnapshot['runsByTypeAndStatus'] = [];
    for (const row of groupedRes.rows) {
      if (runTypeAllow.has(row.run_type) && statusAllow.has(row.status)) {
        runsByTypeAndStatus.push({
          runType: row.run_type as CollectorMetricRunType,
          status: row.status as CollectorMetricStatus,
          count: Number.parseInt(row.cnt, 10) || 0,
        });
      }
    }

    const permRes = await signalsRoPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::bigint::text AS cnt FROM "signals".collector_permanent_failures_v`,
    );
    const permanentFailures = Number.parseInt(permRes.rows[0]?.cnt ?? '0', 10) || 0;

    return {
      lastRunOk,
      lastSuccessTimestampSeconds: Number.isFinite(lastSuccessTimestampSeconds)
        ? lastSuccessTimestampSeconds
        : 0,
      runsByTypeAndStatus,
      permanentFailures,
    };
  } catch (err) {
    console.warn(`Unable to query collector metrics snapshot: ${sanitizeErrorMessage(err)}`);
    return undefined;
  }
}

export async function buildServer(options: BuildServerOptions): Promise<FastifyInstance> {
  const app = Fastify({
    bodyLimit: options.config.httpBodyLimitBytes,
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
      negativeTtlMs: options.config.robotsNegativeCacheTtlMs,
      fetchTimeoutMs: options.config.robotsFetchTimeoutMs,
      crawlDelayCapMs: options.config.crawlDelayCapMs,
      maxRedirects: options.config.fetchMaxRedirects,
      ...(options.testHooks ? { testHooks: options.testHooks } : {}),
    });

  const rateLimiter =
    options.rateLimiter ??
    new DomainRateLimiter({
      minIntervalMs: options.config.domainMinIntervalMs,
      maxSleepMs: options.config.domainMaxSleepMs,
      retryAfterCapMs: options.config.retryAfterCapMs,
    });

  const usageLimiter =
    options.usageLimiter ??
    (options.pool ? createPgUsageLimiter(options.pool) : createMemoryUsageLimiter());

  const snapshotStoreOptions = {
    maxTextBytes: options.config.snapshotMaxTextBytes,
    maxRawHtmlBytes: options.config.snapshotMaxRawHtmlBytes,
    rawHtmlRetentionDays: options.config.retentionRawHtmlDays,
    maxListedSnapshots: options.config.retentionSnapshotsPerKey,
  };
  const snapshotStore =
    options.snapshotStore ??
    (options.pool
      ? createPgSnapshotStore(options.pool, snapshotStoreOptions)
      : createMemorySnapshotStore(snapshotStoreOptions));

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
      defaultMaxBytes: options.config.defaultMaxBytes,
      maxTextBytes: options.config.maxTextBytes,
      busyRetryAfterSeconds: options.config.browserBusyRetryAfterSeconds,
      viewportWidth: options.config.browserViewportWidth,
      viewportHeight: options.config.browserViewportHeight,
      screenshotMaxHeightPx: options.config.screenshotMaxHeightPx,
      screenshotWebpQuality: options.config.screenshotWebpQuality,
      proxyIdleTimeoutMs: options.config.proxyIdleTimeoutMs,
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
    const collectorSnapshot = await readCollectorMetricsSnapshot(options.signalsRoPool);
    return reply
      .code(200)
      .type('text/plain; version=0.0.4; charset=utf-8')
      .send(metrics.renderPrometheus(browserPool.getStats(), collectorSnapshot));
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
    limits: p32ApiLimitsFromConfig(options.config),
  });

  return app;
}

async function start(): Promise<void> {
  const config = loadConfig();
  if (!config.metricsToken) {
    throw new Error('METRICS_TOKEN environment variable is required');
  }
  const poolOptions = poolLimitsFromConfig(config);
  const pool = createPool(config.databaseUrl, poolOptions);
  const signalsRoPool = config.signalsRoDatabaseUrl
    ? createPool(config.signalsRoDatabaseUrl, poolOptions)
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
