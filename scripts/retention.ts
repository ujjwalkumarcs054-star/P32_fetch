import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

export interface RetentionOptions {
  shotsDir: string;
  shotsMaxBytes?: number;
  now?: Date;
}

export interface RetentionReport {
  deletedLogs: number;
  deletedRateWindows: number;
  expiredRawHtml: number;
  deletedSnapshots: number;
  deletedShotsByAge: number;
  deletedShotsByCap: number;
  remainingShotsBytes: number;
}

const DEFAULT_SHOTS_MAX_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
}

export async function runRetention(pool: Pool, options: RetentionOptions): Promise<RetentionReport> {
  const now = options.now ?? new Date();
  const shotsMaxBytes = options.shotsMaxBytes ?? DEFAULT_SHOTS_MAX_BYTES;
  const resolvedShotsDir = path.resolve(options.shotsDir);

  const logsCutoff = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
  const logsRes = await pool.query(
    `DELETE FROM "fetch".fetch_logs WHERE fetched_at < $1`,
    [logsCutoff],
  );

  const rateCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const rateRes = await pool.query(
    `DELETE FROM "fetch".caller_rate_windows WHERE window_start < $1`,
    [rateCutoff],
  );

  const rawHtmlRes = await pool.query(
    `UPDATE "fetch".snapshots
     SET raw_html_gzip = NULL, raw_html_expires_at = NULL
     WHERE raw_html_gzip IS NOT NULL AND raw_html_expires_at <= $1`,
    [now],
  );

  const snapshotsRes = await pool.query(
    `WITH ranked AS (
       SELECT id,
              created_at,
              ROW_NUMBER() OVER (PARTITION BY caller_name, snapshot_key ORDER BY created_at DESC) AS rn
       FROM "fetch".snapshots
     )
     DELETE FROM "fetch".snapshots s
     USING ranked r
     WHERE s.id = r.id
       AND (r.created_at < $1 OR r.rn > 30)`,
    [logsCutoff],
  );

  const shotsCutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const oldShotsRes = await pool.query<{ id: string; file_path: string }>(
    `DELETE FROM "fetch".screenshots
     WHERE created_at < $1
     RETURNING id, file_path`,
    [shotsCutoff],
  );

  for (const row of oldShotsRes.rows) {
    const candidate = path.resolve(row.file_path);
    if (candidate.startsWith(resolvedShotsDir + path.sep)) {
      await safeUnlink(candidate);
    }
  }

  const remainingRes = await pool.query<{ id: string; file_path: string; bytes: string }>(
    `SELECT id, file_path, bytes
     FROM "fetch".screenshots
     ORDER BY created_at ASC`,
  );

  let totalBytes = remainingRes.rows.reduce((sum, r) => sum + Number(r.bytes), 0);
  const capDeleteIds: string[] = [];
  for (const row of remainingRes.rows) {
    if (totalBytes <= shotsMaxBytes) {
      break;
    }
    const candidate = path.resolve(row.file_path);
    if (candidate.startsWith(resolvedShotsDir + path.sep)) {
      await safeUnlink(candidate);
    }
    capDeleteIds.push(row.id);
    totalBytes -= Number(row.bytes);
  }

  if (capDeleteIds.length > 0) {
    await pool.query(`DELETE FROM "fetch".screenshots WHERE id = ANY($1::text[])`, [capDeleteIds]);
  }

  return {
    deletedLogs: logsRes.rowCount ?? 0,
    deletedRateWindows: rateRes.rowCount ?? 0,
    expiredRawHtml: rawHtmlRes.rowCount ?? 0,
    deletedSnapshots: snapshotsRes.rowCount ?? 0,
    deletedShotsByAge: oldShotsRes.rowCount ?? 0,
    deletedShotsByCap: capDeleteIds.length,
    remainingShotsBytes: Math.max(0, totalBytes),
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  try {
    const report = await runRetention(pool, {
      shotsDir: config.shotsDir,
      shotsMaxBytes: config.shotsMaxBytes,
    });
    console.log('Retention completed:', JSON.stringify(report));
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('Retention failed:', sanitizeErrorMessage(err));
    process.exit(1);
  });
}
