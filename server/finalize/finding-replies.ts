/**
 * Replies a person leaves on one reviewer finding, from the Code mode editor.
 *
 * A finding is named by the id the ship state reports for it
 * (`ship-state.ts`): the reviewer thread id it was raised with, else its
 * `finalize_review_findings` row id. Replies are kept per run and listed with
 * the finding in the ship state. They do not change the review itself: a
 * dispute the reviewer weighs still goes through the session agent's
 * `<agenthub:review-dispute>` block (`review-dispute.ts`).
 */
import type { Database } from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';

export const FINDING_REPLY_KINDS = ['reply', 'dispute'] as const;
export type FindingReplyKind = (typeof FINDING_REPLY_KINDS)[number];
export const FINDING_REPLY_BODY_LIMIT = 4_000;

export interface FindingReply {
  id: string;
  findingId: string;
  kind: FindingReplyKind;
  body: string;
  author: string;
  createdAt: number;
}

interface ReplyRow {
  id: string;
  finding_id: string;
  kind: FindingReplyKind;
  body: string;
  author_name: string;
  created_at: number;
}

function toReply(row: ReplyRow): FindingReply {
  return {
    id: row.id,
    findingId: row.finding_id,
    kind: row.kind,
    body: row.body,
    author: row.author_name,
    createdAt: row.created_at,
  };
}

/**
 * The run of the session that raised `findingId`, or null when no run of this
 * session has a finding with that id.
 */
export function findFindingRun(db: Database, sessionId: string, findingId: string): string | null {
  const row = db
    .prepare(
      `SELECT f.run_id AS run_id
         FROM finalize_review_findings f
         JOIN finalize_runs r ON r.id = f.run_id
        WHERE r.session_id = ? AND (f.id = ? OR f.thread_id = ?)
        ORDER BY f.created_at DESC
        LIMIT 1`,
    )
    .get(sessionId, findingId, findingId) as { run_id: string } | undefined;
  if (row) return row.run_id;
  // Runs reviewed before per-round history existed only have reviewer threads.
  const thread = db
    .prepare(
      `SELECT t.run_id AS run_id
         FROM reviewer_threads t
         JOIN finalize_runs r ON r.id = t.run_id
        WHERE r.session_id = ? AND t.id = ?
        LIMIT 1`,
    )
    .get(sessionId, findingId) as { run_id: string } | undefined;
  return thread?.run_id ?? null;
}

/** The user's name for the reply; `You` when the caller carries no user. */
export function replyAuthorName(db: Database, userId: string | null | undefined): string {
  if (!userId) return 'You';
  try {
    const row = db.prepare('SELECT username FROM users WHERE id = ?').get(userId) as
      | { username: string }
      | undefined;
    return row?.username || 'You';
  } catch {
    return 'You';
  }
}

export function recordFindingReply(
  db: Database,
  args: {
    sessionId: string;
    runId: string;
    findingId: string;
    kind: FindingReplyKind;
    body: string;
    authorUserId: string | null;
    authorName: string;
    now?: number;
  },
): FindingReply {
  const row: ReplyRow = {
    id: uuidv4(),
    finding_id: args.findingId,
    kind: args.kind,
    body: args.body,
    author_name: args.authorName,
    created_at: args.now ?? Date.now(),
  };
  db.prepare(
    `INSERT INTO finalize_finding_replies
       (id, session_id, run_id, finding_id, kind, body, author_user_id, author_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    args.sessionId,
    args.runId,
    row.finding_id,
    row.kind,
    row.body,
    args.authorUserId,
    row.author_name,
    row.created_at,
  );
  return toReply(row);
}

/** Every reply on the run's findings, oldest first, by finding id. */
export function listFindingReplies(db: Database, runId: string): Map<string, FindingReply[]> {
  const rows = db
    .prepare(
      `SELECT id, finding_id, kind, body, author_name, created_at
         FROM finalize_finding_replies
        WHERE run_id = ?
        ORDER BY created_at ASC, id ASC`,
    )
    .all(runId) as ReplyRow[];
  const out = new Map<string, FindingReply[]>();
  for (const row of rows) {
    out.set(row.finding_id, [...(out.get(row.finding_id) ?? []), toReply(row)]);
  }
  return out;
}
