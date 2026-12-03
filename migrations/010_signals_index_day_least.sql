-- Phase 10 follow-up migration 010:
-- Enforce earliest index_day (LEAST of existing and new) idempotently across
-- signals.funding_events, clear any stray index_day on unpromoted orphan stubs,
-- and normalize any legacy non-orphan rows missing index_day when a daily run exists.

UPDATE "signals".funding_events
SET index_day = NULL
WHERE orphan_amendment = true
  AND raw_xml = '<orphan-stub/>'
  AND index_day IS NOT NULL;

UPDATE "signals".funding_events fe
SET index_day = fe.filed_date
WHERE fe.orphan_amendment = false
  AND fe.index_day IS NULL
  AND EXISTS (
    SELECT 1
    FROM "signals".collector_runs cr
    WHERE cr.day = fe.filed_date
      AND cr.run_type = 'daily'
  );

CREATE OR REPLACE FUNCTION "signals".enforce_funding_events_earliest_index_day()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.index_day IS NOT NULL AND NEW.index_day IS NOT NULL THEN
      NEW.index_day := LEAST(OLD.index_day, NEW.index_day);
    ELSIF OLD.index_day IS NOT NULL AND NEW.index_day IS NULL AND NOT COALESCE(NEW.orphan_amendment, false) THEN
      NEW.index_day := OLD.index_day;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_funding_events_earliest_index_day ON "signals".funding_events;
CREATE TRIGGER trg_funding_events_earliest_index_day
BEFORE UPDATE OF index_day ON "signals".funding_events
FOR EACH ROW
EXECUTE FUNCTION "signals".enforce_funding_events_earliest_index_day();
