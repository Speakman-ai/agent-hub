import type Database from 'better-sqlite3';
import { CHECK_PROPOSAL_TRIGGERS, PROPOSED_CHECK_KINDS } from '../shared/utils/checkProposals.js';

const inList = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ');

/**
 * DDL for `correction_checks`. Rows of `source_type` `message` and `finding` are
 * checks a person started (see correction-checks.ts) and always have a session.
 *
 * Rows of `source_type` `proposal` are checks the Hub proposed (see
 * check-proposals.ts): `source_id` is the root cause, `trigger_kind` what noticed
 * it, and `evidence` a JSON array of `CheckProposalEvidence`. They begin as
 * `proposed`, and a person makes them `started` or `dismissed`. They have no
 * `session_id`: their session is that of the card `card_id`. At most one per root
 * cause is open. Times are epoch milliseconds.
 */
const correctionChecksTable = (name: string): string => `
  CREATE TABLE IF NOT EXISTS ${name} (
    id            TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL,
    source_type   TEXT NOT NULL CHECK (source_type IN ('message', 'finding', 'proposal')),
    source_id     TEXT NOT NULL,
    finding_key   TEXT,
    session_id    TEXT UNIQUE,
    rule_name     TEXT,
    status        TEXT NOT NULL DEFAULT 'started'
                  CHECK (status IN ('proposed', 'started', 'shipped', 'dismissed')),
    created_by    TEXT,
    created_at    INTEGER NOT NULL,
    shipped_at    INTEGER,
    trigger_kind  TEXT CHECK (trigger_kind IS NULL OR trigger_kind IN (${inList(CHECK_PROPOSAL_TRIGGERS)})),
    check_kind    TEXT CHECK (check_kind IS NULL OR check_kind IN (${inList(PROPOSED_CHECK_KINDS)})),
    title         TEXT,
    mistake       TEXT,
    check_text    TEXT,
    evidence      TEXT CHECK (evidence IS NULL OR json_valid(evidence)),
    card_id       TEXT,
    approved_at   INTEGER,
    dismissed_at  INTEGER,
    decided_by    TEXT,
    CHECK (session_id IS NOT NULL OR source_type = 'proposal')
  );
`;

export const CORRECTION_CHECKS_SCHEMA = `
  ${correctionChecksTable('correction_checks')}
  CREATE INDEX IF NOT EXISTS idx_correction_checks_project_created
    ON correction_checks(project_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_correction_checks_source
    ON correction_checks(source_type, source_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_correction_checks_open_proposal
    ON correction_checks(project_id, trigger_kind, source_id)
    WHERE source_type = 'proposal' AND status IN ('proposed', 'started');
  CREATE INDEX IF NOT EXISTS idx_correction_checks_card
    ON correction_checks(card_id) WHERE card_id IS NOT NULL;
`;

/**
 * A table from before proposals, or whose CHECK does not know every trigger, is
 * rebuilt, because SQLite cannot change a CHECK or NOT NULL in place. The previous
 * release still works on the result: it names its columns when it writes, and
 * `session_id` stays unique for its upsert.
 */
export function migrateCorrectionChecks(db: Database.Database): void {
  const columns = (db.pragma('table_info(correction_checks)') as Array<{ name: string }>).map(
    (c) => c.name,
  );
  if (columns.length === 0) return;
  const sql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'correction_checks'")
    .pluck()
    .get() as string;
  if (CHECK_PROPOSAL_TRIGGERS.every((trigger) => sql.includes(`'${trigger}'`))) return;
  db.transaction(() => {
    db.exec(`
      DROP TABLE IF EXISTS correction_checks_new;
      ${correctionChecksTable('correction_checks_new')}
    `);
    const known = db.pragma('table_info(correction_checks_new)') as Array<{ name: string }>;
    const kept = known
      .map((c) => c.name)
      .filter((name) => columns.includes(name))
      .join(', ');
    db.exec(`
      INSERT INTO correction_checks_new (${kept}) SELECT ${kept} FROM correction_checks;
      DROP TABLE correction_checks;
      ALTER TABLE correction_checks_new RENAME TO correction_checks;
    `);
  })();
}

/**
 * What the proposals are made from (learning-triggers.ts).
 *
 * chat_rules: a sentence in which a person told an agent a rule, redacted, stored
 * when the message is handled. No other part of the message is kept. `sweepChatRules`
 * deletes rows after 30 days, once the session is archived, and once the project has
 * the reflector off.
 *
 * check_proposal_runs: one row per attempt to turn a root cause into a check.
 * `model_ran` counts toward the daily limits, as in `reflector_runs`.
 * `evidence_at` is the time of the newest occurrence the attempt saw: a root cause
 * the model found nothing for is only tried again after a newer one.
 */
export const LEARNING_SCHEMA = `
  CREATE TABLE IF NOT EXISTS chat_rules (
    message_id    TEXT PRIMARY KEY,
    project_id    TEXT NOT NULL,
    session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    sentence      TEXT NOT NULL,
    asks_for_rule INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_rules_project ON chat_rules(project_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_chat_rules_session ON chat_rules(session_id);
  CREATE TABLE IF NOT EXISTS check_proposal_runs (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    root_cause   TEXT NOT NULL,
    status       TEXT NOT NULL,
    model_ran    INTEGER NOT NULL DEFAULT 0,
    evidence_at  INTEGER NOT NULL,
    detail       TEXT,
    created_at   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_check_proposal_runs_project
    ON check_proposal_runs(project_id, created_at);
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
