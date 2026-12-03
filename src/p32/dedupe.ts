import type { Pool, PoolClient } from 'pg';
import type { ParsedFormD } from './parser.js';

export interface FilingIngestInput {
  accessionNo: string;
  filedDate: string;
  /** Daily index date where the filing was discovered (first index_day preserved if seen again). */
  indexDay?: string;
  rawXml: string;
  sourceUrl: string;
  parsed: ParsedFormD;
}

export type DedupeOutcome =
  | 'inserted_new'
  | 'inserted_amendment'
  | 'promoted_orphan_root'
  | 'already_exists';

export interface DedupeResult {
  outcome: DedupeOutcome;
  eventId: number | null;
  roundRootAccession: string;
  orphanStubCreated: boolean;
}

export async function hasNonOrphanFiling(pool: Pool, accessionNo: string): Promise<boolean> {
  const res = await pool.query<{ deleted_in_sec_index: boolean }>(
    `SELECT deleted_in_sec_index
     FROM "signals".funding_events
     WHERE accession_no = $1 AND NOT orphan_amendment
     LIMIT 1`,
    [accessionNo],
  );
  if ((res.rowCount ?? 0) === 0) {
    return false;
  }
  if (res.rows[0]?.deleted_in_sec_index) {
    await pool.query(
      `UPDATE "signals".funding_events
       SET deleted_in_sec_index = false, deleted_detected_at = NULL
       WHERE accession_no = $1 AND deleted_in_sec_index = true`,
      [accessionNo],
    );
  }
  return true;
}

async function resolveRoundRootForAmendment(
  client: PoolClient,
  input: FilingIngestInput,
): Promise<{ roundRootAccession: string; orphanStubCreated: boolean; isOrphanSelf: boolean }> {
  const prevAcc = input.parsed.previousAccessionNo?.trim() || null;
  if (!prevAcc) {
    return {
      roundRootAccession: input.accessionNo,
      orphanStubCreated: false,
      isOrphanSelf: true,
    };
  }

  const prevRes = await client.query<{ round_root_accession: string }>(
    `SELECT round_root_accession
     FROM "signals".funding_events
     WHERE accession_no = $1
     LIMIT 1`,
    [prevAcc],
  );
  if ((prevRes.rowCount ?? 0) > 0 && prevRes.rows[0]?.round_root_accession) {
    return {
      roundRootAccession: prevRes.rows[0].round_root_accession,
      orphanStubCreated: false,
      isOrphanSelf: false,
    };
  }

  // Parent root D has not been seen yet (or predates backfill): create an explicit orphan stub
  // that never counts as a new event and is promoted cleanly if the root D arrives later.
  const stubRes = await client.query(
    `INSERT INTO "signals".funding_events (
       accession_no, form_type, filed_date, cik, company_name, normalized_name,
       is_fund, looks_like_vehicle, is_amendment, previous_accession_no,
       round_root_accession, orphan_amendment, raw_xml, source_url
     )
     VALUES ($1, 'D', $2::date, $3, $4, $5, $6, $7, false, NULL, $1, true, '<orphan-stub/>', 'orphan-stub')
     ON CONFLICT (accession_no) DO NOTHING`,
    [
      prevAcc,
      input.filedDate,
      input.parsed.cik,
      input.parsed.companyName,
      input.parsed.normalizedName,
      input.parsed.isFund,
      input.parsed.looksLikeVehicle,
    ],
  );

  return {
    roundRootAccession: prevAcc,
    orphanStubCreated: (stubRes.rowCount ?? 0) > 0,
    isOrphanSelf: false,
  };
}

async function insertRelatedPersons(
  client: PoolClient,
  eventId: number,
  parsed: ParsedFormD,
): Promise<void> {
  // Privacy rule: insert ONLY name and roles (never street addresses).
  for (const person of parsed.relatedPersons) {
    await client.query(
      `INSERT INTO "signals".funding_related_persons (event_id, name, roles)
       VALUES ($1, $2, $3::text[])`,
      [eventId, person.name, person.roles],
    );
  }
}

/**
 * Atomically deduplicates and stores a parsed Form D / D/A filing in Postgres.
 * - Uses ON CONFLICT (accession_no) DO UPDATE ... WHERE orphan_amendment = true so normal
 *   re-runs change zero rows, while an arriving root D upgrades its earlier orphan stub.
 * - Only real Form D (non-orphan) events represent new notices.
 */
export async function storeParsedFormD(
  pool: Pool,
  input: FilingIngestInput,
): Promise<DedupeResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { parsed } = input;
    const effectiveIndexDay = input.indexDay ?? input.filedDate;
    const isAmendmentRow = parsed.formType === 'D/A' || parsed.isAmendment;

    if (!isAmendmentRow) {
      const upsertRes = await client.query<{ id: number; inserted_fresh: boolean }>(
        `INSERT INTO "signals".funding_events (
           accession_no, form_type, filed_date, index_day, cik, company_name, normalized_name,
           entity_type, jurisdiction_inc, year_inc, hq_city, hq_state_or_country,
           industry_group, is_fund, looks_like_vehicle, revenue_range, exemptions,
           date_first_sale, offering_amount, offering_indefinite, amount_sold,
           investor_count, is_amendment, previous_accession_no, round_root_accession,
           orphan_amendment, deleted_in_sec_index, deleted_detected_at, raw_xml, source_url
         )
         VALUES (
           $1, 'D', $2::date, $23::date, $3, $4, $5,
           $6, $7, $8, $9, $10,
           $11, $12, $13, $14, $15::text[],
           $16::date, $17, $18, $19,
           $20, false, NULL, $1,
           false, false, NULL, $21, $22
         )
         ON CONFLICT (accession_no) DO UPDATE SET
           filed_date = EXCLUDED.filed_date,
           index_day = COALESCE("signals".funding_events.index_day, EXCLUDED.index_day),
           cik = EXCLUDED.cik,
           company_name = EXCLUDED.company_name,
           normalized_name = EXCLUDED.normalized_name,
           entity_type = EXCLUDED.entity_type,
           jurisdiction_inc = EXCLUDED.jurisdiction_inc,
           year_inc = EXCLUDED.year_inc,
           hq_city = EXCLUDED.hq_city,
           hq_state_or_country = EXCLUDED.hq_state_or_country,
           industry_group = EXCLUDED.industry_group,
           is_fund = EXCLUDED.is_fund,
           looks_like_vehicle = EXCLUDED.looks_like_vehicle,
           revenue_range = EXCLUDED.revenue_range,
           exemptions = EXCLUDED.exemptions,
           date_first_sale = EXCLUDED.date_first_sale,
           offering_amount = EXCLUDED.offering_amount,
           offering_indefinite = EXCLUDED.offering_indefinite,
           amount_sold = EXCLUDED.amount_sold,
           investor_count = EXCLUDED.investor_count,
           orphan_amendment = false,
           deleted_in_sec_index = false,
           deleted_detected_at = NULL,
           raw_xml = EXCLUDED.raw_xml,
           source_url = EXCLUDED.source_url
         WHERE "signals".funding_events.orphan_amendment = true
         RETURNING id, (xmax = 0) AS inserted_fresh`,
        [
          input.accessionNo,
          input.filedDate,
          parsed.cik,
          parsed.companyName,
          parsed.normalizedName,
          parsed.entityType,
          parsed.jurisdictionInc,
          parsed.yearInc,
          parsed.hqCity,
          parsed.hqStateOrCountry,
          parsed.industryGroup,
          parsed.isFund,
          parsed.looksLikeVehicle,
          parsed.revenueRange,
          parsed.exemptions,
          parsed.dateFirstSale,
          parsed.offeringAmount,
          parsed.offeringIndefinite,
          parsed.amountSold,
          parsed.investorCount,
          input.rawXml,
          input.sourceUrl,
          effectiveIndexDay,
        ],
      );

      if ((upsertRes.rowCount ?? 0) === 0) {
        await client.query(
          `UPDATE "signals".funding_events
           SET deleted_in_sec_index = false, deleted_detected_at = NULL
           WHERE accession_no = $1 AND deleted_in_sec_index = true`,
          [input.accessionNo],
        );
        await client.query('COMMIT');
        return {
          outcome: 'already_exists',
          eventId: null,
          roundRootAccession: input.accessionNo,
          orphanStubCreated: false,
        };
      }

      const row = upsertRes.rows[0]!;
      const eventId = Number(row.id);
      const promoted = !row.inserted_fresh;
      if (promoted) {
        await client.query(`DELETE FROM "signals".funding_related_persons WHERE event_id = $1`, [
          eventId,
        ]);
      }
      await insertRelatedPersons(client, eventId, parsed);
      await client.query('COMMIT');
      return {
        outcome: promoted ? 'promoted_orphan_root' : 'inserted_new',
        eventId,
        roundRootAccession: input.accessionNo,
        orphanStubCreated: false,
      };
    }

    // Amendment (D/A): resolve root D (or create an orphan stub if root has not arrived).
    const rootInfo = await resolveRoundRootForAmendment(client, input);
    const insRes = await client.query<{ id: number }>(
      `INSERT INTO "signals".funding_events (
         accession_no, form_type, filed_date, index_day, cik, company_name, normalized_name,
         entity_type, jurisdiction_inc, year_inc, hq_city, hq_state_or_country,
         industry_group, is_fund, looks_like_vehicle, revenue_range, exemptions,
         date_first_sale, offering_amount, offering_indefinite, amount_sold,
         investor_count, is_amendment, previous_accession_no, round_root_accession,
         orphan_amendment, deleted_in_sec_index, deleted_detected_at, raw_xml, source_url
       )
       VALUES (
         $1, 'D/A', $2::date, $26::date, $3, $4, $5,
         $6, $7, $8, $9, $10,
         $11, $12, $13, $14, $15::text[],
         $16::date, $17, $18, $19,
         $20, true, $21, $22,
         $23, false, NULL, $24, $25
       )
       ON CONFLICT (accession_no) DO NOTHING
       RETURNING id`,
      [
        input.accessionNo,
        input.filedDate,
        parsed.cik,
        parsed.companyName,
        parsed.normalizedName,
        parsed.entityType,
        parsed.jurisdictionInc,
        parsed.yearInc,
        parsed.hqCity,
        parsed.hqStateOrCountry,
        parsed.industryGroup,
        parsed.isFund,
        parsed.looksLikeVehicle,
        parsed.revenueRange,
        parsed.exemptions,
        parsed.dateFirstSale,
        parsed.offeringAmount,
        parsed.offeringIndefinite,
        parsed.amountSold,
        parsed.investorCount,
        parsed.previousAccessionNo,
        rootInfo.roundRootAccession,
        rootInfo.isOrphanSelf,
        input.rawXml,
        input.sourceUrl,
        effectiveIndexDay,
      ],
    );

    if ((insRes.rowCount ?? 0) === 0) {
      await client.query(
        `UPDATE "signals".funding_events
         SET deleted_in_sec_index = false, deleted_detected_at = NULL
         WHERE accession_no = $1 AND deleted_in_sec_index = true`,
        [input.accessionNo],
      );
      await client.query('COMMIT');
      return {
        outcome: 'already_exists',
        eventId: null,
        roundRootAccession: rootInfo.roundRootAccession,
        orphanStubCreated: rootInfo.orphanStubCreated,
      };
    }

    const eventId = Number(insRes.rows[0]!.id);
    await insertRelatedPersons(client, eventId, parsed);
    await client.query('COMMIT');

    return {
      outcome: 'inserted_amendment',
      eventId,
      roundRootAccession: rootInfo.roundRootAccession,
      orphanStubCreated: rootInfo.orphanStubCreated,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Default feed count helper: counts new non-fund Form D notices only
 * (excludes amendments, funds, orphan stubs, and index-deleted rows).
 */
export async function countNewNonFundEvents(pool: Pool): Promise<number> {
  const res = await pool.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM "signals".funding_events
     WHERE form_type = 'D'
       AND NOT orphan_amendment
       AND NOT is_fund
       AND NOT deleted_in_sec_index`,
  );
  return Number(res.rows[0]?.cnt ?? 0);
}
