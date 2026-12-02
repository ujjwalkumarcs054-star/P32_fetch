-- Phase 7: Per-token scopes on fetch.api_tokens and strict read-only public views for signals_ro.
ALTER TABLE "fetch".api_tokens
  ADD COLUMN IF NOT EXISTS scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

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
  first_seen_at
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
  first_seen_at
FROM "signals".funding_events
ORDER BY round_root_accession, filed_date DESC, is_amendment DESC, id DESC;

CREATE OR REPLACE VIEW "signals".collector_status_v AS
SELECT
  id,
  day,
  run_type,
  status,
  rows_by_type,
  fetched,
  parsed,
  failed,
  duration_ms,
  CASE
    WHEN error_summary IS NULL THEN NULL
    ELSE regexp_replace(error_summary, 'postgres(?:ql)?://[^\s''"]+', '[REDACTED_DB_URL]', 'gi')
  END AS error_summary,
  ran_at
FROM "signals".collector_runs;
