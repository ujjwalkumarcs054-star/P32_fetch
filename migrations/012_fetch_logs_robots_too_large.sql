-- Phase 11 pre-review cleanup, migration 012:
-- Allow the bounded robots_reason value 'robots_too_large' (robots.txt over the size cap) on "fetch".fetch_logs.
-- Idempotent: drops the existing check constraint if present, then adds the superset constraint (all values from
-- migration 011 plus robots_too_large). Existing rows always satisfy the superset, so validation succeeds.
-- Re-running this file leaves the same constraint in place.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_fetch_logs_robots_reason'
      AND conrelid = '"fetch".fetch_logs'::regclass
  ) THEN
    ALTER TABLE "fetch".fetch_logs
      DROP CONSTRAINT chk_fetch_logs_robots_reason;
  END IF;

  ALTER TABLE "fetch".fetch_logs
    ADD CONSTRAINT chk_fetch_logs_robots_reason
    CHECK (
      robots_reason IS NULL OR robots_reason IN (
        'disallow_user_agent',
        'disallow_wildcard',
        'denylist',
        'robots_http_401_403',
        'robots_http_429',
        'robots_http_5xx',
        'robots_http_other',
        'robots_timeout',
        'robots_connection_error',
        'robots_too_large'
      )
    );
END
$$;
