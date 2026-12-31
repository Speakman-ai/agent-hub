/**
 * `launch_runs` and `launch_run_steps`: the launch of each project created with the
 * self-running option (`launch-run.ts`). The primary key allows one per project, ever.
 *
 * Leaf module (no runtime imports) so `db.ts` can apply it.
 */
import type {
  LaunchFailureCode,
  LaunchRunState,
  LaunchStepId,
  LaunchStepState,
  LaunchWaitCode,
} from '../shared/utils/launchRun.js';

export interface LaunchRunRow {
  project_id: string;
  id: string;
  state: LaunchRunState;
  step: LaunchStepId;
  /** What the project was created from. */
  description: string;
  /** Who created it, for installs without sign-in, where automatic work has no owner. */
  created_by: string | null;
  /** The size its app starts with, as chosen in New Project. Null: the default. */
  app_size: string | null;
  epic_id: string | null;
  /** The setups run once this many phases of the epic are over. */
  setup_after_phases: number;
  /** What the owner was last told the launch waits for, so that it is said once. */
  told_wait: string | null;
  /** JSON (`LaunchNotice`): not in everyone's inbox yet. */
  notice: string | null;
  /** Epoch ms. */
  created_at: number;
  ended_at: number | null;
}

export interface LaunchStepRow {
  project_id: string;
  step: LaunchStepId;
  state: LaunchStepState;
  /** Failed attempts since it began or was last retried. */
  attempts: number;
  reason: LaunchWaitCode | LaunchFailureCode | null;
  detail: string | null;
  session_id: string | null;
  deployment_id: string | null;
  /** The attempt that was counted as failed: its session, deployment or approval. */
  counted: string | null;
  /** JSON, private to the step. */
  data: string;
  /** Epoch ms. Not before this is it tried again. */
  retry_at: number;
  /** Since when `reason` is what it is. */
  reason_at: number | null;
  /**
   * How long the attempt has been under way while the Hub was up and automatic work was
   * not held. The only time a limit may be measured in (`limit` of an `Outcome`).
   */
  active_ms: number;
  started_at: number | null;
  ended_at: number | null;
}

export const LAUNCH_RUN_SCHEMA = `
  CREATE TABLE IF NOT EXISTS launch_runs (
    project_id         TEXT PRIMARY KEY,
    id                 TEXT NOT NULL,
    state              TEXT NOT NULL CHECK (state IN ('running','waiting','failed','done')),
    step               TEXT NOT NULL,
    description        TEXT NOT NULL,
    created_by         TEXT,
    app_size           TEXT,
    epic_id            TEXT,
    setup_after_phases INTEGER NOT NULL DEFAULT 1,
    told_wait          TEXT,
    notice             TEXT,
    created_at         INTEGER NOT NULL,
    ended_at           INTEGER
  );
  CREATE TABLE IF NOT EXISTS launch_run_steps (
    project_id    TEXT NOT NULL REFERENCES launch_runs(project_id) ON DELETE CASCADE,
    step          TEXT NOT NULL,
    state         TEXT NOT NULL DEFAULT 'pending'
                  CHECK (state IN ('pending','running','waiting','done','skipped','failed')),
    attempts      INTEGER NOT NULL DEFAULT 0,
    reason        TEXT,
    detail        TEXT,
    session_id    TEXT,
    deployment_id TEXT,
    counted       TEXT,
    data          TEXT NOT NULL DEFAULT '{}',
    retry_at      INTEGER NOT NULL DEFAULT 0,
    reason_at     INTEGER,
    active_ms     INTEGER NOT NULL DEFAULT 0,
    started_at    INTEGER,
    ended_at      INTEGER,
    PRIMARY KEY (project_id, step)
  );
  CREATE INDEX IF NOT EXISTS launch_run_steps_session ON launch_run_steps(session_id);
`;
