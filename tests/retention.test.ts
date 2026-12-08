import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { runRetention } from '../scripts/retention.js';

describe('Retention enforcement script', () => {
  it('enforces age cutoffs and deletes oldest screenshots first when exceeding size cap', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fetch-retention-test-'));
    const oldShotPath = path.join(tempDir, 'shot_000000000000000000000001.webp');
    const capOldestPath = path.join(tempDir, 'shot_000000000000000000000002.webp');
    const capNewerPath = path.join(tempDir, 'shot_000000000000000000000003.webp');

    await fs.writeFile(oldShotPath, Buffer.alloc(40));
    await fs.writeFile(capOldestPath, Buffer.alloc(60));
    await fs.writeFile(capNewerPath, Buffer.alloc(50));

    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const mockPool = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        if (sql.includes('DELETE FROM "fetch".fetch_logs')) {
          return { rowCount: 4, rows: [] };
        }
        if (sql.includes('DELETE FROM "fetch".caller_rate_windows')) {
          return { rowCount: 2, rows: [] };
        }
        if (sql.includes('UPDATE "fetch".snapshots')) {
          return { rowCount: 3, rows: [] };
        }
        if (sql.includes('DELETE FROM "fetch".snapshots')) {
          return { rowCount: 5, rows: [] };
        }
        if (sql.includes('DELETE FROM "fetch".screenshots') && sql.includes('RETURNING')) {
          return {
            rowCount: 1,
            rows: [{ id: 'shot_000000000000000000000001', file_path: oldShotPath }],
          };
        }
        if (sql.includes('SELECT id, file_path, bytes')) {
          return {
            rowCount: 2,
            rows: [
              { id: 'shot_000000000000000000000002', file_path: capOldestPath, bytes: '60' },
              { id: 'shot_000000000000000000000003', file_path: capNewerPath, bytes: '50' },
            ],
          };
        }
        if (sql.includes('DELETE FROM "fetch".screenshots WHERE id = ANY')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      },
    } as unknown as Pool;

    try {
      const report = await runRetention(mockPool, {
        shotsDir: tempDir,
        shotsMaxBytes: 80, // 60 + 50 = 110 > 80 -> must delete oldest (60), leaving 50 <= 80
        now: new Date('2026-12-02T12:00:00Z'),
      });

      expect(report).toEqual({
        deletedLogs: 4,
        deletedRateWindows: 2,
        expiredRawHtml: 3,
        deletedSnapshots: 5,
        deletedShotsByAge: 1,
        deletedShotsByCap: 1,
        remainingShotsBytes: 50,
      });

      await expect(fs.stat(oldShotPath)).rejects.toThrow();
      await expect(fs.stat(capOldestPath)).rejects.toThrow();
      await expect(fs.stat(capNewerPath)).resolves.toBeDefined();
      // The per-key snapshot limit is a bound parameter now (RETENTION_SNAPSHOTS_PER_KEY, default 30), and the
      // age cutoff is the snapshot max age (default 90 days) rather than the fetch-log cutoff.
      const snapshotQuery = queries.find((q) => q.sql.includes('r.rn > $2'));
      expect(snapshotQuery).toBeDefined();
      expect(snapshotQuery?.params?.[1]).toBe(30);
      expect((snapshotQuery?.params?.[0] as Date).toISOString()).toBe('2026-09-03T12:00:00.000Z');
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
