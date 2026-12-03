import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createPool, runMigrations } from '../src/shared/db.js';
import { createThrowawayTestDb } from './helpers/throwaway-db.js';

/**
 * Throwaway-database only (created and dropped by the helper). The helper applies all migrations once;
 * this test applies them a second time and re-executes the 011 SQL itself to prove idempotency.
 */
describe('migration 011 (fetch_logs.robots_reason) is idempotent', { timeout: 60_000 }, () => {
  it('second migration run applies nothing and re-running the 011 SQL is a no-op', async () => {
    const db = await createThrowawayTestDb();
    const migPool = createPool(db.migrationUrl);
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const migrationsDir = path.resolve(__dirname, '../migrations');
    try {
      // First run happened inside createThrowawayTestDb(): 011 must be recorded.
      const first = await migPool.query<{ version: string }>(
        `SELECT version FROM "fetch".schema_migrations WHERE version = '011_fetch_logs_robots_reason.sql'`,
      );
      expect(first.rows).toHaveLength(1);
      console.log('[migration-011] run 1 (via throwaway DB helper): 011_fetch_logs_robots_reason.sql recorded');

      // Run 2: nothing new to apply.
      const second = await runMigrations(migPool, migrationsDir);
      console.log(`[migration-011] run 2 applied: ${JSON.stringify(second)}`);
      expect(second).toEqual([]);

      // Re-executing the 011 SQL text directly must also succeed (IF NOT EXISTS / guarded constraint).
      const sql = fs.readFileSync(path.join(migrationsDir, '011_fetch_logs_robots_reason.sql'), 'utf8');
      await migPool.query(sql);
      await migPool.query(sql);
      console.log('[migration-011] direct re-execution of 011 SQL x2: ok');

      const col = await migPool.query<{ data_type: string; is_nullable: string }>(
        `SELECT data_type, is_nullable FROM information_schema.columns
          WHERE table_schema = 'fetch' AND table_name = 'fetch_logs' AND column_name = 'robots_reason'`,
      );
      expect(col.rows).toEqual([{ data_type: 'text', is_nullable: 'YES' }]);

      const cons = await migPool.query(
        `SELECT 1 FROM pg_constraint WHERE conname = 'chk_fetch_logs_robots_reason'`,
      );
      expect(cons.rowCount).toBe(1);
    } finally {
      await migPool.end().catch(() => undefined);
      await db.drop();
    }
  });
});
