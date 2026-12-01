/**
 * DDL and retention setting for `skill_eval_runs` (see skill-eval-history.ts).
 * No imports, so db.ts and config.ts can load it without pulling in the
 * runner.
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

export const SKILL_EVAL_RUN_KINDS = ['run', 'candidate'] as const;
export type SkillEvalRunKind = (typeof SKILL_EVAL_RUN_KINDS)[number];

export const DEFAULT_SKILL_EVAL_HISTORY_LIMIT = 50;
export const MAX_SKILL_EVAL_HISTORY_LIMIT = 1000;

/** Retention: runs kept per skill and kind. Bad values fall back to the default. */
export function resolveSkillEvalHistoryLimit(raw: unknown): number {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 1) {
    return DEFAULT_SKILL_EVAL_HISTORY_LIMIT;
  }
  return Math.min(Math.floor(n), MAX_SKILL_EVAL_HISTORY_LIMIT);
}
