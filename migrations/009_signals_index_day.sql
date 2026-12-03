-- Phase 10 fix: Track the SEC daily index date (index_day) separately from filing's filed_date.
ALTER TABLE "signals".funding_events
  ADD COLUMN IF NOT EXISTS index_day DATE;

CREATE INDEX IF NOT EXISTS idx_signals_funding_events_index_day
  ON "signals".funding_events (index_day DESC)
  WHERE NOT orphan_amendment;

-- Idempotently backfill existing rows from the initial 2026-12-01 collection run.
UPDATE "signals".funding_events
SET index_day = DATE '2026-12-01'
WHERE index_day IS NULL
  AND NOT orphan_amendment
  AND EXISTS (
    SELECT 1
    FROM "signals".collector_runs
    WHERE day = DATE '2026-12-01'
      AND run_type = 'daily'
      AND status IN ('ok', 'partial_failure')
  );

-- Expose index_day at the end of public read-only views with no other view changes.
CREATE OR REPLACE VIEW "signals".funding_events_public_v AS
SELECT
  id,
  accession_no,
  form_type,
  filed_date,
  cik,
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
  investor_count,
  is_amendment,
  previous_accession_no,
  round_root_accession,
  orphan_amendment,
  deleted_in_sec_index,
  deleted_detected_at,
  domain,
  domain_confidence,
  domain_source,
  source_url,
  first_seen_at,
  domain_corroborating_signals,
  index_day
FROM "signals".funding_events;

CREATE OR REPLACE VIEW "signals".funding_rounds_v AS
SELECT DISTINCT ON (round_root_accession)
  id,
  accession_no,
  form_type,
  filed_date,
  cik,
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
  investor_count,
  is_amendment,
  previous_accession_no,
  round_root_accession,
  orphan_amendment,
  deleted_in_sec_index,
  deleted_detected_at,
  domain,
  domain_confidence,
  domain_source,
  source_url,
  first_seen_at,
  domain_corroborating_signals,
  index_day
FROM "signals".funding_events
ORDER BY round_root_accession, filed_date DESC, is_amendment DESC, id DESC;
