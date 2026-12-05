/**
 * Rows of on-demand reviews (see schema.ts). A session keeps its latest
 * {@link ON_DEMAND_REVIEW_HISTORY} reviews; older ones go, with their findings
 * and the replies people left on them.
 */
import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';

/** How many on-demand reviews a session keeps. */
export const ON_DEMAND_REVIEW_HISTORY = 10;

export const ON_DEMAND_REVIEW_STATUSES = [
  'running',
  'approved',
  'changes_requested',
  'no_changes',
  'failed',
  'cancelled',
] as const;
export type OnDemandReviewStatus = (typeof ON_DEMAND_REVIEW_STATUSES)[number];

export interface OnDemandReviewRow {
  id: string;
  session_id: string;
  project_id: string;
  status: OnDemandReviewStatus;
  verdict: string | null;
  started_by: string | null;
  started_at: number;
  ended_at: number | null;
  base_branch: string | null;
  base_sha: string | null;
  head_sha: string | null;
  message: string | null;
  base_note: string | null;
  ran_on: string | null;
  changed_file_count: number | null;
  partial: number;
  changes_in_progress: number;
  /** The engine the review ran with. */
  engine: string | null;
  /** JSON list: engines that can run it, when `engine` could not start. */
  engine_choices: string | null;
  /** `remote`, `local` or `none`: where the base came from. */
  base_source: string | null;
  /** 1 when the person chose `base_branch` for this review. */
  base_chosen: number;
  /** The remote whose copy was the base, when `base_source` is `remote`. */
  base_remote: string | null;
  /** `no_access` or `reads_failed`: the reviewer read only the diff. Null otherwise. */
  diff_only: string | null;
}

export interface OnDemandFindingRow {
  id: string;
  review_id: string;
  session_id: string;
  position: number;
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  severity: number | null;
  body: string;
  created_at: number;
}

export interface OnDemandFindingInput {
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  body: string;
}

/** The `**[N/10]**` score the reviewer prefixes each finding with; null when absent. */
export function findingSeverity(body: string): number | null {
  const m = /^\s*\*\*\[(\d{1,2})\/10\]\*\*/.exec(body);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return n >= 1 && n <= 10 ? n : null;
}

export function insertOnDemandReview(
  db: Database.Database,
  row: {
    id?: string;
    sessionId: string;
    projectId: string;
    startedBy: string | null;
    ranOn: string | null;
    now?: number;
  },
): OnDemandReviewRow {
  const id = row.id ?? uuidv4();
  db.prepare(
    `INSERT INTO on_demand_reviews (id, session_id, project_id, status, started_by, started_at, ran_on)
     VALUES (?, ?, ?, 'running', ?, ?, ?)`,
  ).run(id, row.sessionId, row.projectId, row.startedBy, row.now ?? Date.now(), row.ranOn);
  return getOnDemandReview(db, id)!;
}

export function getOnDemandReview(db: Database.Database, id: string): OnDemandReviewRow | null {
  return (
    (db.prepare('SELECT * FROM on_demand_reviews WHERE id = ?').get(id) as
      | OnDemandReviewRow
      | undefined) ?? null
  );
}

export function latestOnDemandReview(
  db: Database.Database,
  sessionId: string,
): OnDemandReviewRow | null {
  return (
    (db
      .prepare(
        `SELECT * FROM on_demand_reviews WHERE session_id = ?
          ORDER BY started_at DESC, rowid DESC LIMIT 1`,
      )
      .get(sessionId) as OnDemandReviewRow | undefined) ?? null
  );
}

export function listOnDemandReviews(db: Database.Database, sessionId: string): OnDemandReviewRow[] {
  return db
    .prepare(
      `SELECT * FROM on_demand_reviews WHERE session_id = ?
        ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    )
    .all(sessionId, ON_DEMAND_REVIEW_HISTORY) as OnDemandReviewRow[];
}

export function updateOnDemandReview(
  db: Database.Database,
  id: string,
  patch: Partial<Omit<OnDemandReviewRow, 'id' | 'session_id' | 'project_id' | 'started_at'>>,
): void {
  const keys = Object.keys(patch) as Array<keyof typeof patch>;
  if (!keys.length) return;
  db.prepare(
    `UPDATE on_demand_reviews SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
  ).run(...keys.map((k) => patch[k] ?? null), id);
}

/** Store the findings and the verdict in one transaction. */
export function finishOnDemandReview(
  db: Database.Database,
  id: string,
  result: {
    status: OnDemandReviewStatus;
    verdict?: string | null;
    message?: string | null;
    findings?: OnDemandFindingInput[];
    now?: number;
  },
): void {
  const review = getOnDemandReview(db, id);
  if (!review) return;
  const now = result.now ?? Date.now();
  const insert = db.prepare(
    `INSERT INTO on_demand_review_findings
       (id, review_id, session_id, position, file_path, line_start, line_end, severity, body, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    (result.findings ?? []).forEach((f, position) => {
      insert.run(
        uuidv4(),
        id,
        review.session_id,
        position,
        f.file_path,
        f.line_start,
        f.line_end,
        findingSeverity(f.body),
        f.body,
        now,
      );
    });
    updateOnDemandReview(db, id, {
      status: result.status,
      verdict: result.verdict ?? null,
      message: result.message ?? null,
      ended_at: now,
    });
  })();
}

export function listOnDemandFindings(
  db: Database.Database,
  reviewId: string,
): OnDemandFindingRow[] {
  return db
    .prepare('SELECT * FROM on_demand_review_findings WHERE review_id = ? ORDER BY position')
    .all(reviewId) as OnDemandFindingRow[];
}

/** The on-demand review of this session that raised `findingId`, or null. */
export function findOnDemandFindingReview(
  db: Database.Database,
  sessionId: string,
  findingId: string,
): string | null {
  const row = db
    .prepare('SELECT review_id FROM on_demand_review_findings WHERE session_id = ? AND id = ?')
    .get(sessionId, findingId) as { review_id: string } | undefined;
  return row?.review_id ?? null;
}

/** The branch the session's next review compares against when nobody picks; null: the default. */
export function getOnDemandBaseChoice(db: Database.Database, sessionId: string): string | null {
  const row = db
    .prepare('SELECT base_branch FROM on_demand_review_base_choice WHERE session_id = ?')
    .get(sessionId) as { base_branch: string } | undefined;
  return row?.base_branch ?? null;
}

/** Remember `branch` for the session's next reviews; null goes back to the default. */
export function setOnDemandBaseChoice(
  db: Database.Database,
  sessionId: string,
  branch: string | null,
  now = Date.now(),
): void {
  if (!branch) {
    db.prepare('DELETE FROM on_demand_review_base_choice WHERE session_id = ?').run(sessionId);
    return;
  }
  db.prepare(
    `INSERT INTO on_demand_review_base_choice (session_id, base_branch, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET base_branch = excluded.base_branch,
                                           updated_at = excluded.updated_at`,
  ).run(sessionId, branch, now);
}

/** Bases the person chose for this session's kept reviews, newest first, each once. */
export function recentOnDemandBaseChoices(db: Database.Database, sessionId: string): string[] {
  const rows = db
    .prepare(
      `SELECT base_branch FROM on_demand_reviews
        WHERE session_id = ? AND base_chosen = 1 AND base_branch IS NOT NULL
        ORDER BY started_at DESC, rowid DESC`,
    )
    .all(sessionId) as Array<{ base_branch: string }>;
  return [...new Set(rows.map((r) => r.base_branch))];
}

/** Reviews left `running` by a process that stopped: they will never finish. */
export function failInterruptedOnDemandReviews(db: Database.Database, now = Date.now()): number {
  return db
    .prepare(
      `UPDATE on_demand_reviews SET status = 'failed', ended_at = ?,
              message = 'The review stopped when Agent Hub restarted.'
        WHERE status = 'running'`,
    )
    .run(now).changes;
}

/** Keep the session's latest {@link ON_DEMAND_REVIEW_HISTORY} reviews; returns how many went. */
export function pruneOnDemandReviews(db: Database.Database, sessionId: string): number {
  const stale = db
    .prepare(
      `SELECT id FROM on_demand_reviews WHERE session_id = ? AND status != 'running'
        ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET ?`,
    )
    .all(sessionId, ON_DEMAND_REVIEW_HISTORY) as Array<{ id: string }>;
  if (!stale.length) return 0;
  const delFindings = db.prepare('DELETE FROM on_demand_review_findings WHERE review_id = ?');
  const delReplies = db.prepare('DELETE FROM finalize_finding_replies WHERE run_id = ?');
  const delReview = db.prepare('DELETE FROM on_demand_reviews WHERE id = ?');
  db.transaction(() => {
    for (const { id } of stale) {
      delFindings.run(id);
      delReplies.run(id);
      delReview.run(id);
    }
  })();
  return stale.length;
}
