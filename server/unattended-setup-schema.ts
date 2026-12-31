/**
 * `setup_records`: the latest unattended setup run per project and kind
 * (`unattended-setup.ts`). Only projects created with the self-running option
 * get rows. A new run replaces the row; there is no history.
 *
 * Leaf module (no runtime imports) so `db.ts` can apply it.
 */
import type {
  SetupFinalizeStatus,
  SetupKind,
  SetupStatus,
  SetupStopReason,
} from '../shared/utils/setupRecord.js';

export interface SetupRecordRow {
  project_id: string;
  kind: SetupKind;
  session_id: string;
  agent_id: string;
  status: SetupStatus;
  reason: SetupStopReason | null;
  detail: string | null;
  /** JSON arrays, as in `SetupRecord`. */
  decisions: string;
  undecided: string;
  verified: string;
  commit_sha: string | null;
  branch: string | null;
  finalize_status: SetupFinalizeStatus;
  finalize_run_id: string | null;
  finalize_reason: string | null;
  pr_url: string | null;
  /** JSON (`SetupUndo`): project settings the run replaced. Null once it ended. */
  undo: string | null;
  /** Epoch ms. */
  started_at: number;
  /** When the agent was done and its result confirmed. */
  accepted_at: number | null;
  ended_at: number | null;
}

export const SETUP_RECORD_SCHEMA = `
  CREATE TABLE IF NOT EXISTS setup_records (
    project_id       TEXT NOT NULL,
    kind             TEXT NOT NULL CHECK (kind IN ('finalize','dev_server','qa','replay')),
    session_id       TEXT NOT NULL,
    agent_id         TEXT NOT NULL,
    status           TEXT NOT NULL
                     CHECK (status IN ('running','finalizing','complete','stopped')),
    reason           TEXT,
    detail           TEXT,
    decisions        TEXT NOT NULL DEFAULT '[]',
    undecided        TEXT NOT NULL DEFAULT '[]',
    verified         TEXT NOT NULL DEFAULT '[]',
    commit_sha       TEXT,
    branch           TEXT,
    finalize_status  TEXT NOT NULL DEFAULT 'not_started',
    finalize_run_id  TEXT,
    finalize_reason  TEXT,
    pr_url           TEXT,
    undo             TEXT,
    started_at       INTEGER NOT NULL,
    accepted_at      INTEGER,
    ended_at         INTEGER,
    PRIMARY KEY (project_id, kind)
  );
  CREATE INDEX IF NOT EXISTS setup_records_session ON setup_records(session_id);
`;
