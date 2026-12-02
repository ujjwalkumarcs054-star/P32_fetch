import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig, type AppConfig } from './config.js';
import { createPgTokenStore, type TokenStore } from './shared/auth.js';
import { createPool, healthCheckDb, runMigrations } from './shared/db.js';
import { registerFetchRoutes } from './fetch/routes.js';
import type { SafeFetchTestHooks } from './fetch/safe-fetch.js';

export interface BuildServerOptions {
  config: AppConfig;
  pool: Pool | null;
  tokenStore?: TokenStore;
  healthCheck?: () => Promise<boolean>;
  testHooks?: SafeFetchTestHooks;
}

export async function buildServer(options: BuildServerOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: options.config.logLevel,
      // Never log caller bearer tokens
      redact: ['req.headers.authorization'],
    },
  });

  const tokenStore =
    options.tokenStore ??
    (options.pool ? createPgTokenStore(options.pool) : { listActiveTokens: async () => [] });

  const checkDb =
    options.healthCheck ??
    (options.pool ? () => healthCheckDb(options.pool!) : async () => true);

  app.get('/healthz', async (_request, reply) => {
    const dbOk = await checkDb();
    if (!dbOk) {
      return reply.code(503).send({ ok: false, db: 'unreachable' });
    }
    return reply.code(200).send({ ok: true, db: 'ok' });
  });

  await registerFetchRoutes(app, {
    config: options.config,
    pool: options.pool,
    tokenStore,
    ...(options.testHooks ? { testHooks: options.testHooks } : {}),
  });

  return app;
}

async function start(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidateDist = path.resolve(__dirname, '../../migrations');
  const candidateSrc = path.resolve(__dirname, '../migrations');
  const migrationsDir = fs.existsSync(candidateSrc) ? candidateSrc : candidateDist;

  await runMigrations(pool, migrationsDir);

  const app = await buildServer({ config, pool });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down fetch-service');
    await app.close();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  start().catch((err) => {
    console.error('Failed to start server:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
