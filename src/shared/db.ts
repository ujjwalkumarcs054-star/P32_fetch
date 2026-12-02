import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';

export function createPool(connectionString: string): Pool {
  return new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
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
