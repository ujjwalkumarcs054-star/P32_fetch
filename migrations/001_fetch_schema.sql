DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'fetch') THEN
    CREATE SCHEMA "fetch";
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS "fetch".schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "fetch".api_tokens (
  id BIGSERIAL PRIMARY KEY,
  caller_name TEXT NOT NULL UNIQUE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  requests_per_minute INTEGER NOT NULL DEFAULT 60,
  render_budget_per_day INTEGER NOT NULL DEFAULT 100,
  allowed_modes TEXT[] NOT NULL DEFAULT ARRAY['static']::TEXT[],
  max_bytes INTEGER NOT NULL DEFAULT 5242880,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "fetch".fetch_logs (
  id TEXT PRIMARY KEY,
  caller_name TEXT NOT NULL,
  requested_url TEXT NOT NULL,
  final_url TEXT,
  status INTEGER,
  mode_used TEXT NOT NULL,
  content_type TEXT,
  bytes INTEGER NOT NULL DEFAULT 0,
  truncated BOOLEAN NOT NULL DEFAULT false,
  dns_ms INTEGER,
  total_ms INTEGER NOT NULL,
  content_hash TEXT,
  text_hash TEXT,
  error_code TEXT,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fetch_logs_fetched_at
  ON "fetch".fetch_logs (fetched_at);

CREATE INDEX IF NOT EXISTS idx_fetch_logs_caller_fetched_at
  ON "fetch".fetch_logs (caller_name, fetched_at);
