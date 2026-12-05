-- Phase 11 small fix (spec 3.4 / 4.4): a funding event is a Form D. A D/A is a revision of its round and
-- never its own row.
--
-- funding_rounds_v now returns ONE row per round, identified by the round root D:
--   * identity, status flags, domain and first_seen_at come from the root D
--     (domain-verify only writes domains onto form_type = 'D' rows, so a D/A never carries one);
--   * filed_date is the root D's filing date, so ordering, cursors and since/until do not move when an amendment arrives;
--   * issuer fields and amounts are the chain's LATEST values (latest non-orphan, non-deleted filing in the chain;
--     the root itself when there is no revision);
--   * latest_revision_accession and revision_count describe the non-orphan, non-deleted D/As of the chain.
-- Orphan rounds (root is an orphan stub) carry orphan_amendment = true from the root, so they stay out of the default feed.
-- A chain whose root is itself a D/A (a D/A that names no previous filing) has no root D and is not a round.
--
-- CREATE OR REPLACE VIEW keeps the existing columns (names, types, order) and the signals_ro grant; the two new
-- columns are appended at the end. Idempotent: running it twice changes nothing.
CREATE OR REPLACE VIEW "signals".funding_rounds_v AS
WITH latest AS (
  SELECT DISTINCT ON (round_root_accession)
    round_root_accession,
    company_name,
    normalized_name,
    entity_type,
    jurisdiction_inc,
    year_inc,
    hq_city,
    hq_state_or_country,
    industry_group,
    is_fund,
    looks_like_vehicle,
    revenue_range,
    exemptions,
    date_first_sale,
    offering_amount,
    offering_indefinite,
    amount_sold,
    investor_count
  FROM "signals".funding_events
  ORDER BY
    round_root_accession,
    deleted_in_sec_index ASC,
    orphan_amendment ASC,
    filed_date DESC,
    is_amendment DESC,
    id DESC
),
revisions AS (
  SELECT DISTINCT ON (round_root_accession)
    round_root_accession,
    accession_no AS latest_revision_accession,
    count(*) OVER (PARTITION BY round_root_accession)::integer AS revision_count
  FROM "signals".funding_events
  WHERE form_type = 'D/A'
    AND NOT orphan_amendment
    AND NOT deleted_in_sec_index
  ORDER BY round_root_accession, filed_date DESC, id DESC
)
SELECT
  r.id,
  r.accession_no,
  r.form_type,
  r.filed_date,
  r.cik,
  l.company_name,
  l.normalized_name,
  l.entity_type,
  l.jurisdiction_inc,
  l.year_inc,
  l.hq_city,
  l.hq_state_or_country,
  l.industry_group,
  l.is_fund,
  l.looks_like_vehicle,
  l.revenue_range,
  l.exemptions,
  l.date_first_sale,
  l.offering_amount,
  l.offering_indefinite,
  l.amount_sold,
  l.investor_count,
  r.is_amendment,
  r.previous_accession_no,
  r.round_root_accession,
  r.orphan_amendment,
  r.deleted_in_sec_index,
  r.deleted_detected_at,
  r.domain,
  r.domain_confidence,
  r.domain_source,
  r.source_url,
  r.first_seen_at,
  r.domain_corroborating_signals,
  r.index_day,
  rv.latest_revision_accession,
  COALESCE(rv.revision_count, 0) AS revision_count
FROM "signals".funding_events r
JOIN latest l ON l.round_root_accession = r.round_root_accession
LEFT JOIN revisions rv ON rv.round_root_accession = r.round_root_accession
WHERE r.accession_no = r.round_root_accession
  AND r.form_type = 'D';
