/**
 * Handoffs from a local (desktop) session to a cloud session on this Hub.
 *
 * One row per (project, branch, head sha): a retried handoff of the same push
 * finds the row and gets the session it already created instead of a second
 * one. The row also records how far setup got, so the caller can poll it.
 */
import type { Database } from 'better-sqlite3';
import { getDb } from './db.js';

export type SessionHandoffStatus = 'provisioning' | 'finalize_started' | 'failed';

export interface SessionHandoffRow {
  id: string;
  project_id: string;
  branch: string;
  head_sha: string;
  base_branch: string;
  session_id: string;
  finalize_run_id: string | null;
  status: SessionHandoffStatus;
  error: string | null;
  source_host: string | null;
  ignored_card_ids: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS session_handoffs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  branch TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  session_id TEXT NOT NULL,
  finalize_run_id TEXT,
  status TEXT NOT NULL DEFAULT 'provisioning',
  error TEXT,
  source_host TEXT,
  ignored_card_ids TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (project_id, branch, head_sha)
);
CREATE INDEX IF NOT EXISTS idx_session_handoffs_session ON session_handoffs(session_id);
`;

const initialized = new WeakSet<Database>();

function db(): Database {
  const d = getDb();
  if (!initialized.has(d)) {
    d.exec(SCHEMA);
    initialized.add(d);
  }
  return d;
}

export function getHandoffByPush(
  projectId: string,
  branch: string,
  headSha: string,
): SessionHandoffRow | undefined {
  return db()
    .prepare('SELECT * FROM session_handoffs WHERE project_id = ? AND branch = ? AND head_sha = ?')
    .get(projectId, branch, headSha) as SessionHandoffRow | undefined;
}

export function getHandoff(id: string): SessionHandoffRow | undefined {
  return db().prepare('SELECT * FROM session_handoffs WHERE id = ?').get(id) as
    | SessionHandoffRow
    | undefined;
}

/** Handoffs still marked as setting up; after a restart nothing is running them. */
export function listUnfinishedHandoffs(): SessionHandoffRow[] {
  return db()
    .prepare("SELECT * FROM session_handoffs WHERE status = 'provisioning' ORDER BY created_at")
    .all() as SessionHandoffRow[];
}

export function insertHandoff(row: {
  id: string;
  projectId: string;
  branch: string;
  headSha: string;
  baseBranch: string;
  sessionId: string;
  sourceHost: string | null;
  ignoredCardIds: string[];
  createdBy: string;
}): void {
  db()
    .prepare(
      `INSERT INTO session_handoffs
         (id, project_id, branch, head_sha, base_branch, session_id, source_host, ignored_card_ids, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.projectId,
      row.branch,
      row.headSha,
      row.baseBranch,
      row.sessionId,
      row.sourceHost,
      JSON.stringify(row.ignoredCardIds),
      row.createdBy,
    );
}

export function updateHandoffStatus(
  id: string,
  update: { status: SessionHandoffStatus; finalizeRunId?: string | null; error?: string | null },
): void {
  db()
    .prepare(
      `UPDATE session_handoffs
          SET status = ?, finalize_run_id = COALESCE(?, finalize_run_id), error = ?,
              updated_at = datetime('now')
        WHERE id = ?`,
    )
    .run(update.status, update.finalizeRunId ?? null, update.error ?? null, id);
}

export function parseIgnoredCardIds(row: SessionHandoffRow): string[] {
  try {
    const parsed: unknown = JSON.parse(row.ignored_card_ids);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}
