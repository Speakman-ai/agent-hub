/**
 * On-demand reviews as the routes, the ship state and the result note
 * report them. Kept free of the reviewer stack so readers stay light.
 */
import type Database from 'better-sqlite3';
import {
  getOnDemandReview,
  latestOnDemandReview,
  listOnDemandFindings,
  listOnDemandReviews,
  type OnDemandFindingRow,
  type OnDemandReviewRow,
  type OnDemandReviewStatus,
} from './store.js';

export interface OnDemandFindingSummary {
  id: string;
  path: string | null;
  lineStart: number | null;
  lineEnd: number | null;
  severity: number | null;
  body: string;
}

export interface OnDemandReviewSummary {
  id: string;
  sessionId: string;
  status: OnDemandReviewStatus;
  verdict: string | null;
  startedAt: number;
  endedAt: number | null;
  baseBranch: string | null;
  /** The snapshot commit the reviewer read; finding lines are as of it. */
  headSha: string | null;
  /** Failure reason, cancel reason or the no-changes text. */
  message: string | null;
  baseNote: string | null;
  /** The machine it ran on (a desktop-run session); null: this server. */
  ranOn: string | null;
  changedFileCount: number | null;
  /** Part of the diff did not fit the reviewer's size budget. */
  partial: boolean;
  /** The session agent was working while the review read the changes. */
  changesInProgress: boolean;
  findings: OnDemandFindingSummary[];
}

export function summarizeOnDemandReview(
  row: OnDemandReviewRow,
  findings: OnDemandFindingRow[],
): OnDemandReviewSummary {
  return {
    id: row.id,
    sessionId: row.session_id,
    status: row.status,
    verdict: row.verdict,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    baseBranch: row.base_branch,
    headSha: row.head_sha,
    message: row.message,
    baseNote: row.base_note,
    ranOn: row.ran_on,
    changedFileCount: row.changed_file_count,
    partial: row.partial === 1,
    changesInProgress: row.changes_in_progress === 1,
    findings: findings.map((f) => ({
      id: f.id,
      path: f.file_path || null,
      lineStart: f.line_start,
      lineEnd: f.line_end,
      severity: f.severity,
      body: f.body,
    })),
  };
}

export function readOnDemandReview(
  db: Database.Database,
  id: string,
): OnDemandReviewSummary | null {
  const row = getOnDemandReview(db, id);
  return row ? summarizeOnDemandReview(row, listOnDemandFindings(db, id)) : null;
}

export function readLatestOnDemandReview(
  db: Database.Database,
  sessionId: string,
): OnDemandReviewSummary | null {
  const row = latestOnDemandReview(db, sessionId);
  return row ? summarizeOnDemandReview(row, listOnDemandFindings(db, row.id)) : null;
}

export function readOnDemandReviewHistory(
  db: Database.Database,
  sessionId: string,
): OnDemandReviewSummary[] {
  return listOnDemandReviews(db, sessionId).map((row) => summarizeOnDemandReview(row, []));
}
