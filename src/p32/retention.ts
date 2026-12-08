import type { Pool } from 'pg';
import { CONFIG_DEFAULTS } from '../config.js';
import {
  PERSON_DATA_ILIKE_PATTERNS,
  containsPersonData,
  redactExpired,
  redactForStorage,
  SIGNER_IDENTITY_ELEMENTS,
  stripRelatedPersonsList,
} from './redact.js';

/**
 * Related-person retention (decision #128). Runs with the signals_app role (never the read-only role).
 *
 * 1. Expired filings (`funding_events.first_seen_at` older than the retention period): the
 *    `funding_related_persons` rows are deleted AND the `relatedPersonsList` section plus the signer name and
 *    title are removed from `raw_xml`, in ONE transaction per batch, so names never survive in one place only.
 * 2. Every other filing: any `relatedPersonAddress` still present in `raw_xml` (rows stored before addresses
 *    were stripped at ingest) is removed. Personal addresses are never kept, at any age.
 *
 * Idempotent: a second run finds nothing to change. The report holds counts only.
 */
export interface RelatedPersonRetentionOptions {
  /** Retention period in days, counted from `funding_events.first_seen_at`. */
  retentionDays?: number;
  now?: Date;
  /** Rows handled per transaction (bounds memory: one stored XML can be up to 10 MiB). */
  batchSize?: number;
}

export interface RelatedPersonRetentionReport {
  /** `funding_related_persons` rows deleted. */
  relatedPersonRowsDeleted: number;
  /** Filings whose `relatedPersonsList` was removed from `raw_xml`. */
  rawXmlListsRemoved: number;
  /** Filings whose signer name and title were removed from `raw_xml`. */
  rawXmlSignersRemoved: number;
  /** Filings (any age) whose `relatedPersonAddress` elements were removed from `raw_xml`. */
  rawXmlAddressesScrubbed: number;
}

const DEFAULT_BATCH_SIZE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

interface XmlRow {
  id: string;
  raw_xml: string;
}

function hasSignerIdentity(xml: string): boolean {
  const lower = xml.toLowerCase();
  return SIGNER_IDENTITY_ELEMENTS.some((name) => lower.includes(name.toLowerCase()));
}

export async function runRelatedPersonRetention(
  signalsPool: Pool,
  options: RelatedPersonRetentionOptions = {},
): Promise<RelatedPersonRetentionReport> {
  const retentionDays = options.retentionDays ?? CONFIG_DEFAULTS.p32RelatedPersonRetentionDays;
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new Error('Related-person retention days must be a positive integer');
  }
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);

  const report: RelatedPersonRetentionReport = {
    relatedPersonRowsDeleted: 0,
    rawXmlListsRemoved: 0,
    rawXmlSignersRemoved: 0,
    rawXmlAddressesScrubbed: 0,
  };

  // Phase 1: expired filings. Keyset pagination (id > lastId) guarantees the loop ends.
  let lastId = '0';
  for (;;) {
    const client = await signalsPool.connect();
    try {
      await client.query('BEGIN');
      const rows = await client.query<XmlRow>(
        `SELECT fe.id::text AS id, fe.raw_xml
           FROM "signals".funding_events fe
          WHERE fe.id > $1::bigint
            AND fe.first_seen_at < $2
            AND (
              EXISTS (SELECT 1 FROM "signals".funding_related_persons p WHERE p.event_id = fe.id)
              OR fe.raw_xml ILIKE ANY ($3::text[])
            )
          ORDER BY fe.id
          LIMIT $4
          FOR UPDATE OF fe`,
        [lastId, cutoff, [...PERSON_DATA_ILIKE_PATTERNS], batchSize],
      );
      if (rows.rows.length === 0) {
        await client.query('COMMIT');
        break;
      }

      const ids: string[] = [];
      for (const row of rows.rows) {
        ids.push(row.id);
        lastId = row.id;
        const hadList = stripRelatedPersonsList(row.raw_xml) !== row.raw_xml;
        const hadSigner = hasSignerIdentity(row.raw_xml);
        if (!containsPersonData(row.raw_xml)) continue;
        const redacted = redactExpired(row.raw_xml);
        if (redacted !== row.raw_xml) {
          await client.query(`UPDATE "signals".funding_events SET raw_xml = $2 WHERE id = $1::bigint`, [
            row.id,
            redacted,
          ]);
          if (hadList) report.rawXmlListsRemoved += 1;
          if (hadSigner) report.rawXmlSignersRemoved += 1;
        }
      }
      const deleted = await client.query(
        `DELETE FROM "signals".funding_related_persons WHERE event_id = ANY($1::bigint[])`,
        [ids],
      );
      report.relatedPersonRowsDeleted += deleted.rowCount ?? 0;
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  // Phase 2: addresses on every filing, whatever its age.
  lastId = '0';
  for (;;) {
    const client = await signalsPool.connect();
    try {
      await client.query('BEGIN');
      const rows = await client.query<XmlRow>(
        `SELECT fe.id::text AS id, fe.raw_xml
           FROM "signals".funding_events fe
          WHERE fe.id > $1::bigint
            AND fe.raw_xml ILIKE '%relatedPersonAddress%'
          ORDER BY fe.id
          LIMIT $2
          FOR UPDATE OF fe`,
        [lastId, batchSize],
      );
      if (rows.rows.length === 0) {
        await client.query('COMMIT');
        break;
      }
      for (const row of rows.rows) {
        lastId = row.id;
        const scrubbed = redactForStorage(row.raw_xml);
        if (scrubbed !== row.raw_xml) {
          await client.query(`UPDATE "signals".funding_events SET raw_xml = $2 WHERE id = $1::bigint`, [
            row.id,
            scrubbed,
          ]);
          report.rawXmlAddressesScrubbed += 1;
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  return report;
}
