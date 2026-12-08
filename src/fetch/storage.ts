import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Pool } from 'pg';
import { CONFIG_DEFAULTS } from '../config.js';
import { FetchServiceError } from './extract.js';

/** Caps and retention for stored snapshots; production passes these from config. */
export interface SnapshotStoreOptions {
  /** Uncompressed snapshot text cap in bytes (SNAPSHOT_MAX_TEXT_BYTES). */
  maxTextBytes?: number;
  /** Uncompressed raw HTML cap in bytes (SNAPSHOT_MAX_RAW_HTML_BYTES). */
  maxRawHtmlBytes?: number;
  /** Days raw HTML is kept (RETENTION_RAW_HTML_DAYS); stamped at store time. */
  rawHtmlRetentionDays?: number;
  /** Most snapshots one list call may return; tied to RETENTION_SNAPSHOTS_PER_KEY (the number kept per key). */
  maxListedSnapshots?: number;
}

function resolveSnapshotStoreOptions(options: SnapshotStoreOptions | undefined): Required<SnapshotStoreOptions> {
  return {
    maxTextBytes: options?.maxTextBytes ?? CONFIG_DEFAULTS.snapshotMaxTextBytes,
    maxRawHtmlBytes: options?.maxRawHtmlBytes ?? CONFIG_DEFAULTS.snapshotMaxRawHtmlBytes,
    rawHtmlRetentionDays: options?.rawHtmlRetentionDays ?? CONFIG_DEFAULTS.retentionRawHtmlDays,
    maxListedSnapshots: options?.maxListedSnapshots ?? CONFIG_DEFAULTS.retentionSnapshotsPerKey,
  };
}

export const SHOT_ID_RE = /^shot_[0-9a-f]{24}$/;
export const SNAP_ID_RE = /^snap_[0-9a-f]{24}$/;

export interface ScreenshotMeta {
  id: string;
  url: string;
  width: number;
  height: number;
  bytes: number;
  filePath: string;
}

export interface SnapshotRecord {
  id: string;
  fetch_id: string;
  snapshot_key: string;
  caller_name: string;
  url: string;
  final_url: string | null;
  status: number;
  title: string | null;
  text: string;
  headers: Record<string, string>;
  content_hash: string;
  text_hash: string;
  has_raw_html: boolean;
  screenshot_id: string | null;
  created_at: string;
}

export type SnapshotSummary = Omit<SnapshotRecord, 'text' | 'headers'>;

export interface SaveSnapshotInput {
  fetchId: string;
  snapshotKey: string;
  callerName: string;
  url: string;
  finalUrl: string;
  status: number;
  title: string | null;
  text: string;
  headers: Record<string, string>;
  contentHash: string;
  textHash: string;
  rawHtml: string | null;
  screenshotId: string | null;
}

export interface SnapshotStore {
  saveScreenshot(params: {
    callerName: string;
    buffer: Buffer;
    width: number;
    height: number;
    shotsDir: string;
  }): Promise<ScreenshotMeta>;
  saveSnapshot(params: SaveSnapshotInput): Promise<{ id: string }>;
  getSnapshotById(id: string, callerName: string): Promise<SnapshotRecord | null>;
  getLatestSnapshotByKey(snapshotKey: string, callerName: string): Promise<SnapshotRecord | null>;
  listSnapshotsByKey(
    snapshotKey: string,
    callerName: string,
    limit: number,
  ): Promise<SnapshotSummary[]>;
  readScreenshotForCaller(
    shotId: string,
    callerName: string,
    shotsDir: string,
  ): Promise<Buffer | null>;
}

export function truncateUtf8(input: string, maxBytes: number): { value: string; truncated: boolean } {
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) {
    return { value: input, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    value: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}

interface SnapshotRow {
  id: string;
  fetch_id: string;
  snapshot_key: string;
  caller_name: string;
  url: string;
  final_url: string | null;
  status: number;
  title: string | null;
  text_gzip: Buffer;
  headers_json: Record<string, string>;
  content_hash: string;
  text_hash: string;
  has_raw_html: boolean;
  screenshot_id: string | null;
  created_at: Date;
}

function mapSnapshotRow(row: SnapshotRow): SnapshotRecord {
  const text = zlib.gunzipSync(row.text_gzip).toString('utf8');
  return {
    id: row.id,
    fetch_id: row.fetch_id,
    snapshot_key: row.snapshot_key,
    caller_name: row.caller_name,
    url: row.url,
    final_url: row.final_url,
    status: row.status,
    title: row.title,
    text,
    headers: row.headers_json,
    content_hash: row.content_hash,
    text_hash: row.text_hash,
    has_raw_html: row.has_raw_html,
    screenshot_id: row.screenshot_id,
    created_at: row.created_at.toISOString(),
  };
}

async function writeScreenshotFile(
  shotsDir: string,
  shotId: string,
  buffer: Buffer,
): Promise<string> {
  const resolvedDir = path.resolve(shotsDir);
  await fs.mkdir(resolvedDir, { recursive: true });
  const filePath = path.join(resolvedDir, `${shotId}.webp`);
  await fs.writeFile(filePath, buffer);
  return filePath;
}

async function readScreenshotFile(shotsDir: string, shotId: string): Promise<Buffer | null> {
  const resolvedDir = path.resolve(shotsDir);
  const targetPath = path.resolve(resolvedDir, `${shotId}.webp`);
  if (!targetPath.startsWith(resolvedDir + path.sep)) {
    throw new FetchServiceError('render_failed', 'Invalid screenshot path', 400);
  }
  try {
    return await fs.readFile(targetPath);
  } catch {
    return null;
  }
}

export function createPgSnapshotStore(pool: Pool, storeOptions?: SnapshotStoreOptions): SnapshotStore {
  const caps = resolveSnapshotStoreOptions(storeOptions);
  return {
    async saveScreenshot(params) {
      const id = `shot_${crypto.randomBytes(12).toString('hex')}`;
      const filePath = await writeScreenshotFile(params.shotsDir, id, params.buffer);
      await pool.query(
        `INSERT INTO "fetch".screenshots (id, caller_name, file_path, width, height, bytes)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, params.callerName, filePath, params.width, params.height, params.buffer.length],
      );
      return {
        id,
        url: `/v1/screenshots/${id}.webp`,
        width: params.width,
        height: params.height,
        bytes: params.buffer.length,
        filePath,
      };
    },

    async saveSnapshot(params) {
      const id = `snap_${crypto.randomBytes(12).toString('hex')}`;
      const cappedText = truncateUtf8(params.text, caps.maxTextBytes).value;
      const textGzip = zlib.gzipSync(Buffer.from(cappedText, 'utf8'));

      let rawHtmlGzip: Buffer | null = null;
      let rawHtmlExpiresAt: Date | null = null;
      if (params.rawHtml !== null) {
        const cappedHtml = truncateUtf8(params.rawHtml, caps.maxRawHtmlBytes).value;
        rawHtmlGzip = zlib.gzipSync(Buffer.from(cappedHtml, 'utf8'));
        rawHtmlExpiresAt = new Date(Date.now() + caps.rawHtmlRetentionDays * 24 * 60 * 60 * 1000);
      }

      await pool.query(
        `INSERT INTO "fetch".snapshots
          (id, fetch_id, snapshot_key, caller_name, url, final_url, status, title, text_gzip, headers_json, content_hash, text_hash, raw_html_gzip, raw_html_expires_at, screenshot_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15)`,
        [
          id,
          params.fetchId,
          params.snapshotKey,
          params.callerName,
          params.url,
          params.finalUrl,
          params.status,
          params.title,
          textGzip,
          JSON.stringify(params.headers),
          params.contentHash,
          params.textHash,
          rawHtmlGzip,
          rawHtmlExpiresAt,
          params.screenshotId,
        ],
      );
      return { id };
    },

    async getSnapshotById(id, callerName) {
      if (!SNAP_ID_RE.test(id)) {
        throw new FetchServiceError('render_failed', 'Invalid snapshot id', 400);
      }
      const res = await pool.query<SnapshotRow>(
        `SELECT id, fetch_id, snapshot_key, caller_name, url, final_url, status, title,
                text_gzip, headers_json, content_hash, text_hash,
                (raw_html_gzip IS NOT NULL AND (raw_html_expires_at IS NULL OR raw_html_expires_at > now())) AS has_raw_html,
                screenshot_id, created_at
         FROM "fetch".snapshots
         WHERE id = $1 AND caller_name = $2`,
        [id, callerName],
      );
      const row = res.rows[0];
      return row ? mapSnapshotRow(row) : null;
    },

    async getLatestSnapshotByKey(snapshotKey, callerName) {
      const res = await pool.query<SnapshotRow>(
        `SELECT id, fetch_id, snapshot_key, caller_name, url, final_url, status, title,
                text_gzip, headers_json, content_hash, text_hash,
                (raw_html_gzip IS NOT NULL AND (raw_html_expires_at IS NULL OR raw_html_expires_at > now())) AS has_raw_html,
                screenshot_id, created_at
         FROM "fetch".snapshots
         WHERE snapshot_key = $1 AND caller_name = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        [snapshotKey, callerName],
      );
      const row = res.rows[0];
      return row ? mapSnapshotRow(row) : null;
    },

    async listSnapshotsByKey(snapshotKey, callerName, limit) {
      const safeLimit = Math.max(1, Math.min(caps.maxListedSnapshots, limit));
      const res = await pool.query<Omit<SnapshotRow, 'text_gzip' | 'headers_json'>>(
        `SELECT id, fetch_id, snapshot_key, caller_name, url, final_url, status, title,
                content_hash, text_hash,
                (raw_html_gzip IS NOT NULL AND (raw_html_expires_at IS NULL OR raw_html_expires_at > now())) AS has_raw_html,
                screenshot_id, created_at
         FROM "fetch".snapshots
         WHERE snapshot_key = $1 AND caller_name = $2
         ORDER BY created_at DESC
         LIMIT $3`,
        [snapshotKey, callerName, safeLimit],
      );
      return res.rows.map((r) => ({
        id: r.id,
        fetch_id: r.fetch_id,
        snapshot_key: r.snapshot_key,
        caller_name: r.caller_name,
        url: r.url,
        final_url: r.final_url,
        status: r.status,
        title: r.title,
        content_hash: r.content_hash,
        text_hash: r.text_hash,
        has_raw_html: r.has_raw_html,
        screenshot_id: r.screenshot_id,
        created_at: r.created_at.toISOString(),
      }));
    },

    async readScreenshotForCaller(shotId, callerName, shotsDir) {
      if (!SHOT_ID_RE.test(shotId)) {
        throw new FetchServiceError('render_failed', 'Invalid screenshot id', 400);
      }
      const res = await pool.query<{ id: string }>(
        `SELECT id FROM "fetch".screenshots WHERE id = $1 AND caller_name = $2`,
        [shotId, callerName],
      );
      if (res.rowCount === 0) {
        return null;
      }
      return readScreenshotFile(shotsDir, shotId);
    },
  };
}

/**
 * In-memory SnapshotStore for offline unit tests and demos running with pool: null.
 * Still enforces size caps, caller isolation, ID validation, and real disk WebP files.
 */
export function createMemorySnapshotStore(storeOptions?: SnapshotStoreOptions): SnapshotStore {
  const caps = resolveSnapshotStoreOptions(storeOptions);
  const snapshots: SnapshotRecord[] = [];
  const screenshots = new Map<string, { callerName: string }>();

  return {
    async saveScreenshot(params) {
      const id = `shot_${crypto.randomBytes(12).toString('hex')}`;
      const filePath = await writeScreenshotFile(params.shotsDir, id, params.buffer);
      screenshots.set(id, { callerName: params.callerName });
      return {
        id,
        url: `/v1/screenshots/${id}.webp`,
        width: params.width,
        height: params.height,
        bytes: params.buffer.length,
        filePath,
      };
    },

    async saveSnapshot(params) {
      const id = `snap_${crypto.randomBytes(12).toString('hex')}`;
      const cappedText = truncateUtf8(params.text, caps.maxTextBytes).value;
      const hasRawHtml = params.rawHtml !== null;
      if (params.rawHtml !== null) {
        truncateUtf8(params.rawHtml, caps.maxRawHtmlBytes);
      }
      snapshots.push({
        id,
        fetch_id: params.fetchId,
        snapshot_key: params.snapshotKey,
        caller_name: params.callerName,
        url: params.url,
        final_url: params.finalUrl,
        status: params.status,
        title: params.title,
        text: cappedText,
        headers: params.headers,
        content_hash: params.contentHash,
        text_hash: params.textHash,
        has_raw_html: hasRawHtml,
        screenshot_id: params.screenshotId,
        created_at: new Date().toISOString(),
      });
      return { id };
    },

    async getSnapshotById(id, callerName) {
      if (!SNAP_ID_RE.test(id)) {
        throw new FetchServiceError('render_failed', 'Invalid snapshot id', 400);
      }
      return snapshots.find((s) => s.id === id && s.caller_name === callerName) ?? null;
    },

    async getLatestSnapshotByKey(snapshotKey, callerName) {
      for (let i = snapshots.length - 1; i >= 0; i--) {
        const s = snapshots[i]!;
        if (s.snapshot_key === snapshotKey && s.caller_name === callerName) {
          return s;
        }
      }
      return null;
    },

    async listSnapshotsByKey(snapshotKey, callerName, limit) {
      const safeLimit = Math.max(1, Math.min(caps.maxListedSnapshots, limit));
      const matched = snapshots
        .filter((s) => s.snapshot_key === snapshotKey && s.caller_name === callerName)
        .reverse()
        .slice(0, safeLimit);
      return matched.map(({ text: _t, headers: _h, ...summary }) => summary);
    },

    async readScreenshotForCaller(shotId, callerName, shotsDir) {
      if (!SHOT_ID_RE.test(shotId)) {
        throw new FetchServiceError('render_failed', 'Invalid screenshot id', 400);
      }
      const meta = screenshots.get(shotId);
      if (!meta || meta.callerName !== callerName) {
        return null;
      }
      return readScreenshotFile(shotsDir, shotId);
    },
  };
}
