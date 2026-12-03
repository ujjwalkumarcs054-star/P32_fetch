-- Phase 10: Track per-filing fetch/parse failure attempts and permanent failures (3+ failed attempts)
CREATE TABLE IF NOT EXISTS "signals".collector_filing_failures (
  accession_no TEXT PRIMARY KEY,
  day DATE NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  permanent_failure BOOLEAN NOT NULL DEFAULT false,
  last_status TEXT,
  last_error TEXT,
  first_failed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_failed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_signals_collector_failures_perm_day
  ON "signals".collector_filing_failures (day, permanent_failure);

CREATE OR REPLACE VIEW "signals".collector_permanent_failures_v AS
SELECT
  accession_no,
  day,
  attempt_count,
  permanent_failure,
  last_status,
  CASE
    WHEN last_error IS NULL THEN NULL
    ELSE regexp_replace(
      regexp_replace(last_error, 'https://hooks\.slack\.com/[^\s''"]+', 'https://hooks.slack.com/[REDACTED_WEBHOOK]', 'gi'),
      'postgres(?:ql)?://[^\s''"]+',
      '[REDACTED_DB_URL]',
      'gi'
    )
  END AS last_error,
  first_failed_at,
  last_failed_at
FROM "signals".collector_filing_failures
WHERE permanent_failure = true;
