import fs from 'node:fs/promises';
import path from 'node:path';
import { Client, Pool } from 'pg';
import { CONFIG_DEFAULTS } from '../config.js';

export interface RoleBootstrapOptions {
  fetchDbUser: string;
  fetchDbPassword: string | null;
  signalsDbUser: string;
  signalsDbPassword: string | null;
  signalsRoDbUser: string;
  signalsRoDbPassword: string | null;
  postgresDb: string;
}

function escapeIdent(ident: string): string {
  return Client.prototype.escapeIdentifier(ident);
}

function escapeLit(val: string): string {
  return Client.prototype.escapeLiteral(val);
}

async function ensureSingleRuntimeRole(
  client: { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }> },
  roleName: string,
  password: string | null,
  label: string,
): Promise<void> {
  const roleIdent = escapeIdent(roleName);
  const res = (await client.query(
    'SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = $1',
    [roleName],
  )) as { rows: Array<{ rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean }>; rowCount: number | null };

  if ((res.rowCount ?? 0) === 0) {
    if (!password) {
      throw new Error(`${label} password is required when creating ${roleName} runtime role`);
    }
    await client.query(
      `CREATE ROLE ${roleIdent} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD ${escapeLit(password)}`,
    );
    return;
  }

  const existing = res.rows[0]!;
  const needsAttrReset = existing.rolsuper || existing.rolcreatedb || existing.rolcreaterole;
  if (password) {
    await client.query(
      `ALTER ROLE ${roleIdent} NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD ${escapeLit(password)}`,
    );
  } else if (needsAttrReset) {
    await client.query(`ALTER ROLE ${roleIdent} NOSUPERUSER NOCREATEDB NOCREATEROLE`);
  }
}

export const MAX_CATALOG_RETRY_ATTEMPTS = 5;

async function runWithConcurrentCatalogRetry(
  pool: Pool,
  fn: (client: import('pg').PoolClient) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; attempt <= MAX_CATALOG_RETRY_ATTEMPTS; attempt += 1) {
    const client = await pool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN');
      inTx = true;
      await client.query('SELECT pg_advisory_xact_lock(70329999)');
      await fn(client);
      await client.query('COMMIT');
      inTx = false;
      return;
    } catch (err) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      const pgCode = (err as { code?: string })?.code;
      const msg = err instanceof Error ? err.message : String(err);
      const isConcurrentCatalogUpdate =
        pgCode === 'XX000' || pgCode === '23505' || /tuple concurrently updated/i.test(msg);
      if (isConcurrentCatalogUpdate && attempt < MAX_CATALOG_RETRY_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 25 * attempt));
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

export async function ensureRuntimeRolesAndSchemas(
  pool: Pool,
  opts: RoleBootstrapOptions,
): Promise<void> {
  await runWithConcurrentCatalogRetry(pool, async (client) => {
    const meRes = await client.query<{ current_user: string }>('SELECT current_user');
    const ownerRole = meRes.rows[0]?.current_user;
    if (!ownerRole) {
      throw new Error('Could not resolve current Postgres migration role');
    }
    const ownerIdent = escapeIdent(ownerRole);
    const fetchIdent = escapeIdent(opts.fetchDbUser);
    const signalsIdent = escapeIdent(opts.signalsDbUser);
    const signalsRoIdent = escapeIdent(opts.signalsRoDbUser);
    const dbIdent = escapeIdent(opts.postgresDb);

    await ensureSingleRuntimeRole(client, opts.fetchDbUser, opts.fetchDbPassword, 'FETCH_DB_PASSWORD');
    await ensureSingleRuntimeRole(client, opts.signalsDbUser, opts.signalsDbPassword, 'SIGNALS_DB_PASSWORD');
    await ensureSingleRuntimeRole(client, opts.signalsRoDbUser, opts.signalsRoDbPassword, 'SIGNALS_RO_DB_PASSWORD');

    // Ensure schemas exist and are owned by the migration owner role (not runtime roles).
    await client.query(`CREATE SCHEMA IF NOT EXISTS "fetch" AUTHORIZATION ${ownerIdent}`);
    await client.query(`CREATE SCHEMA IF NOT EXISTS "signals" AUTHORIZATION ${ownerIdent}`);
    await client.query(`ALTER SCHEMA "fetch" OWNER TO ${ownerIdent}`);
    await client.query(`ALTER SCHEMA "signals" OWNER TO ${ownerIdent}`);

    // Transfer ownership of any pre-existing tables/sequences in fetch/signals (e.g. upgraded volume).
    const tablesRes = await client.query<{ schemaname: string; tablename: string }>(
      `SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('fetch', 'signals') AND tableowner <> $1`,
      [ownerRole],
    );
    for (const row of tablesRes.rows) {
      await client.query(
        `ALTER TABLE ${escapeIdent(row.schemaname)}.${escapeIdent(row.tablename)} OWNER TO ${ownerIdent}`,
      );
    }

    const seqsRes = await client.query<{ sequence_schema: string; sequence_name: string }>(
      `SELECT n.nspname AS sequence_schema, c.relname AS sequence_name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_roles r ON r.oid = c.relowner
       WHERE c.relkind = 'S' AND n.nspname IN ('fetch', 'signals') AND r.rolname <> $1`,
      [ownerRole],
    );
    for (const row of seqsRes.rows) {
      await client.query(
        `ALTER SEQUENCE ${escapeIdent(row.sequence_schema)}.${escapeIdent(row.sequence_name)} OWNER TO ${ownerIdent}`,
      );
    }

    // Revoke schema/DB creation rights from runtime roles and PUBLIC.
    await client.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
    await client.query(
      `REVOKE CREATE ON DATABASE ${dbIdent} FROM PUBLIC, ${fetchIdent}, ${signalsIdent}, ${signalsRoIdent}`,
    );
    await client.query(
      `REVOKE CREATE ON SCHEMA "fetch" FROM PUBLIC, ${fetchIdent}, ${signalsIdent}, ${signalsRoIdent}`,
    );
    await client.query(
      `REVOKE CREATE ON SCHEMA "signals" FROM PUBLIC, ${fetchIdent}, ${signalsIdent}, ${signalsRoIdent}`,
    );
    await client.query(`REVOKE ALL ON SCHEMA "signals" FROM ${fetchIdent}`);
    await client.query(`REVOKE ALL ON SCHEMA "fetch" FROM ${signalsIdent}, ${signalsRoIdent}`);
  });
}

export async function grantRuntimeSchemaPrivileges(
  pool: Pool,
  opts: Pick<RoleBootstrapOptions, 'fetchDbUser' | 'signalsDbUser' | 'signalsRoDbUser'> & {
    /** `signals_ro` statement timeout in ms (SIGNALS_RO_STATEMENT_TIMEOUT_MS); defaults to the config default. */
    signalsRoStatementTimeoutMs?: number;
  },
): Promise<void> {
  const statementTimeoutMs = Math.trunc(
    opts.signalsRoStatementTimeoutMs ?? CONFIG_DEFAULTS.signalsRoStatementTimeoutMs,
  );
  if (!Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs <= 0) {
    throw new Error('signalsRoStatementTimeoutMs must be a positive integer');
  }
  await runWithConcurrentCatalogRetry(pool, async (client) => {
    const dbRes = await client.query<{ db: string }>('SELECT current_database() AS db');
    const currentDb = dbRes.rows[0]?.db;
    if (!currentDb) {
      throw new Error('Could not resolve current Postgres database name');
    }
    const dbIdent = escapeIdent(currentDb);
    const fetchIdent = escapeIdent(opts.fetchDbUser);
    const signalsIdent = escapeIdent(opts.signalsDbUser);
    const signalsRoIdent = escapeIdent(opts.signalsRoDbUser);

    await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA "signals" FROM ${fetchIdent}`);
    await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA "signals" FROM ${fetchIdent}`);
    await client.query(`REVOKE ALL ON SCHEMA "signals" FROM ${fetchIdent}`);

    await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA "fetch" FROM ${signalsIdent}, ${signalsRoIdent}`);
    await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA "fetch" FROM ${signalsIdent}, ${signalsRoIdent}`);
    await client.query(`REVOKE ALL ON SCHEMA "fetch" FROM ${signalsIdent}, ${signalsRoIdent}`);

    await client.query(`GRANT USAGE ON SCHEMA "fetch" TO ${fetchIdent}`);
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "fetch" TO ${fetchIdent}`,
    );
    await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "fetch" TO ${fetchIdent}`);
    await client.query(`ALTER ROLE ${fetchIdent} IN DATABASE ${dbIdent} SET search_path = "fetch"`);

    await client.query(`GRANT USAGE ON SCHEMA "signals" TO ${signalsIdent}`);
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "signals" TO ${signalsIdent}`,
    );
    await client.query(
      `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "signals" TO ${signalsIdent}`,
    );

    const secRateTable = await client.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = 'signals' AND table_name = 'sec_rate_limit_state'`,
    );
    if ((secRateTable.rowCount ?? 0) > 0) {
      await client.query(
        `REVOKE ALL ON TABLE "signals".sec_rate_limit_state FROM PUBLIC, ${fetchIdent}, ${signalsIdent}, ${signalsRoIdent}`,
      );
      await client.query(
        `GRANT SELECT, UPDATE ON TABLE "signals".sec_rate_limit_state TO ${signalsIdent}`,
      );
    }

    await client.query(`ALTER ROLE ${signalsIdent} IN DATABASE ${dbIdent} SET search_path = "signals"`);

    // Strictly read-only privileges for signals_ro on safe public views ONLY.
    await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA "signals" FROM ${signalsRoIdent}`);
    await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA "signals" FROM ${signalsRoIdent}`);
    await client.query(`GRANT USAGE ON SCHEMA "signals" TO ${signalsRoIdent}`);
    for (const viewName of [
      'funding_rounds_v',
      'funding_events_public_v',
      'collector_status_v',
      'collector_permanent_failures_v',
    ]) {
      const viewExists = await client.query(
        `SELECT 1 FROM information_schema.views WHERE table_schema = 'signals' AND table_name = $1`,
        [viewName],
      );
      if ((viewExists.rowCount ?? 0) > 0) {
        await client.query(
          `GRANT SELECT ON TABLE "signals".${escapeIdent(viewName)} TO ${signalsRoIdent}`,
        );
      }
    }
    await client.query(`ALTER ROLE ${signalsRoIdent} IN DATABASE ${dbIdent} SET search_path = "signals"`);
    await client.query(
      `ALTER ROLE ${signalsRoIdent} IN DATABASE ${dbIdent} SET statement_timeout = '${statementTimeoutMs}ms'`,
    );
  });
}

export interface PoolLimits {
  /** DB_POOL_MAX */
  max?: number;
  /** DB_IDLE_TIMEOUT_MS */
  idleTimeoutMillis?: number;
  /** DB_CONNECT_TIMEOUT_MS */
  connectionTimeoutMillis?: number;
}

/** Pool limits from a loaded config (DB_POOL_MAX, DB_IDLE_TIMEOUT_MS, DB_CONNECT_TIMEOUT_MS). */
export function poolLimitsFromConfig(config: {
  dbPoolMax: number;
  dbIdleTimeoutMs: number;
  dbConnectTimeoutMs: number;
}): PoolLimits {
  return {
    max: config.dbPoolMax,
    idleTimeoutMillis: config.dbIdleTimeoutMs,
    connectionTimeoutMillis: config.dbConnectTimeoutMs,
  };
}

/** Callers with a loaded config pass its pool limits; omitted values use the config defaults. */
export function createPool(connectionString: string, limits: PoolLimits = {}): Pool {
  return new Pool({
    connectionString,
    max: limits.max ?? CONFIG_DEFAULTS.dbPoolMax,
    idleTimeoutMillis: limits.idleTimeoutMillis ?? CONFIG_DEFAULTS.dbIdleTimeoutMs,
    connectionTimeoutMillis: limits.connectionTimeoutMillis ?? CONFIG_DEFAULTS.dbConnectTimeoutMs,
  });
}

export const LATEST_SCHEMA_MIGRATION = '013_funding_rounds_root_identity.sql';

export async function verifyLatestMigration(
  pool: Pick<Pool, 'query'>,
  requiredVersion = LATEST_SCHEMA_MIGRATION,
): Promise<void> {
  let result;
  try {
    result = await pool.query(
      'SELECT 1 FROM "fetch".schema_migrations WHERE version = $1 LIMIT 1',
      [requiredVersion],
    );
  } catch (err) {
    const pgCode = (err as { code?: string })?.code;
    if (pgCode === '42P01' || pgCode === '3F000') {
      throw new Error(
        `Database schema missing (expected migration ${requiredVersion}); run migrate before starting app`,
      );
    }
    throw err;
  }

  if ((result.rowCount ?? 0) === 0) {
    throw new Error(
      `Database schema out of date (missing migration ${requiredVersion}); run migrate before starting app`,
    );
  }
}

export async function healthCheckDb(pool: Pool): Promise<boolean> {
  try {
    const result = await pool.query('SELECT 1 AS ok');
    return result.rows[0]?.ok === 1;
  } catch {
    return false;
  }
}

export async function runMigrations(pool: Pool, migrationsDir: string): Promise<string[]> {
  const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const schemaCheck = await pool.query(
    `SELECT 1 FROM information_schema.schemata WHERE schema_name = 'fetch'`,
  );
  if (schemaCheck.rowCount === 0) {
    await pool.query('CREATE SCHEMA "fetch"');
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS "fetch".schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const appliedRes = await pool.query<{ version: string }>(
    'SELECT version FROM "fetch".schema_migrations',
  );
  const applied = new Set(appliedRes.rows.map((r) => r.version));
  const newlyApplied: string[] = [];

  for (const file of sqlFiles) {
    if (applied.has(file)) {
      continue;
    }
    const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(
        'INSERT INTO "fetch".schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING',
        [file],
      );
      await client.query('COMMIT');
      newlyApplied.push(file);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  return newlyApplied;
}
