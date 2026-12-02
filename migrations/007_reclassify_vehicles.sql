-- Idempotent backfill classification: flag filings with Section 3(c)/3(c)(1)/3(c)(7)
-- exemptions or REIT industry groups as looks_like_vehicle = true while preserving
-- declared is_fund ('Pooled Investment Fund').
UPDATE "signals".funding_events
SET looks_like_vehicle = true
WHERE NOT looks_like_vehicle
  AND (
    EXISTS (
      SELECT 1
      FROM unnest(exemptions) AS ex(val)
      WHERE LOWER(BTRIM(val)) IN ('3c', '3c.1', '3c.7')
    )
    OR COALESCE(industry_group, '') ~* '\mreits?\M'
  );
