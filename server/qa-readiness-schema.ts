/**
 * `qa_readiness_checks`: one row per QA readiness check (qa-readiness.ts). The
 * partial unique index allows one running check per project.
 *
 * `session_id` is the session whose own commit was checked, NULL for the default
 * branch. A session's result does not count for the project until its work is
 * merged; `promoted_at` is when that was noticed. `branch` is kept so that this
 * still works once the session is gone.
 *
 * `checks` and `screens` are JSON arrays of `QaReadinessCheckResult` and
 * `QaReadinessScreen` (shared/utils/qaReadiness.ts). `level` is only set on a
 * `finished` row: a check that could not finish says nothing about the project,
 * so the last finished one stays the result.
 *
 * `fingerprint` identifies the setup the result was made with; when the
 * project's differs, the result is out of date. Timestamps are epoch ms.
 *
 * Leaf module (no runtime imports) so `db.ts` can apply it.
 */
import type {
  QaReadinessLevel,
  QaReadinessStatus,
  QaReadinessStep,
} from '../shared/utils/qaReadiness.js';

export interface QaReadinessCheckRow {
  id: string;
  project_id: string;
  session_id: string | null;
  branch: string | null;
  head_sha: string;
  status: QaReadinessStatus;
  step: QaReadinessStep;
  level: QaReadinessLevel | null;
  checks: string;
  screens: string;
  error_code: string | null;
  error: string | null;
  fingerprint: string | null;
  plan_id: string | null;
  qa_run_id: string | null;
  started_by: string | null;
  created_at: number;
  finished_at: number | null;
  promoted_at: number | null;
}

export const QA_READINESS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS qa_readiness_checks (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL,
    session_id     TEXT,
    branch         TEXT,
    head_sha       TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running','finished','could_not_check','cancelled')),
    step           TEXT NOT NULL DEFAULT 'setup' CHECK (step IN ('setup','boot','test')),
    level          TEXT CHECK (level IN ('none','app_runs','testable','production_like')),
    checks         TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(checks)),
    screens        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(screens)),
    error_code     TEXT,
    error          TEXT,
    fingerprint    TEXT,
    plan_id        TEXT,
    qa_run_id      TEXT,
    started_by     TEXT,
    created_at     INTEGER NOT NULL,
    finished_at    INTEGER,
    promoted_at    INTEGER,
    CHECK ((status = 'finished') = (level IS NOT NULL))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_qa_readiness_checks_running
    ON qa_readiness_checks(project_id) WHERE status = 'running';
  CREATE INDEX IF NOT EXISTS idx_qa_readiness_checks_project
    ON qa_readiness_checks(project_id, created_at DESC);
`;
