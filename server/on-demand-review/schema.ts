/**
 * On-demand reviews: a review of a session's current changes that a person
 * asked for, outside Finalize. Kept apart from `finalize_runs` and the review
 * history tables so an on-demand review never counts as a Finalize round, a
 * run, or a finding in the project's review statistics. Findings keep the
 * reviewer thread shape (file, lines, body) so the same renderers read them.
 *
 * Kept import-free so db.ts can create the tables without loading the store.
 */
export const ON_DEMAND_REVIEW_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS on_demand_reviews (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    status TEXT NOT NULL,
    verdict TEXT,
    started_by TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    base_branch TEXT,
    base_sha TEXT,
    head_sha TEXT,
    message TEXT,
    base_note TEXT,
    ran_on TEXT,
    changed_file_count INTEGER,
    partial INTEGER NOT NULL DEFAULT 0,
    changes_in_progress INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS on_demand_reviews_session
    ON on_demand_reviews(session_id, started_at DESC);
  CREATE TABLE IF NOT EXISTS on_demand_review_findings (
    id TEXT PRIMARY KEY,
    review_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    file_path TEXT NOT NULL,
    line_start INTEGER,
    line_end INTEGER,
    severity INTEGER,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS on_demand_review_findings_review
    ON on_demand_review_findings(review_id, position);
  CREATE TABLE IF NOT EXISTS on_demand_review_base_choice (
    session_id TEXT PRIMARY KEY,
    base_branch TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

/**
 * Columns added after the table shipped: the engine the review ran with;
 * when that engine could not start, the engines that can (a JSON list);
 * where the base came from (`remote`, `local`, `none`) and which remote; whether the
 * person chose the base; and why the reviewer read only the diff (`no_access`,
 * `reads_failed`), null when it read the worktree.
 *
 * `on_demand_review_base_choice` is the branch a session's next review
 * compares against when nobody picks. It is never the session's, card's or
 * epic's PR base, and Finalize never reads it.
 */
export function migrateOnDemandReviewColumns(db: {
  prepare(sql: string): { all(): unknown[]; run(): unknown };
}): void {
  const have = new Set(
    (db.prepare('PRAGMA table_info(on_demand_reviews)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  for (const [name, type] of [
    ['engine', 'TEXT'],
    ['engine_choices', 'TEXT'],
    ['base_source', 'TEXT'],
    ['base_chosen', 'INTEGER NOT NULL DEFAULT 0'],
    ['base_remote', 'TEXT'],
    ['diff_only', 'TEXT'],
  ] as const) {
    if (!have.has(name))
      db.prepare(`ALTER TABLE on_demand_reviews ADD COLUMN ${name} ${type}`).run();
  }
}
