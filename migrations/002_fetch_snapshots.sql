CREATE TABLE IF NOT EXISTS "fetch".snapshots (
  id TEXT PRIMARY KEY,
  fetch_id TEXT NOT NULL,
  snapshot_key TEXT NOT NULL,
  caller_name TEXT NOT NULL,
  url TEXT NOT NULL,
  final_url TEXT,
  status INTEGER NOT NULL,
  title TEXT,
  text_gzip BYTEA NOT NULL,
  headers_json JSONB NOT NULL,
  content_hash TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  raw_html_gzip BYTEA,
  raw_html_expires_at TIMESTAMPTZ,
  screenshot_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_snapshots_caller_key_created
  ON "fetch".snapshots (caller_name, snapshot_key, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_snapshots_created_at
  ON "fetch".snapshots (created_at);

CREATE TABLE IF NOT EXISTS "fetch".screenshots (
  id TEXT PRIMARY KEY,
  caller_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  bytes BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_screenshots_created_at
  ON "fetch".screenshots (created_at);

CREATE TABLE IF NOT EXISTS "fetch".caller_rate_windows (
  caller_name TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (caller_name, window_start)
);

CREATE INDEX IF NOT EXISTS idx_caller_rate_windows_start
  ON "fetch".caller_rate_windows (window_start);

CREATE TABLE IF NOT EXISTS "fetch".caller_daily_renders (
  caller_name TEXT NOT NULL,
  day_utc DATE NOT NULL,
  render_count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (caller_name, day_utc)
);
