/**
 * `finalize_qa_environments`: one row per environment booted for a Finalize QA
 * run or a readiness check, keyed by (run, commit, attempt). The row is written, with its deadline
 * and runner ref, before anything is started, so a Hub restart can always find
 * and stop what it describes.
 *
 * `status` is the outcome QA sees; `cleanup` tracks the resources separately:
 *   none    nothing has asked for a teardown yet
 *   pending teardown wanted, not confirmed (retried at `cleanup_next_at`)
 *   done    container, volume and checkout confirmed gone, or never created
 * `cleanup_since` is when the teardown was first wanted.
 *
 * `waiting_reason` is set while the environment waits for a slot (see
 * qa-environment-slots.ts); nothing has been created for it then. `launched_at`
 * is when it got one, and `deadline_at` counts from there.
 *
 * `ports` is a JSON array of the app's ports, null when it has only one.
 *
 * `owner_kind` says what `run_id` names: a Finalize run, or a readiness check
 * (`qa_readiness_checks`, see qa-readiness.ts).
 *
 * `run_id` has no foreign key on purpose: a row whose run is missing is one the
 * reconciler has to clean up. The row and its `log` stay after cleanup.
 * Timestamps are epoch ms.
 *
 * Leaf module (no runtime imports) so `db.ts` can apply it.
 */
import type Database from 'better-sqlite3';

export const FINALIZE_QA_ENVIRONMENTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS finalize_qa_environments (
    id               TEXT PRIMARY KEY,
    run_id           TEXT NOT NULL,
    session_id       TEXT,
    project_id       TEXT NOT NULL,
    org_id           TEXT NOT NULL,
    head_sha         TEXT NOT NULL,
    attempt          INTEGER NOT NULL,
    source           TEXT NOT NULL,
    runner_kind      TEXT NOT NULL CHECK(runner_kind IN ('local','remote')),
    runner_ref       TEXT NOT NULL,
    status           TEXT NOT NULL
                     CHECK(status IN ('pending','starting','ready','failed','lost','stopped')),
    detail           TEXT,
    upstream_host    TEXT,
    upstream_port    INTEGER,
    stop_reason      TEXT,
    log              TEXT NOT NULL DEFAULT '',
    log_cursor       INTEGER NOT NULL DEFAULT -1,
    deadline_at      INTEGER NOT NULL,
    cleanup          TEXT NOT NULL DEFAULT 'none' CHECK(cleanup IN ('none','pending','done')),
    cleanup_attempts INTEGER NOT NULL DEFAULT 0,
    cleanup_next_at  INTEGER,
    cleanup_error    TEXT,
    cleanup_since    INTEGER,
    created_at       INTEGER NOT NULL,
    ready_at         INTEGER,
    settled_at       INTEGER,
    ports            TEXT,
    cleaned_up_at    INTEGER,
    waiting_reason   TEXT,
    launched_at      INTEGER,
    owner_kind       TEXT NOT NULL DEFAULT 'finalize_run'
                     CHECK(owner_kind IN ('finalize_run','readiness_check')),
    UNIQUE(run_id, head_sha, attempt)
  );
  CREATE INDEX IF NOT EXISTS idx_finalize_qa_environments_owed
    ON finalize_qa_environments(created_at) WHERE cleanup != 'done';
  CREATE INDEX IF NOT EXISTS idx_finalize_qa_environments_session
    ON finalize_qa_environments(session_id);
`;

/** Add columns to databases created before them. Idempotent. */
export function migrateFinalizeQaEnvironmentsColumns(db: Database.Database): void {
  const cols = db.prepare('PRAGMA table_info(finalize_qa_environments)').all() as Array<{
    name: string;
  }>;
  const add = (name: string, type: string): boolean => {
    if (cols.some((c) => c.name === name)) return false;
    db.exec(`ALTER TABLE finalize_qa_environments ADD COLUMN ${name} ${type}`);
    return true;
  };
  add('ports', 'TEXT');
  add('waiting_reason', 'TEXT');
  add(
    'owner_kind',
    `TEXT NOT NULL DEFAULT 'finalize_run'
       CHECK(owner_kind IN ('finalize_run','readiness_check'))`,
  );
  if (add('launched_at', 'INTEGER')) {
    db.exec('UPDATE finalize_qa_environments SET launched_at = created_at');
  }
  if (add('cleanup_since', 'INTEGER')) {
    db.exec(
      `UPDATE finalize_qa_environments SET cleanup_since = COALESCE(settled_at, created_at)
        WHERE cleanup = 'pending'`,
    );
  }
}
