ALTER TABLE "signals".funding_events
  ADD COLUMN IF NOT EXISTS deleted_in_sec_index BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_detected_at TIMESTAMPTZ;

ALTER TABLE "signals".collector_runs
  ADD COLUMN IF NOT EXISTS run_type TEXT NOT NULL DEFAULT 'daily',
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ok',
  ADD COLUMN IF NOT EXISTS error_summary TEXT;

CREATE INDEX IF NOT EXISTS idx_signals_funding_events_filed_active
  ON "signals".funding_events (filed_date, deleted_in_sec_index)
  WHERE NOT orphan_amendment;

-- Single-row cross-process SEC rate limiter state (3 req/s hard cap + shared 403/429 pause).
CREATE TABLE IF NOT EXISTS "signals".sec_rate_limit_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_slot_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity',
  pause_until TIMESTAMPTZ NOT NULL DEFAULT '-infinity'
);

INSERT INTO "signals".sec_rate_limit_state (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

DROP VIEW IF EXISTS "signals".funding_rounds_v;

CREATE VIEW "signals".funding_rounds_v AS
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
