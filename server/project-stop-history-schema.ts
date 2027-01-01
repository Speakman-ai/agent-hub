/**
 * `automatic_work_stops`: each time a self-running project's automatic work was stopped
 * by the project itself (`project-stop-history.ts`). A stop that still holds has no
 * `ended_at`. Times are epoch ms.
 *
 * Leaf module (no imports) so `db.ts` can apply it.
 */
export const STOP_HISTORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS automatic_work_stops (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    reason     TEXT NOT NULL,
    detail     TEXT,
    started_at INTEGER NOT NULL,
    ended_at   INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_automatic_work_stops_open
    ON automatic_work_stops(project_id, reason) WHERE ended_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_automatic_work_stops_project
    ON automatic_work_stops(project_id, started_at);
`;
