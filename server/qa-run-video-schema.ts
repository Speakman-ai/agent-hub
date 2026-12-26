/**
 * `qa_run_videos`: one row per QA run that opened a browser. `events` holds what
 * the server saw, in epoch ms (`QaRunVideoEvents` in qa-run-video-timeline.ts);
 * the case and pause times of the video are worked out from it when it is read.
 * `state` is the last state sent to clients. `ended_at` is set once the
 * recorder is done with the run, `expired_at` when the video got too old.
 *
 * `qa_run_video_parts`: the files of a recording, in order.
 *   recording  the file is being written
 *   saving     complete on this machine's disk as `file_name`, not stored yet
 *   stored     in the artifact store at `storage_*`
 *   lost       there is no file; the row says that a stretch is missing
 *   deleted    removed from the store
 * `started_at` is the time of the first frame, so a moment of the run is at
 * `moment - started_at` in the file. `raw_file` is what the encoder writes
 * for this part while it is `recording`, empty when that is not known.
 *
 * Neither table references `qa_runs`: a deleted plan or project takes its runs
 * with it, and these rows are what still says which files have to go. The sweep
 * in qa-run-video-files.ts deletes them. Timestamps are epoch ms.
 *
 * Leaf module (no runtime imports) so `db.ts` can apply it.
 */
import type Database from 'better-sqlite3';
import type { QaRunVideoState } from '../shared/utils/qaRunVideo.js';

export interface QaRunVideoRow {
  run_id: string;
  plan_id: string;
  project_id: string;
  session_id: string;
  state: QaRunVideoState;
  reason: string | null;
  events: string;
  created_at: number;
  ended_at: number | null;
  expired_at: number | null;
}

export type QaRunVideoPartStatus = 'recording' | 'saving' | 'stored' | 'lost' | 'deleted';

export interface QaRunVideoPartRow {
  run_id: string;
  idx: number;
  status: QaRunVideoPartStatus;
  started_at: number;
  duration_ms: number;
  size: number;
  width: number;
  height: number;
  raw_file: string;
  file_name: string;
  storage_kind: string | null;
  storage_key: string | null;
  storage_bucket: string | null;
  storage_region: string | null;
}

export const QA_RUN_VIDEO_SCHEMA = `
  CREATE TABLE IF NOT EXISTS qa_run_videos (
    run_id     TEXT PRIMARY KEY,
    plan_id    TEXT NOT NULL,
    project_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    state      TEXT NOT NULL DEFAULT 'recording'
               CHECK (state IN ('recording','saving','ready','none','expired')),
    reason     TEXT,
    events     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(events)),
    created_at INTEGER NOT NULL,
    ended_at   INTEGER,
    expired_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_qa_run_videos_live
    ON qa_run_videos(created_at) WHERE expired_at IS NULL;

  CREATE TABLE IF NOT EXISTS qa_run_video_parts (
    run_id         TEXT NOT NULL REFERENCES qa_run_videos(run_id) ON DELETE CASCADE,
    idx            INTEGER NOT NULL,
    status         TEXT NOT NULL DEFAULT 'recording'
                   CHECK (status IN ('recording','saving','stored','lost','deleted')),
    started_at     INTEGER NOT NULL,
    duration_ms    INTEGER NOT NULL DEFAULT 0,
    size           INTEGER NOT NULL DEFAULT 0,
    width          INTEGER NOT NULL,
    height         INTEGER NOT NULL,
    raw_file       TEXT NOT NULL DEFAULT '',
    file_name      TEXT NOT NULL,
    storage_kind   TEXT,
    storage_key    TEXT,
    storage_bucket TEXT,
    storage_region TEXT,
    PRIMARY KEY (run_id, idx)
  );
  CREATE INDEX IF NOT EXISTS idx_qa_run_video_parts_open
    ON qa_run_video_parts(status) WHERE status IN ('recording','saving','stored');
`;

/**
 * Mark the runs that were over before runs were recorded, once, when the column
 * is added. In one transaction, so a crash in between cannot lose the mark.
 */
export function migrateQaRunsPredatesVideo(db: Database.Database): void {
  const columns = db.pragma('table_info(qa_runs)') as Array<{ name: string }>;
  if (columns.some((c) => c.name === 'predates_video')) return;
  db.transaction(() => {
    db.exec(
      'ALTER TABLE qa_runs ADD COLUMN predates_video INTEGER NOT NULL DEFAULT 0 CHECK (predates_video IN (0, 1))',
    );
    db.exec("UPDATE qa_runs SET predates_video = 1 WHERE status NOT IN ('queued', 'running')");
  })();
}
