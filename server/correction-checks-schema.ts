/** DDL for `correction_checks` (see correction-checks.ts). */
export const CORRECTION_CHECKS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS correction_checks (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL,
    source_type   TEXT NOT NULL CHECK (source_type IN ('message', 'finding')),
    source_id     TEXT NOT NULL,
    finding_key   TEXT,
    session_id    TEXT NOT NULL UNIQUE,
    rule_name     TEXT,
    status        TEXT NOT NULL DEFAULT 'started' CHECK (status IN ('started', 'shipped')),
    created_by    TEXT,
    created_at    INTEGER NOT NULL,
    shipped_at    INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_correction_checks_project_created
    ON correction_checks(project_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_correction_checks_source
    ON correction_checks(source_type, source_id);
`;
