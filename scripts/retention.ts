import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { CONFIG_DEFAULTS, loadConfig } from '../src/config.js';
import { runRelatedPersonRetention } from '../src/p32/retention.js';
import { createPool, poolLimitsFromConfig } from '../src/shared/db.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

export interface RetentionOptions {
  shotsDir: string;
  shotsMaxBytes?: number;
  now?: Date;
  /** fetch_logs retention (RETENTION_FETCH_LOGS_DAYS). */
  fetchLogsDays?: number;
  /** Snapshot maximum age (RETENTION_SNAPSHOT_MAX_DAYS). */
  snapshotMaxDays?: number;
  /** Snapshots kept per (caller, snapshot_key) (RETENTION_SNAPSHOTS_PER_KEY). */
  snapshotsPerKey?: number;
  /** caller_rate_windows retention in hours (RETENTION_RATE_WINDOW_HOURS). */
  rateWindowHours?: number;
  /** Screenshot retention (RETENTION_SCREENSHOT_DAYS). */
  screenshotDays?: number;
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

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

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
  const shotsMaxBytes = options.shotsMaxBytes ?? CONFIG_DEFAULTS.shotsMaxBytes;
  const resolvedShotsDir = path.resolve(options.shotsDir);
  const snapshotsPerKey = options.snapshotsPerKey ?? CONFIG_DEFAULTS.retentionSnapshotsPerKey;

  const logsCutoff = new Date(
    now.getTime() - (options.fetchLogsDays ?? CONFIG_DEFAULTS.retentionFetchLogsDays) * DAY_MS,
  );
  const logsRes = await pool.query(
    `DELETE FROM "fetch".fetch_logs WHERE fetched_at < $1`,
    [logsCutoff],
  );

  const snapshotCutoff = new Date(
    now.getTime() - (options.snapshotMaxDays ?? CONFIG_DEFAULTS.retentionSnapshotMaxDays) * DAY_MS,
  );

  const rateCutoff = new Date(
    now.getTime() - (options.rateWindowHours ?? CONFIG_DEFAULTS.retentionRateWindowHours) * HOUR_MS,
  );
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
       AND (r.created_at < $1 OR r.rn > $2)`,
    [snapshotCutoff, snapshotsPerKey],
  );

  const shotsCutoff = new Date(
    now.getTime() - (options.screenshotDays ?? CONFIG_DEFAULTS.retentionScreenshotDays) * DAY_MS,
  );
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

/**
 * Runs both retention jobs and returns the process exit code. The fetch-side job uses DATABASE_URL (fetch_app);
 * the related-person job (decision #128) needs SIGNALS_DATABASE_URL (signals_app). Each job runs on its own so one
 * failure never blocks the other. If SIGNALS_DATABASE_URL is missing the related-person job does NOT run: a clear
 * line is logged and the exit code is 1, so a scheduler sees the failure (a silent skip would leave names stored).
 * Only counts are logged: never names, accessions, XML or connection strings.
 */
export async function runAllRetention(config: ReturnType<typeof loadConfig>): Promise<number> {
  let exitCode = 0;

  const pool = createPool(config.databaseUrl, poolLimitsFromConfig(config));
  try {
    const report = await runRetention(pool, {
      shotsDir: config.shotsDir,
      shotsMaxBytes: config.shotsMaxBytes,
      fetchLogsDays: config.retentionFetchLogsDays,
      snapshotMaxDays: config.retentionSnapshotMaxDays,
      snapshotsPerKey: config.retentionSnapshotsPerKey,
      rateWindowHours: config.retentionRateWindowHours,
      screenshotDays: config.retentionScreenshotDays,
    });
    console.log('Retention completed:', JSON.stringify(report));
  } catch (err) {
    console.error('Retention failed:', sanitizeErrorMessage(err));
    exitCode = 1;
  } finally {
    await pool.end();
  }

  if (!config.signalsDatabaseUrl) {
    console.error(
      'Related-person retention NOT run: SIGNALS_DATABASE_URL is not set. Related-person names stay stored until it runs.',
    );
    return 1;
  }
  const signalsPool = createPool(config.signalsDatabaseUrl, poolLimitsFromConfig(config));
  try {
    const report = await runRelatedPersonRetention(signalsPool, {
      retentionDays: config.p32RelatedPersonRetentionDays,
    });
    console.log('Related-person retention completed:', JSON.stringify(report));
  } catch (err) {
    console.error('Related-person retention failed:', sanitizeErrorMessage(err));
    exitCode = 1;
  } finally {
    await signalsPool.end();
  }
  return exitCode;
}

async function main(): Promise<void> {
  process.exitCode = await runAllRetention(loadConfig());
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('Retention failed:', sanitizeErrorMessage(err));
    process.exit(1);
  });
}
