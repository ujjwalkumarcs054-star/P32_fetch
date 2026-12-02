DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'signals') THEN
    CREATE SCHEMA "signals";
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS "signals".funding_events (
  id BIGSERIAL PRIMARY KEY,
  accession_no TEXT NOT NULL UNIQUE,
  form_type TEXT NOT NULL CHECK (form_type IN ('D', 'D/A')),
  filed_date DATE NOT NULL,
  cik TEXT NOT NULL,
  company_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  entity_type TEXT,
  jurisdiction_inc TEXT,
  year_inc INTEGER,
  hq_city TEXT,
  hq_state_or_country TEXT,
  industry_group TEXT,
  is_fund BOOLEAN NOT NULL DEFAULT false,
  looks_like_vehicle BOOLEAN NOT NULL DEFAULT false,
  revenue_range TEXT,
  exemptions TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  date_first_sale DATE,
  offering_amount NUMERIC,
  offering_indefinite BOOLEAN NOT NULL DEFAULT false,
  amount_sold NUMERIC,
  investor_count INTEGER,
  is_amendment BOOLEAN NOT NULL DEFAULT false,
  previous_accession_no TEXT,
  round_root_accession TEXT NOT NULL,
  orphan_amendment BOOLEAN NOT NULL DEFAULT false,
  domain TEXT,
  domain_confidence TEXT NOT NULL DEFAULT 'none' CHECK (domain_confidence IN ('none', 'guess', 'verified')),
  domain_source TEXT,
  raw_xml TEXT NOT NULL,
  source_url TEXT NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_signals_funding_events_filed_date
  ON "signals".funding_events (filed_date DESC);

CREATE INDEX IF NOT EXISTS idx_signals_funding_events_cik
  ON "signals".funding_events (cik);

CREATE INDEX IF NOT EXISTS idx_signals_funding_events_round_root
  ON "signals".funding_events (round_root_accession);

CREATE INDEX IF NOT EXISTS idx_signals_funding_events_nonfund_industry
  ON "signals".funding_events (is_fund, industry_group, filed_date DESC);

-- Deliberately stores ONLY name and roles (never street addresses or home contact info).
CREATE TABLE IF NOT EXISTS "signals".funding_related_persons (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL REFERENCES "signals".funding_events(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  roles TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[]
);

CREATE INDEX IF NOT EXISTS idx_signals_related_persons_event_id
  ON "signals".funding_related_persons (event_id);

CREATE TABLE IF NOT EXISTS "signals".collector_runs (
  id BIGSERIAL PRIMARY KEY,
  day DATE NOT NULL,
  rows_by_type JSONB NOT NULL DEFAULT '{}'::JSONB,
  fetched INTEGER NOT NULL DEFAULT 0,
  parsed INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  ran_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_signals_collector_runs_day
  ON "signals".collector_runs (day DESC, ran_at DESC);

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
  domain,
  domain_confidence,
  domain_source,
  source_url,
  first_seen_at
FROM "signals".funding_events
ORDER BY round_root_accession, filed_date DESC, is_amendment DESC, id DESC;
