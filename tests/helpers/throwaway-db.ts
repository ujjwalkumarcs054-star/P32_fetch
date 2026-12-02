import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { loadTestDbUrls } from '../../src/config.js';
import {
  createPool,
  ensureRuntimeRolesAndSchemas,
  grantRuntimeSchemaPrivileges,
  runMigrations,
} from '../../src/shared/db.js';
import { sanitizeErrorMessage } from '../../src/shared/sanitize.js';

export interface ThrowawayTestDb {
  dbName: string;
  migrationUrl: string;
  signalsUrl: string;
  signalsRoUrl: string;
  fetchUrl: string;
  signalsPool: Pool;
  signalsRoPool: Pool;
  fetchPool: Pool;
  drop: () => Promise<void>;
}

function replaceDbHostForHostRunner(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  // Allow host-side tests/demo to connect to Compose postgres port bound on 127.0.0.1:15432 via docker-compose.dev.yml
  if (parsed.hostname === 'postgres' && !fs.existsSync('/.dockerenv')) {
    parsed.hostname = '127.0.0.1';
    parsed.port = '15432';
  }
  return parsed.toString();
}

function withDatabaseName(rawUrl: string, dbName: string): string {
  const parsed = new URL(rawUrl);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

export async function createThrowawayTestDb(opts?: {
  log?: (line: string) => void;
}): Promise<ThrowawayTestDb> {
  const urls = loadTestDbUrls();
  const adminBaseUrl = replaceDbHostForHostRunner(urls.migrationDatabaseUrl);
  const dbName = `fetch_test_${crypto.randomBytes(4).toString('hex')}`;
  const adminPool = createPool(adminBaseUrl);

  const log = opts?.log ?? ((line: string) => console.log(line));
  log(`[test-db] CREATE DATABASE ${dbName}`);

  try {
    await adminPool.query(`CREATE DATABASE "${dbName}"`);
  } catch (err) {
    await adminPool.end().catch(() => undefined);
    throw new Error(`Failed creating throwaway database: ${sanitizeErrorMessage(err)}`);
  }

  const migUrl = withDatabaseName(adminBaseUrl, dbName);
  const signalsUrl = withDatabaseName(replaceDbHostForHostRunner(urls.signalsDatabaseUrl), dbName);
  const signalsRoUrl = withDatabaseName(replaceDbHostForHostRunner(urls.signalsRoDatabaseUrl), dbName);
  const fetchUrl = withDatabaseName(replaceDbHostForHostRunner(urls.fetchDatabaseUrl), dbName);
  const migPool = createPool(migUrl);

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidateSrc = path.resolve(__dirname, '../../migrations');
  const candidateDist = path.resolve(__dirname, '../../../migrations');
  const migrationsDir = fs.existsSync(candidateSrc) ? candidateSrc : candidateDist;

  try {
    const fetchUser = new URL(fetchUrl).username || 'fetch_app';
    const signalsUser = new URL(signalsUrl).username || 'signals_app';
    const signalsRoUser = new URL(signalsRoUrl).username || 'signals_ro';

    await ensureRuntimeRolesAndSchemas(migPool, {
      fetchDbUser: fetchUser,
      fetchDbPassword: null,
      signalsDbUser: signalsUser,
      signalsDbPassword: null,
      signalsRoDbUser: signalsRoUser,
      signalsRoDbPassword: null,
      postgresDb: dbName,
    });
    await runMigrations(migPool, migrationsDir);
    await grantRuntimeSchemaPrivileges(migPool, {
      fetchDbUser: fetchUser,
      signalsDbUser: signalsUser,
      signalsRoDbUser: signalsRoUser,
    });
  } catch (err) {
    await migPool.end().catch(() => undefined);
    await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => undefined);
    await adminPool.end().catch(() => undefined);
    throw err;
  }
  await migPool.end();

  const signalsPool = createPool(signalsUrl);
  const signalsRoPool = createPool(signalsRoUrl);
  const fetchPool = createPool(fetchUrl);

  return {
    dbName,
    migrationUrl: migUrl,
    signalsUrl,
    signalsRoUrl,
    fetchUrl,
    signalsPool,
    signalsRoPool,
    fetchPool,
    async drop(): Promise<void> {
      await signalsPool.end().catch(() => undefined);
      await signalsRoPool.end().catch(() => undefined);
      await fetchPool.end().catch(() => undefined);
      try {
        await adminPool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [dbName],
        );
        await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
        log(`[test-db] DROP DATABASE ${dbName}`);
      } finally {
        await adminPool.end().catch(() => undefined);
      }
    },
  };
}
