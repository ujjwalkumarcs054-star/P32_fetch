import type { Pool, PoolClient } from 'pg';
import type { ParsedFormD } from './parser.js';
import { redactForStorage } from './redact.js';

export interface FilingIngestInput {
  accessionNo: string;
  filedDate: string;
  /** Daily index date where the filing was discovered (earliest index_day preserved via LEAST). */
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
  promotedOrphanStub: boolean;
}

export async function hasNonOrphanFiling(
  pool: Pool,
  accessionNo: string,
  indexDay?: string,
): Promise<boolean> {
  const res = await pool.query<{
    deleted_in_sec_index: boolean;
    index_day: string | null;
  }>(
    `SELECT deleted_in_sec_index, index_day::text AS index_day
     FROM "signals".funding_events
     WHERE accession_no = $1 AND NOT orphan_amendment
     LIMIT 1`,
    [accessionNo],
  );
  if ((res.rowCount ?? 0) === 0) {
    return false;
  }
  const existing = res.rows[0]!;
  const needsUnflag = existing.deleted_in_sec_index;
  const needsEarliestIndexUpdate =
    Boolean(indexDay) && (existing.index_day === null || indexDay! < existing.index_day);

  if (needsUnflag || needsEarliestIndexUpdate) {
    await pool.query(
      `UPDATE "signals".funding_events
       SET
         deleted_in_sec_index = false,
         deleted_detected_at = CASE WHEN deleted_in_sec_index THEN NULL ELSE deleted_detected_at END,
         index_day = COALESCE(LEAST(index_day, $2::date), index_day, $2::date)
       WHERE accession_no = $1
         AND NOT orphan_amendment
         AND (
           deleted_in_sec_index = true
           OR index_day IS NULL
           OR ($2::date IS NOT NULL AND index_day > $2::date)
         )`,
      [accessionNo, indexDay ?? null],
    );
  }
  return true;
}

async function resolveRoundRootForAmendment(
  client: PoolClient,
  input: FilingIngestInput,
): Promise<{ roundRootAccession: string; orphanStubCreated: boolean }> {
  const prevAcc = input.parsed.previousAccessionNo?.trim() || null;
  if (!prevAcc || prevAcc === input.accessionNo) {
    return {
      roundRootAccession: input.accessionNo,
      orphanStubCreated: false,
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
    };
  }

  // Parent root (or prior D/A in a chain) has not been seen yet: create an orphan stub
  // that never counts as a real event and is promoted cleanly when the real filing arrives.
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
  };
}

async function relinkOrphanChainRoot(
  client: PoolClient,
  promotedAccessionNo: string,
  newRootAccessionNo: string,
): Promise<void> {
  await client.query(
    `WITH RECURSIVE chain AS (
       SELECT accession_no
       FROM "signals".funding_events
       WHERE round_root_accession = $1
          OR previous_accession_no = $1
       UNION
       SELECT fe.accession_no
       FROM "signals".funding_events fe
       JOIN chain c ON fe.previous_accession_no = c.accession_no
     )
     UPDATE "signals".funding_events fe
     SET round_root_accession = $2
     FROM chain c
     WHERE fe.accession_no = c.accession_no
       AND fe.accession_no <> $1
       AND fe.round_root_accession IS DISTINCT FROM $2`,
    [promotedAccessionNo, newRootAccessionNo],
  );
}

async function insertRelatedPersons(
  client: PoolClient,
  eventId: number,
  parsed: ParsedFormD,
): Promise<void> {
  // Privacy rule: insert ONLY name and roles (never street addresses). Names are deleted after the
  // retention period (P32_RELATED_PERSON_RETENTION_DAYS, decision #128) by scripts/retention.ts.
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
    // Decision #128: the stored copy never holds a related person's address. The parser already ran on the
    // original XML; only the copy written to raw_xml is redacted.
    const storedXml = redactForStorage(input.rawXml);
    const effectiveIndexDay = input.indexDay ?? input.filedDate;
    const isAmendmentRow = parsed.formType === 'D/A' || parsed.isAmendment;
    const formTypeValue: 'D' | 'D/A' = isAmendmentRow ? 'D/A' : 'D';

    let roundRootAccession = input.accessionNo;
    let orphanStubCreated = false;
    let previousAccessionNo: string | null = null;

    if (isAmendmentRow) {
      const rootInfo = await resolveRoundRootForAmendment(client, input);
      roundRootAccession = rootInfo.roundRootAccession;
      orphanStubCreated = rootInfo.orphanStubCreated;
      previousAccessionNo = parsed.previousAccessionNo?.trim() || null;
    }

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
         $1, $2, $3::date, $4::date, $5, $6, $7,
         $8, $9, $10, $11, $12,
         $13, $14, $15, $16, $17::text[],
         $18::date, $19, $20, $21,
         $22, $23, $24, $25,
         false, false, NULL, $26, $27
       )
       ON CONFLICT (accession_no) DO UPDATE SET
         form_type = EXCLUDED.form_type,
         filed_date = EXCLUDED.filed_date,
         index_day = COALESCE(
           LEAST("signals".funding_events.index_day, EXCLUDED.index_day),
           "signals".funding_events.index_day,
           EXCLUDED.index_day
         ),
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
         is_amendment = EXCLUDED.is_amendment,
         previous_accession_no = EXCLUDED.previous_accession_no,
         round_root_accession = EXCLUDED.round_root_accession,
         orphan_amendment = false,
         deleted_in_sec_index = false,
         deleted_detected_at = NULL,
         raw_xml = EXCLUDED.raw_xml,
         source_url = EXCLUDED.source_url
       WHERE "signals".funding_events.orphan_amendment = true
       RETURNING id, (xmax = 0) AS inserted_fresh`,
      [
        input.accessionNo,
        formTypeValue,
        input.filedDate,
        effectiveIndexDay,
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
        isAmendmentRow,
        previousAccessionNo,
        roundRootAccession,
        storedXml,
        input.sourceUrl,
      ],
    );

    if ((upsertRes.rowCount ?? 0) === 0) {
      await client.query(
        `UPDATE "signals".funding_events
         SET
           deleted_in_sec_index = false,
           deleted_detected_at = CASE WHEN deleted_in_sec_index THEN NULL ELSE deleted_detected_at END,
           index_day = COALESCE(LEAST(index_day, $2::date), index_day, $2::date)
         WHERE accession_no = $1
           AND NOT orphan_amendment
           AND (
             deleted_in_sec_index = true
             OR index_day IS NULL
             OR ($2::date IS NOT NULL AND index_day > $2::date)
           )`,
        [input.accessionNo, effectiveIndexDay],
      );
      await client.query('COMMIT');
      return {
        outcome: 'already_exists',
        eventId: null,
        roundRootAccession,
        orphanStubCreated,
        promotedOrphanStub: false,
      };
    }

    const row = upsertRes.rows[0]!;
    const eventId = Number(row.id);
    const promoted = !row.inserted_fresh;
    if (promoted) {
      await client.query(`DELETE FROM "signals".funding_related_persons WHERE event_id = $1`, [
        eventId,
      ]);
      await relinkOrphanChainRoot(client, input.accessionNo, roundRootAccession);
    }
    await insertRelatedPersons(client, eventId, parsed);
    await client.query('COMMIT');

    return {
      outcome: isAmendmentRow
        ? 'inserted_amendment'
        : promoted
          ? 'promoted_orphan_root'
          : 'inserted_new',
      eventId,
      roundRootAccession,
      orphanStubCreated,
      promotedOrphanStub: promoted,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Default feed count helper: counts ROUNDS (one per root Form D), never filings
 * (excludes amendments, funds, orphan rounds, and index-deleted rounds). Uses the same
 * funding_rounds_v definition as the feed, so a D with any number of D/As counts once.
 */
export async function countNewNonFundEvents(pool: Pool): Promise<number> {
  const res = await pool.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM "signals".funding_rounds_v
     WHERE NOT orphan_amendment
       AND NOT is_fund
       AND NOT deleted_in_sec_index`,
  );
  return Number(res.rows[0]?.cnt ?? 0);
}
