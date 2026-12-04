/**
 * Replies a person leaves on one reviewer finding, from the Code mode editor.
 *
 * A finding is named by the id the ship state reports for it
 * (`ship-state.ts`): the reviewer thread id it was raised with, else its
 * `finalize_review_findings` row id. Replies are kept per run and listed with
 * the finding in the ship state and the reviewer threads panel.
 *
 * The next review pass weighs each reply once (`finding-feedback.ts`): a
 * dispute goes to the reviewer beside its finding like an agent dispute, a
 * plain reply as a comment. `outcome` records what came of it.
 */
import type { Database } from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';

export const FINDING_REPLY_KINDS = ['reply', 'dispute'] as const;
export type FindingReplyKind = (typeof FINDING_REPLY_KINDS)[number];
export const FINDING_REPLY_BODY_LIMIT = 4_000;

/**
 * What came of a reply: `pending` until a review pass weighs it, `sent` for a
 * plain reply the reviewer was shown, `withdrawn` / `upheld` for a dispute the
 * reviewer accepted or kept, `not_sent` when its finding was already settled
 * or gone by the time a pass ran.
 */
export const FINDING_REPLY_OUTCOMES = [
  'pending',
  'sent',
  'withdrawn',
  'upheld',
  'not_sent',
] as const;
export type FindingReplyOutcome = (typeof FINDING_REPLY_OUTCOMES)[number];

export interface FindingReply {
  id: string;
  findingId: string;
  kind: FindingReplyKind;
  body: string;
  author: string;
  createdAt: number;
  outcome: FindingReplyOutcome;
  /** The run whose finding the reply is listed under. */
  findingRunId: string;
}

interface ReplyRow {
  id: string;
  finding_id: string;
  kind: FindingReplyKind;
  body: string;
  author_name: string;
  created_at: number;
  run_id?: string;
  consumed_run_id?: string | null;
  outcome?: string | null;
  carried_finding_id?: string | null;
}

function toOutcome(raw: string | null | undefined): FindingReplyOutcome {
  return (FINDING_REPLY_OUTCOMES as readonly string[]).includes(raw ?? '')
    ? (raw as FindingReplyOutcome)
    : 'pending';
}

function toReply(row: ReplyRow): FindingReply {
  return {
    id: row.id,
    findingId: row.finding_id,
    kind: row.kind,
    body: row.body,
    author: row.author_name,
    createdAt: row.created_at,
    outcome: toOutcome(row.outcome),
    findingRunId: row.run_id ?? '',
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
    outcome: null,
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

/**
 * Every reply on the run's findings, oldest first, by finding id: the ones
 * recorded on this run and the ones a pass of this run weighed (a reply on
 * the run before, picked up by this run's first pass). A reply a pass of this
 * run carried to a finding it raised again, or to the finding that upholds a
 * dispute, is listed under that finding; read from the run it was recorded
 * on, it stays under the finding it was left on.
 */
export function listFindingReplies(db: Database, runId: string): Map<string, FindingReply[]> {
  const rows = db
    .prepare(
      `SELECT id, finding_id, kind, body, author_name, created_at, run_id, consumed_run_id,
              outcome, carried_finding_id
         FROM finalize_finding_replies
        WHERE run_id = ? OR consumed_run_id = ?
        ORDER BY created_at ASC, id ASC`,
    )
    .all(runId, runId) as ReplyRow[];
  const out = new Map<string, FindingReply[]>();
  for (const row of rows) {
    const carried = !!row.carried_finding_id && row.consumed_run_id === runId;
    const key = carried ? (row.carried_finding_id as string) : row.finding_id;
    const reply = toReply(row);
    if (carried) reply.findingRunId = runId;
    out.set(key, [...(out.get(key) ?? []), reply]);
  }
  return out;
}

/** A reply as the routes return it. */
export function replyToWire(r: FindingReply) {
  return {
    id: r.id,
    kind: r.kind,
    body: r.body,
    author: r.author,
    createdAt: r.createdAt,
    outcome: r.outcome,
  };
}

export interface RepliedFinding {
  id: string;
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  body: string;
  round: number;
  replies: ReturnType<typeof replyToWire>[];
}

/**
 * The findings behind `replies` keys other than `shownIds`: findings of
 * earlier passes people replied to, so a reply's outcome stays visible once
 * the latest pass no longer shows its finding. Each key is looked up in the
 * run that owns the finding; keys with no stored finding are left out.
 */
export function listEarlierRepliedFindings(
  db: Database,
  replies: Map<string, FindingReply[]>,
  shownIds: ReadonlySet<string>,
): RepliedFinding[] {
  const stmt = db.prepare(
    `SELECT id, thread_id, file_path, line_start, line_end, body, round
       FROM finalize_review_findings
      WHERE (id = ? OR thread_id = ?) AND run_id = ?
      ORDER BY created_at DESC
      LIMIT 1`,
  );
  const out: RepliedFinding[] = [];
  for (const [key, list] of replies) {
    if (shownIds.has(key)) continue;
    const row = stmt.get(key, key, list[0]?.findingRunId ?? '') as
      | {
          file_path: string;
          line_start: number | null;
          line_end: number | null;
          body: string;
          round: number;
        }
      | undefined;
    if (!row) continue;
    out.push({
      id: key,
      file_path: row.file_path,
      line_start: row.line_start,
      line_end: row.line_end,
      body: row.body,
      round: row.round,
      replies: list.map(replyToWire),
    });
  }
  return out.sort((a, b) => a.round - b.round || a.file_path.localeCompare(b.file_path));
}
