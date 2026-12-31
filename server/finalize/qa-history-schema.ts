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
 * `finalize_qa_misses`: what QA missed, by `source`. `person`: a change someone
 * marked, `family_run_id` being the first run of its family. `escaped_defect`: a
 * production defect traced to a merged card (`qa-escaped-defects.ts`);
 * `family_run_id` is then the id of the `escaped_defects` link, since a card may
 * have had no run or several, and one run may have several defects. Such a row
 * names no entry of the QA history. `feature_ids` and `files` say which later
 * changes it concerns. `marked_at` is epoch ms.
 *
 * No foreign keys: the records outlive what they are about.
 *
 * Leaf module (no runtime imports) so `db.ts` can apply it. Needs
 * `finalize_runs.qa_outcome` and `qa_runs.finalize_environment_id`.
 */
/** Columns added to finalize_qa_misses after it first shipped, for the db.ts migration. */
export const FINALIZE_QA_MISS_ADDED_COLUMNS = [
  "source TEXT NOT NULL DEFAULT 'person' CHECK (source IN ('person', 'escaped_defect'))",
  "feature_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(feature_ids))",
  "files TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(files))",
];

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
    marked_at         INTEGER NOT NULL,
    ${FINALIZE_QA_MISS_ADDED_COLUMNS.join(',\n    ')}
  );
  CREATE INDEX IF NOT EXISTS idx_finalize_runs_qa
    ON finalize_runs(project_id, started_at) WHERE qa_outcome IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_finalize_runs_retry_of
    ON finalize_runs(retry_of_run_id) WHERE retry_of_run_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_qa_runs_finalize_environment
    ON qa_runs(finalize_environment_id) WHERE finalize_environment_id IS NOT NULL;
`;
