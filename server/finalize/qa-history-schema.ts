/**
 * `finalize_qa_rounds`: every finished round of Finalize QA as people saw it.
 * The timeline has the same record, but goes when the session is purged, and
 * `finalize_runs.qa_outcome` only holds the newest round. Rounds that are not
 * here are rebuilt when they are read (qa-history.ts).
 *
 * `progress` is a `FinalizeQaProgress`. `change_name` is what the change was
 * called then, for when its card, pull request and session are gone.
 * `recorded_at` (epoch ms) is that of the round's outcome.
 *
 * `finalize_qa_misses`: the changes a person marked as missed by QA, by the
 * first run of the family. `marked_at` is epoch ms.
 *
 * No foreign keys: the records outlive what they are about.
 *
 * Leaf module (no runtime imports) so `db.ts` can apply it. Needs
 * `finalize_runs.qa_outcome` and `qa_runs.finalize_environment_id`.
 */
export const FINALIZE_QA_HISTORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS finalize_qa_rounds (
    run_id      TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    project_id  TEXT NOT NULL,
    change_name TEXT,
    progress    TEXT NOT NULL CHECK (json_valid(progress)),
    PRIMARY KEY (run_id, recorded_at)
  );
  CREATE TABLE IF NOT EXISTS finalize_qa_misses (
    family_run_id     TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL,
    note              TEXT NOT NULL DEFAULT '',
    marked_by_user_id TEXT,
    marked_at         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_finalize_runs_qa
    ON finalize_runs(project_id, started_at) WHERE qa_outcome IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_finalize_runs_retry_of
    ON finalize_runs(retry_of_run_id) WHERE retry_of_run_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_qa_runs_finalize_environment
    ON qa_runs(finalize_environment_id) WHERE finalize_environment_id IS NOT NULL;
`;
