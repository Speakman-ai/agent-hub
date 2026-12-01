/**
 * One row per reflector attempt. The (session_id, trigger_kind) key makes a
 * trigger idempotent across Finalize retries and repeated QA runs; rows with
 * `model_ran = 1` (a model run started, or a slot reserved for one about to
 * start) count toward the project's daily cap. Applied from `db.ts`
 * and from the reflector itself (tests pass a hand-built DB), so idempotent.
 */
export const REFLECTOR_RUNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS reflector_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  trigger_ref TEXT,
  status TEXT NOT NULL,
  model_ran INTEGER NOT NULL DEFAULT 0,
  improvement_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (session_id, trigger_kind)
);
CREATE INDEX IF NOT EXISTS idx_reflector_runs_project_created ON reflector_runs(project_id, created_at);
`;
