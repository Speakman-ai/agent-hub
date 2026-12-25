/**
 * Tables of the guided "Set up QA" session.
 *
 * `qa_setup`: at most one row per project, because its states exclude each
 * other: QA does not apply, or QA is to be turned on once a session's work is
 * merged. No row: nothing is recorded. `user_id` is who decided it.
 *
 * `qa_readiness_waiters`: sessions whose agent ended its turn to wait for a
 * readiness check (qa-readiness-wake.ts).
 *
 * `qa_setup_offers`: projects still to be offered setup (qa-setup-offer-store.ts).
 * `qa_setup_previews`: sessions whose preview became ready while there are any.
 *
 * Leaf module (no runtime imports) so `db.ts` can apply it.
 */
import type { QaTurnOnStatus } from '../shared/utils/qaSetup.js';

export interface QaSetupRow {
  project_id: string;
  status: 'not_applicable' | QaTurnOnStatus;
  /** Why QA does not apply, or why it was not turned on. */
  reason: string | null;
  session_id: string | null;
  branch: string | null;
  /** The commit the session's result is of. */
  head_sha: string | null;
  /** When that result came in; only a later merge can carry it. Epoch ms. */
  proven_at: number | null;
  /** The check of the default branch that decides, while `checking`. */
  check_id: string | null;
  /** Checks of the default branch started so far. */
  attempts: number;
  user_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface QaSetupOfferRow {
  project_id: string;
  /**
   * `added`: its files were not looked at yet. `waiting_for_app`: they had no
   * web interface, so the previews that ran decide. `ready`: setup can start.
   */
  status: 'added' | 'waiting_for_app' | 'ready';
  created_at: number;
}

export interface QaSetupPreviewRow {
  session_id: string;
  agent_id: string;
  /** Whether the session's files had a web interface when they were last read. */
  has_app: 0 | 1;
  /** The app is no older than this, so only a later merge can carry it. Epoch ms. */
  since: number;
}

export const QA_SETUP_SCHEMA = `
  CREATE TABLE IF NOT EXISTS qa_setup (
    project_id  TEXT PRIMARY KEY,
    status      TEXT NOT NULL
                CHECK (status IN ('not_applicable','waiting_for_merge','checking','failed')),
    reason      TEXT,
    session_id  TEXT,
    branch      TEXT,
    head_sha    TEXT,
    proven_at   INTEGER,
    check_id    TEXT,
    attempts    INTEGER NOT NULL DEFAULT 0,
    user_id     TEXT,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS qa_readiness_waiters (
    session_id  TEXT PRIMARY KEY,
    check_id    TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS qa_setup_offers (
    project_id  TEXT PRIMARY KEY,
    status      TEXT NOT NULL CHECK (status IN ('added','waiting_for_app','ready')),
    created_at  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS qa_setup_previews (
    session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    agent_id    TEXT NOT NULL,
    has_app     INTEGER NOT NULL DEFAULT 0,
    since       INTEGER NOT NULL
  );
`;
