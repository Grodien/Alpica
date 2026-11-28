-- =============================================================================
-- Attribution / licence metadata (Skida + Regobs partner data)
-- =============================================================================

-- Some sources (Skida Partner API, Regobs/Varsom under NLOD 2.0) require us to
-- show credit, a licence link and a link to the original observation. These
-- are stored per report so the UI can render them without source-specific code.
--   source_url  original observation (e.g. regobs.no), in addition to `url`
--   license     short licence name, e.g. "NLOD 2.0"
--   license_url link to the licence text
--   attribution ready-made credit text, e.g. "Observation by X via Regobs / Varsom"
ALTER TABLE reports
  ADD COLUMN source_url  VARCHAR(1024) NULL AFTER url,
  ADD COLUMN license     VARCHAR(128)  NULL AFTER source_url,
  ADD COLUMN license_url VARCHAR(1024) NULL AFTER license,
  ADD COLUMN attribution VARCHAR(512)  NULL AFTER license_url;
