import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ROBOTS_BLOCK_REASONS } from '../src/fetch/extract.js';
import { createPool, runMigrations } from '../src/shared/db.js';
import { createThrowawayTestDb } from './helpers/throwaway-db.js';

/**
 * Throwaway-database only (created and dropped by the helper). The helper applies all migrations once;
 * this test applies them a second time and re-executes the 012 SQL itself to prove idempotency, then proves the
 * CHECK constraint accepts exactly the bounded robots_reason values (including the new robots_too_large).
 */
describe('migration 012 (robots_too_large in the robots_reason CHECK) is idempotent', { timeout: 60_000 }, () => {
  it('second run applies nothing, re-running the 012 SQL keeps one constraint, and the enum is enforced', async () => {
    const db = await createThrowawayTestDb();
    const migPool = createPool(db.migrationUrl);
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const migrationsDir = path.resolve(__dirname, '../migrations');
    try {
      const first = await migPool.query<{ version: string }>(
        `SELECT version FROM "fetch".schema_migrations WHERE version = '012_fetch_logs_robots_too_large.sql'`,
      );
      expect(first.rows).toHaveLength(1);
      console.log('[migration-012] run 1 (via throwaway DB helper): 012_fetch_logs_robots_too_large.sql recorded');

      const second = await runMigrations(migPool, migrationsDir);
      console.log(`[migration-012] run 2 applied: ${JSON.stringify(second)}`);
      expect(second).toEqual([]);

      const sql = fs.readFileSync(path.join(migrationsDir, '012_fetch_logs_robots_too_large.sql'), 'utf8');
      await migPool.query(sql);
      await migPool.query(sql);
      console.log('[migration-012] direct re-execution of 012 SQL x2: ok');

      const cons = await migPool.query(
        `SELECT 1 FROM pg_constraint WHERE conname = 'chk_fetch_logs_robots_reason'`,
      );
      expect(cons.rowCount).toBe(1);

      // Every value the code can emit is accepted by the DB constraint...
      for (const reason of ROBOTS_BLOCK_REASONS) {
        await migPool.query(
          `INSERT INTO "fetch".fetch_logs (id, caller_name, requested_url, mode_used, total_ms, error_code, robots_reason)
           VALUES ($1, 'migration-012-test', 'https://enum.example/', 'static', 1, 'robots_disallowed', $2)`,
          [`ftc_m012_${reason}`, reason],
        );
      }
      const stored = await migPool.query<{ robots_reason: string }>(
        `SELECT robots_reason FROM "fetch".fetch_logs WHERE caller_name = 'migration-012-test' ORDER BY robots_reason`,
      );
      expect(stored.rows.map((r) => r.robots_reason)).toContain('robots_too_large');
      expect(stored.rows).toHaveLength(ROBOTS_BLOCK_REASONS.length);

      // ...and anything else (free text, URLs) is still rejected.
      await expect(
        migPool.query(
          `INSERT INTO "fetch".fetch_logs (id, caller_name, requested_url, mode_used, total_ms, error_code, robots_reason)
           VALUES ('ftc_m012_bad', 'migration-012-test', 'https://enum.example/', 'static', 1, 'robots_disallowed', 'not_a_bounded_value')`,
        ),
      ).rejects.toThrow();
    } finally {
      await migPool.end().catch(() => undefined);
      await db.drop();
    }
  });
});
