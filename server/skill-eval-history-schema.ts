/**
 * DDL for `skill_eval_runs` and `lesson_eval_requests`. Unused: nothing reads or
 * writes them.
 */
export const SKILL_EVAL_RUNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS skill_eval_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'run',
  candidate_for TEXT,
  skill_hash TEXT NOT NULL,
  evals_hash TEXT NOT NULL,
  triggered_by TEXT,
  engine TEXT,
  model TEXT,
  total INTEGER NOT NULL,
  graded INTEGER NOT NULL,
  with_skill_passed INTEGER NOT NULL,
  baseline_passed INTEGER NOT NULL,
  results_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skill_eval_runs_skill
  ON skill_eval_runs(project_id, skill_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_skill_eval_runs_candidate
  ON skill_eval_runs(candidate_for);
`;

export const LESSON_EVAL_REQUESTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS lesson_eval_requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  improvement_id TEXT NOT NULL,
  status TEXT NOT NULL,
  counted INTEGER NOT NULL DEFAULT 1,
  detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lesson_eval_requests_project
  ON lesson_eval_requests(project_id, created_at);
`;
