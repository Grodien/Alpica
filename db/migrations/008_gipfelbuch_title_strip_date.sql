-- =============================================================================
-- Strip the trailing date from existing Gipfelbuch titles
-- =============================================================================
--
-- Gipfelbuch titles used to be stored with the tour date appended, e.g.
-- "Schilt (2299m), 01.02.2026". The date is already stored in `report_date`
-- and shown by the UI, so it appeared twice. The crawler now strips it on
-- import (cleanTitle() in crawler/src/gipfelbuch.js); this one-time migration
-- cleans up the rows that were imported before that change.
--
-- Only a trailing "DD.MM.YYYY" / "DD.MM.YY" (with an optional leading
-- separator such as "," or "-") is removed. Idempotent: rows without a trailing
-- date don't match the WHERE clause, so re-running changes nothing.
-- Other sources and raw_reports payloads are not touched.

UPDATE reports
SET title = TRIM(REGEXP_REPLACE(
  title,
  '[[:space:]]*[,–—-]?[[:space:]]*[0-9]{1,2}[.][0-9]{1,2}[.]([0-9]{4}|[0-9]{2})[[:space:]]*$',
  ''
))
WHERE source = 'gipfelbuch'
  AND title REGEXP '[0-9]{1,2}[.][0-9]{1,2}[.]([0-9]{4}|[0-9]{2})[[:space:]]*$'
  -- Never blank a title: skip rows that consist of nothing but a date.
  AND title NOT REGEXP '^[[:space:]]*[0-9]{1,2}[.][0-9]{1,2}[.]([0-9]{4}|[0-9]{2})[[:space:]]*$';
