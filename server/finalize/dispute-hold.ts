/**
 * Whether a disputed Finalize run holds back an automatic restart. The one
 * check for sessions on the Hub and on a person's machine; only how the
 * session's commit is read differs, and the caller passes that in.
 *
 * The run waits until someone decides: a ruling (a person's choice on the
 * notice, or the epic manager's), a person starting Finalize (the new run is
 * then the latest), or a commit made since the run stopped. Any new commit
 * counts, because only a review can tell whether it answers the finding.
 *
 * The commit is compared with the one the run stopped on. `head_sha` on the run
 * is the commit it started on, which its own rebase and fix rounds move past.
 */
import { parseFinalizeQaOutcome } from '../../shared/utils/finalizeQa.js';
import type { FinalizeReviewRoundRow, FinalizeRunRow, Stmts } from '../types.js';
import { QA_DISPUTED_REASON } from './qa-dispute.js';

type DisputeHoldStmts = Pick<Stmts, 'getLatestFinalizeRunForSession'> &
  Partial<Pick<Stmts, 'getLatestFinalizeReviewRoundForRun'>>;

/** The commit the reviewer or QA upheld the finding on, or null when not recorded. */
function stoppedOnHead(stmts: DisputeHoldStmts, run: FinalizeRunRow): string | null {
  if (run.failure_reason === QA_DISPUTED_REASON) {
    return parseFinalizeQaOutcome(run.qa_outcome)?.headSha ?? null;
  }
  const round = stmts.getLatestFinalizeReviewRoundForRun?.get(run.id) as
    | FinalizeReviewRoundRow
    | undefined;
  return round?.head_sha ?? null;
}

/** The disputed run automation has to wait on, or null when it may go on. */
export async function disputedRunHoldingAutomation(
  stmts: DisputeHoldStmts,
  sessionId: string,
  deps: {
    hasRuling: (runId: string) => Promise<boolean>;
    /** The session branch's commit; null when it cannot be read. */
    readHead: () => Promise<string | null>;
  },
): Promise<FinalizeRunRow | null> {
  const run = stmts.getLatestFinalizeRunForSession.get(sessionId) as FinalizeRunRow | undefined;
  if (run?.status !== 'disputed') return null;
  if (await deps.hasRuling(run.id)) return null;
  const stoppedOn = stoppedOnHead(stmts, run);
  const head = stoppedOn ? await deps.readHead().catch(() => null) : null;
  if (stoppedOn && head) return head === stoppedOn ? run : null;
  // Unknown: a review can still be ruled on, so it waits. A QA result takes no
  // ruling, and holding it could strand the commit that answers it.
  return run.failure_reason === QA_DISPUTED_REASON ? null : run;
}
