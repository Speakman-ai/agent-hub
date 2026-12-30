/**
 * Review history: persist every reviewer pass of a Finalize run, and its
 * findings, so what the reviewer flagged in earlier rounds stays queryable.
 *
 * `reviewer_threads` keeps only the latest pass (the side panel reads it and is
 * deliberately left alone). This module writes alongside it into
 * `finalize_review_rounds` / `finalize_review_findings`, which are append-only
 * except for `still_raised`: when round N is recorded, each finding of round
 * N-1 in the same run is stamped 1 if round N raised a matching finding, else 0.
 *
 * Clustering reuses `reviewFindingClusterKey` from the in-memory tracker so the
 * persisted cluster key and the escalation logic agree on what "the same area"
 * means. `fingerprint` hashes (file path, category) and is stable across rounds and
 * runs, which is what the repeated-findings query keys on.
 */

import { createHash, randomUUID } from 'crypto';
import type { FinalizeReviewFindingRow, FinalizeReviewRoundRow, Stmts } from '../types.js';
import { findingTextWithoutNotes } from './late-finding-note.js';
import { reviewFindingClusterKey } from './review-cluster-tracker.js';
import { findingSeverity } from './review-dispute.js';
import {
  isReviewEnvironmentFinding,
  normalizeReviewFindingCategory,
} from './review-verdict-block.js';

export type ReviewHistoryStmtKey =
  | 'insertFinalizeReviewRound'
  | 'getLatestFinalizeReviewRoundForRun'
  | 'insertFinalizeReviewFinding'
  | 'listFinalizeReviewFindingsForRound'
  | 'setFinalizeReviewFindingStillRaised';

export type ReviewHistoryWriteStmts = Pick<Stmts, ReviewHistoryStmtKey> &
  Partial<
    Pick<
      Stmts,
      | 'setFinalizeReviewRoundHeadSha'
      | 'setFinalizeReviewRoundDiffOnly'
      | 'setFinalizeReviewRoundSweepFiles'
      | 'setFinalizeReviewFindingDeferredCard'
    >
  >;

export const UNCATEGORIZED_REVIEW_FINDING = 'uncategorized';

export interface ReviewHistoryFindingInput {
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  body: string;
  category?: string;
  /** `reviewer_threads.id` written in the same pass. */
  thread_id?: string | null;
  /** The open epic card that owns the missing work, once checked. */
  deferred_card_id?: string | null;
}

export interface RecordReviewRoundInput {
  runId: string;
  projectId: string;
  cardId: string | null;
  sessionId: string | null;
  verdict: string;
  /** `finalize_runs.loop_round` at review time; 0 when unknown. */
  loopRound: number;
  /** The commit the pass reviewed. */
  headSha?: string | null;
  /** The pass reviewed the diff alone (`no_access` / `reads_failed`). */
  diffOnly?: string | null;
  /** Files the pass was asked to sweep. */
  sweepFiles?: readonly string[];
  findings: readonly ReviewHistoryFindingInput[];
  now?: number;
  newId?: () => string;
}

/** Reviewer-supplied category when valid, else `environment` / `uncategorized`. */
export function categorizeReviewFinding(
  f: Pick<ReviewHistoryFindingInput, 'body' | 'category'>,
): string {
  const explicit = normalizeReviewFindingCategory(f.category);
  if (explicit) return explicit;
  if (isReviewEnvironmentFinding(f.body ?? '')) return 'environment';
  return UNCATEGORIZED_REVIEW_FINDING;
}

export function reviewFindingFingerprint(filePath: string, category: string): string {
  return createHash('sha256').update(`${filePath.trim()}\n${category}`).digest('hex').slice(0, 16);
}

type Spot = {
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  body: string;
};

/** Minimum word overlap (Jaccard) for two finding bodies to count as one issue. */
export const STILL_RAISED_BODY_SIMILARITY = 0.5;

function bodyTokens(body: string): Set<string> {
  const own = findingTextWithoutNotes(body ?? '');
  const text = own.replace(/\*\*\[\d+\s*\/\s*10\]\*\*/g, ' ').toLowerCase();
  return new Set(text.match(/[a-z0-9_]{3,}/g) ?? []);
}

/** Jaccard overlap of the two bodies' word sets (severity prefix and waiver note ignored). */
export function findingBodySimilarity(a: string, b: string): number {
  const ta = bodyTokens(a);
  const tb = bodyTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  return shared / (ta.size + tb.size - shared);
}

/**
 * A later finding still raises an earlier one only on evidence specific to
 * that finding, in the same file: anchored line ranges that overlap, or a
 * closely matching description (covers a repeat whose lines moved after the
 * fix, and file-level notes). Sharing a file or a category is not enough.
 */
export function laterFindingStillRaises(earlier: Spot, later: Spot): boolean {
  if (earlier.file_path.trim() !== later.file_path.trim()) return false;
  if (earlier.line_start !== null && later.line_start !== null) {
    const eEnd = earlier.line_end ?? earlier.line_start;
    const lEnd = later.line_end ?? later.line_start;
    if (earlier.line_start <= lEnd && later.line_start <= eEnd) return true;
  }
  return findingBodySimilarity(earlier.body, later.body) >= STILL_RAISED_BODY_SIMILARITY;
}

/**
 * Record one review pass. Call inside the same transaction that rewrites
 * `reviewer_threads` so history and the latest-round view never disagree.
 * Returns the round number stored.
 */
export function recordReviewRound(
  stmts: ReviewHistoryWriteStmts,
  input: RecordReviewRoundInput,
): number {
  const now = input.now ?? Date.now();
  const newId = input.newId ?? (() => randomUUID());
  const prior = stmts.getLatestFinalizeReviewRoundForRun.get(input.runId) as
    | FinalizeReviewRoundRow
    | undefined;
  const priorRound = prior?.round ?? 0;
  // Follow the run's loop round, but never reuse or go backwards: a second
  // review inside one loop round gets the next number.
  const round = Math.max(input.loopRound > 0 ? input.loopRound : 0, priorRound + 1);

  const roundId = newId();
  stmts.insertFinalizeReviewRound.run(
    roundId,
    input.runId,
    input.projectId,
    input.cardId,
    input.sessionId,
    round,
    input.verdict,
    input.findings.length,
    now,
  );
  if (input.headSha) stmts.setFinalizeReviewRoundHeadSha?.run(input.headSha, roundId);
  if (input.sweepFiles?.length) {
    stmts.setFinalizeReviewRoundSweepFiles?.run(JSON.stringify(input.sweepFiles), roundId);
  }
  if (input.diffOnly) stmts.setFinalizeReviewRoundDiffOnly?.run(input.diffOnly, roundId);

  const stored: Spot[] = [];
  for (const f of input.findings) {
    const category = categorizeReviewFinding(f);
    const clusterKey = reviewFindingClusterKey(f);
    const findingId = newId();
    stmts.insertFinalizeReviewFinding.run(
      findingId,
      roundId,
      input.runId,
      input.projectId,
      round,
      f.file_path,
      f.line_start,
      f.line_end,
      category,
      findingSeverity(f.body),
      clusterKey || null,
      reviewFindingFingerprint(f.file_path, category),
      f.body,
      now,
      f.thread_id ?? null,
    );
    if (f.deferred_card_id) {
      stmts.setFinalizeReviewFindingDeferredCard?.run(f.deferred_card_id, findingId);
    }
    stored.push({
      file_path: f.file_path,
      line_start: f.line_start,
      line_end: f.line_end,
      body: f.body,
    });
  }

  if (prior) {
    const earlier = stmts.listFinalizeReviewFindingsForRound.all(
      input.runId,
      prior.round,
    ) as FinalizeReviewFindingRow[];
    for (const e of earlier) {
      const raised = stored.some((s) => laterFindingStillRaises(e, s));
      stmts.setFinalizeReviewFindingStillRaised.run(raised ? 1 : 0, e.id);
    }
  }
  return round;
}

export interface ReviewRoundSummary {
  roundId: string;
  round: number;
  verdict: string;
  findingCount: number;
  /** Findings the next round raised again; null until a next round exists. */
  stillRaisedCount: number | null;
  /** Findings the next round did not raise; null until a next round exists. */
  resolvedCount: number | null;
  categories: Record<string, number>;
  createdAt: number;
}

/** Per-round summary of one run's review history, oldest round first. */
export function listReviewRoundSummariesForRun(
  stmts: Pick<Stmts, 'listFinalizeReviewRoundsForRun' | 'listFinalizeReviewFindingsForRun'>,
  runId: string,
): ReviewRoundSummary[] {
  const rounds = stmts.listFinalizeReviewRoundsForRun.all(runId) as FinalizeReviewRoundRow[];
  const findings = stmts.listFinalizeReviewFindingsForRun.all(runId) as FinalizeReviewFindingRow[];
  return rounds.map((r) => {
    const mine = findings.filter((f) => f.round === r.round);
    const decided = mine.length > 0 && mine.every((f) => f.still_raised !== null);
    const categories: Record<string, number> = {};
    for (const f of mine) categories[f.category] = (categories[f.category] ?? 0) + 1;
    return {
      roundId: r.id,
      round: r.round,
      verdict: r.verdict,
      findingCount: r.finding_count,
      stillRaisedCount: decided ? mine.filter((f) => f.still_raised === 1).length : null,
      resolvedCount: decided ? mine.filter((f) => f.still_raised === 0).length : null,
      categories,
      createdAt: r.created_at,
    };
  });
}

/** Every finding a run's reviewer raised, across all rounds. */
export function listReviewFindingsForRun(
  stmts: Pick<Stmts, 'listFinalizeReviewFindingsForRun'>,
  runId: string,
): FinalizeReviewFindingRow[] {
  return stmts.listFinalizeReviewFindingsForRun.all(runId) as FinalizeReviewFindingRow[];
}

/** Recent findings in one file of a project, across runs, newest first. */
export function listReviewFindingsForProjectFile(
  stmts: Pick<Stmts, 'listFinalizeReviewFindingsForProjectFile'>,
  projectId: string,
  filePath: string,
  limit = 200,
): FinalizeReviewFindingRow[] {
  return stmts.listFinalizeReviewFindingsForProjectFile.all(
    projectId,
    filePath,
    limit,
  ) as FinalizeReviewFindingRow[];
}
