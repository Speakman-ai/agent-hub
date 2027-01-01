/**
 * Tables of the security checks of projects created with the self-running option. No
 * other project ever has a row in them.
 *
 * `security_check_state`: when the project was last scanned automatically, and after
 * which production deploy.
 *
 * `security_finding_work`: what the Hub knows of each finding beyond the scanner tables:
 * since when it is open, when it was closed, its card, and how far its automatic fix is
 * (`security-findings.ts`, `security-fixes.ts`).
 *
 * `evidence_events`: what the evidence log would otherwise lose, because the place that
 * holds it only keeps the newest state (`security-evidence-log.ts`). Rows are added and
 * never changed: a trigger refuses it. They go when the retention period is over or the
 * project is deleted.
 *
 * `evidence_settings.since`: nothing from before then is in the log, whatever other tables
 * still hold. It only moves forward: when a deleted project had this id, and when the
 * retention period is changed.
 */
export const SECURITY_EVIDENCE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS security_check_state (
    project_id    TEXT PRIMARY KEY,
    scanned_at    INTEGER NOT NULL,
    deployment_id TEXT
  );

  CREATE TABLE IF NOT EXISTS security_finding_work (
    project_id   TEXT NOT NULL,
    finding_id   TEXT NOT NULL,
    kind         TEXT NOT NULL CHECK (kind IN ('dependency', 'scan')),
    category     TEXT NOT NULL,
    severity     TEXT NOT NULL,
    title        TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('open', 'fixed', 'dismissed')),
    opened_at    INTEGER NOT NULL,
    closed_at    INTEGER,
    last_seen_at INTEGER NOT NULL,
    agent_fixes  INTEGER NOT NULL DEFAULT 1,
    card_id      TEXT,
    fix_state    TEXT CHECK (fix_state IS NULL OR fix_state IN
                   ('waiting', 'asked', 'running', 'merged', 'next_epic', 'person')),
    fix_note     TEXT,
    attempts     INTEGER NOT NULL DEFAULT 0,
    session_id   TEXT,
    idle_ms      INTEGER NOT NULL DEFAULT 0,
    retry_at     INTEGER NOT NULL DEFAULT 0,
    merged_at    INTEGER,
    approval_id  TEXT,
    approved     INTEGER NOT NULL DEFAULT 0,
    fix_standing TEXT,
    fix_live     INTEGER,
    notice       TEXT,
    PRIMARY KEY (project_id, finding_id)
  );
  CREATE INDEX IF NOT EXISTS idx_security_finding_work_card
    ON security_finding_work(card_id) WHERE card_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS evidence_events (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    at         INTEGER NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('scan', 'finding', 'autonomy')),
    source_key TEXT NOT NULL,
    data       TEXT NOT NULL CHECK (json_valid(data)),
    UNIQUE (project_id, source_key)
  );
  CREATE INDEX IF NOT EXISTS idx_evidence_events_project ON evidence_events(project_id, at);
  CREATE TRIGGER IF NOT EXISTS evidence_events_never_change
    BEFORE UPDATE ON evidence_events
    BEGIN SELECT RAISE(ABORT, 'evidence is never changed'); END;

  CREATE TABLE IF NOT EXISTS evidence_settings (
    project_id     TEXT PRIMARY KEY,
    retention_days INTEGER,
    since          INTEGER
  );
`;
