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

/**
 * DDL for repeated-finding check suggestions (see finding-check-suggestions.ts):
 * per-project threshold, and permanent per-pattern dismissals.
 */
export const FINDING_CHECK_SUGGESTIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS finding_check_suggestion_settings (
    project_id         TEXT PRIMARY KEY,
    session_threshold  INTEGER NOT NULL,
    updated_by         TEXT,
    updated_at         INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS finding_check_suggestion_dismissals (
    project_id    TEXT NOT NULL,
    finding_key   TEXT NOT NULL,
    dismissed_by  TEXT,
    dismissed_at  INTEGER NOT NULL,
    PRIMARY KEY (project_id, finding_key)
  );
  CREATE INDEX IF NOT EXISTS idx_correction_checks_finding_key
    ON correction_checks(project_id, finding_key) WHERE finding_key IS NOT NULL;
`;
