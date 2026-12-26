/**
 * Whether a session waits for a person to decide on a review that kept
 * blocking on the same file. Read by the automation gate, needs-input and the
 * epic manager, so it stays free of their dependencies.
 */
import type { FinalizeReviewRoundRow, FinalizeRunRow, Stmts } from '../types.js';

type StuckReviewStmts = Pick<Stmts, 'getLatestFinalizeRunForSession'> &
  Partial<Pick<Stmts, 'getLatestFinalizeReviewRoundForRun'>>;

export interface StoppedReview {
  run: FinalizeRunRow;
  round: FinalizeReviewRoundRow;
}

/** The session's latest run when it stopped on a stuck review, answered or not. */
export function stoppedStuckReview(
  stmts: StuckReviewStmts,
  sessionId: string,
): StoppedReview | null {
  const run = stmts.getLatestFinalizeRunForSession.get(sessionId) as FinalizeRunRow | undefined;
  if (run?.status !== 'failed' || run.failure_reason !== 'review_not_converging') return null;
  const round = stmts.getLatestFinalizeReviewRoundForRun?.get(run.id) as
    | FinalizeReviewRoundRow
    | undefined;
  return round?.stuck_files ? { run, round } : null;
}

/** {@link stoppedStuckReview} while nobody has chosen yet. */
export function pendingStuckReview(
  stmts: StuckReviewStmts,
  sessionId: string,
): StoppedReview | null {
  const stopped = stoppedStuckReview(stmts, sessionId);
  return stopped && !stopped.round.person_choice ? stopped : null;
}
