-- Phase 10 follow-up migration 011:
-- Add bounded robots_reason sub-reason column on "fetch".fetch_logs (no free text, URLs, or bodies).

ALTER TABLE "fetch".fetch_logs
  ADD COLUMN IF NOT EXISTS robots_reason TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_fetch_logs_robots_reason'
      AND conrelid = '"fetch".fetch_logs'::regclass
  ) THEN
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
          'robots_connection_error'
        )
      );
  END IF;
END
$$;
