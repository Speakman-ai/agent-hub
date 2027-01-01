/**
 * The merged changes of a project with what checked them, for the evidence log and the
 * security part of the operations report.
 *
 * A Finalize run is evidence for a change only when it checked the commit that was merged.
 * Finalize rebases and commits fixes before it pushes, so the commit a run stands for is
 * `validated_head_sha`, written once all its gates passed on it, and not the commit it
 * started from. A run without one (a CI run, or one that did not pass) stands for the
 * commit it started from, unless it went on to another.
 *
 * Everything is read when it is asked for, so nothing wrong can have been stored.
 */
import { cleanText } from './clean-text.js';
import { getDb } from './db.js';
import { buildNativePrUrl } from './native-pr/url.js';
import { parseFinalizeQaOutcome } from '../shared/utils/finalizeQa.js';
import { countText } from '../shared/utils/operationsReport.js';

export interface MergedChangeEvidence {
  id: string;
  number: number;
  title: string;
  author: string;
  mergedBy: string | null;
  mergedAt: number;
  /** The merge commit, to find it again. */
  reference: string;
  /** Whether a review or a check is recorded for the commit that was merged. */
  checked: boolean;
  /** What is recorded about review, tests and QA, in short sentences. */
  details: string[];
  /** The latest answer of each person who reviewed the pull request. */
  reviews: Array<{ reviewer: string; state: string }>;
}

interface MergedRow {
  id: string;
  number: number;
  title: string;
  author: string;
  head_sha: string;
  merged_sha: string | null;
  merged_by: string | null;
  merged_at: number;
}

interface CoveringRun {
  id: string;
  reviewer_verdict: string | null;
  qa_outcome: string | null;
}

const QA_RESULTS: Record<string, string> = {
  passed: 'passed',
  failed: 'failed',
  nothing_to_test: 'had nothing to test',
};

const short = (sha: string): string => sha.slice(0, 12);

/** What makes a run say something about each part. One that stopped before it says nothing. */
const RECORDED = {
  review: 'reviewer_verdict IS NOT NULL',
  tests: `EXISTS (SELECT 1 FROM finalize_run_steps
                   WHERE run_id = r.id AND state IN ('passed', 'failed'))`,
  // QA names the commit its result counts for, which a later round can leave behind.
  qa: `CASE WHEN json_valid(qa_outcome) THEN json_extract(qa_outcome, '$.headSha') = @head
              AND json_extract(qa_outcome, '$.status') != 'skipped'
              AND json_extract(qa_outcome, '$.reasonCode') IS NOT 'in_progress' END`,
};

/**
 * The run that checked `head` and recorded this part. One that passed everything comes
 * first, then one that came to its end, then a complete one, then the newest.
 */
function coveringRun(
  projectId: string,
  head: string,
  mergedAt: number,
  part: keyof typeof RECORDED,
): CoveringRun | undefined {
  return getDb()
    .prepare(
      `SELECT id, reviewer_verdict, qa_outcome FROM finalize_runs r
        WHERE project_id = @projectId AND started_at <= @mergedAt AND ${RECORDED[part]}
          AND (validated_head_sha = @head
            OR (validated_head_sha IS NULL AND head_sha = @head
              AND NOT EXISTS (SELECT 1 FROM finalize_review_rounds
                               WHERE run_id = r.id AND head_sha != @head)
              AND NOT EXISTS (SELECT 1 FROM finalize_run_job_attempts
                               WHERE run_id = r.id AND head_sha != @head)))
        ORDER BY validated_head_sha IS NOT NULL DESC, status IN ('succeeded', 'failed') DESC,
                 (mode = 'full') DESC, started_at DESC, rowid DESC LIMIT 1`,
    )
    .get({ projectId, head, mergedAt }) as CoveringRun | undefined;
}

/** The commit the newest run of this pull request stands for that checked another one. */
function earlierCheckedCommit(
  projectId: string,
  pr: Pick<MergedRow, 'number' | 'head_sha' | 'merged_at'>,
): string | null {
  return (getDb()
    .prepare(
      `SELECT COALESCE(validated_head_sha, head_sha) FROM finalize_runs
        WHERE project_id = ? AND pr_url = ? AND started_at <= ?
          AND COALESCE(validated_head_sha, head_sha) != ?
        ORDER BY started_at DESC, rowid DESC LIMIT 1`,
    )
    .pluck()
    .get(projectId, buildNativePrUrl(projectId, pr.number), pr.merged_at, pr.head_sha) ?? null) as
    | string
    | null;
}

function reviewText(run: CoveringRun | undefined): string | null {
  if (!run?.reviewer_verdict) return null;
  const rounds = getDb()
    .prepare('SELECT COUNT(*) FROM finalize_review_rounds WHERE run_id = ?')
    .pluck()
    .get(run.id) as number;
  return `${run.reviewer_verdict.replace(/_/g, ' ')}${rounds > 1 ? ` after ${rounds} rounds` : ''}`;
}

function testsText(run: CoveringRun | undefined): string | null {
  if (!run) return null;
  const steps = getDb()
    .prepare('SELECT state, COUNT(*) AS n FROM finalize_run_steps WHERE run_id = ? GROUP BY state')
    .all(run.id) as Array<{ state: string; n: number }>;
  const of = (state: string) => steps.find((s) => s.state === state)?.n ?? 0;
  return `${countText(of('passed'), 'check')} passed${of('failed') > 0 ? `, ${of('failed')} failed` : ''}${of('skipped') > 0 ? `, ${of('skipped')} skipped` : ''}`;
}

function qaText(run: CoveringRun | undefined): string | null {
  const qa = parseFinalizeQaOutcome(run?.qa_outcome);
  if (!qa) return null;
  const cases = qa.cases?.length ?? 0;
  return `${QA_RESULTS[qa.status] ?? qa.status.replace(/_/g, ' ')}${cases > 0 ? ` (${countText(cases, 'case')})` : ''}`;
}

function evidenceOf(projectId: string, pr: MergedRow): MergedChangeEvidence {
  const head = pr.head_sha;
  const run = (part: keyof typeof RECORDED) => coveringRun(projectId, head, pr.merged_at, part);
  const review = reviewText(run('review'));
  const tests = testsText(run('tests'));
  const qa = qaText(run('qa'));
  const checked = !!(review || tests || qa);
  const earlier = checked ? null : earlierCheckedCommit(projectId, pr);
  const reviews = getDb()
    .prepare(
      `SELECT reviewer, state FROM pull_request_reviews
        WHERE project_id = ? AND pr_number = ? AND state != 'commented' AND created_at <= ?
        ORDER BY created_at, rowid`,
    )
    .all(projectId, pr.number, pr.merged_at) as Array<{ reviewer: string; state: string }>;
  return {
    ...{ id: pr.id, number: pr.number, title: cleanText(pr.title), author: pr.author },
    ...{ mergedBy: pr.merged_by, mergedAt: pr.merged_at, checked },
    reference: pr.merged_sha ?? head,
    details: checked
      ? [
          `Review by the reviewer agent: ${review ?? 'none recorded'}`,
          `Tests: ${tests ?? 'none recorded'}`,
          `QA: ${qa ?? 'did not run on the merged commit'}`,
        ]
      : [
          `Review, tests and QA: no Finalize run or checks are recorded for the merged commit ${short(head)}`,
          ...(earlier
            ? [
                `Finalize ran on an earlier commit of this pull request, ${short(earlier)}. That does not cover what was merged`,
              ]
            : []),
        ],
    reviews: [...new Map(reviews.map((r) => [r.reviewer, r.state]))].map(([reviewer, state]) => ({
      ...{ reviewer, state },
    })),
  };
}

/** What was merged in [from, to), oldest first. */
export const mergedChangeEvidence = (
  projectId: string,
  from: number,
  to: number,
): MergedChangeEvidence[] =>
  (
    getDb()
      .prepare(
        `SELECT id, number, title, author, COALESCE(merged_head_sha, head_sha) AS head_sha,
                merged_sha, merged_by, merged_at
           FROM pull_requests
          WHERE project_id = ? AND status = 'merged' AND merged_at >= ? AND merged_at < ?
          ORDER BY merged_at, number`,
      )
      .all(projectId, from, to) as MergedRow[]
  ).map((pr) => evidenceOf(projectId, pr));
