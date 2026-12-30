/**
 * The work a Finalize run's review left to other cards of the epic, for the
 * run summary. Read from the review history, so it covers every round of the
 * run and of the runs it retried.
 */
import type { DeferredPart } from './run-summary-data.js';
import type { FinalizeReviewFindingRow, KanbanCardRow, Stmts } from '../types.js';
import { runChain } from './late-finding-follow-up.js';
import { findingTextWithoutNotes } from './late-finding-note.js';
import {
  findingBodySimilarity,
  laterFindingStillRaises,
  STILL_RAISED_BODY_SIMILARITY,
} from './review-history.js';

type DeferredPartStmts = Pick<Stmts, 'getFinalizeRun'> &
  Partial<Pick<Stmts, 'listFinalizeReviewFindingsForRun' | 'getKanbanCard'>>;

/** The later finding says the same as the earlier one, so only the later counts. */
function replaces(later: FinalizeReviewFindingRow, earlier: FinalizeReviewFindingRow): boolean {
  if (later.run_id === earlier.run_id && later.round === earlier.round) return false;
  if (later.deferred_card_id === earlier.deferred_card_id) {
    return laterFindingStillRaises(earlier, later);
  }
  return (
    later.file_path.trim() === earlier.file_path.trim() &&
    findingBodySimilarity(earlier.body, later.body) >= STILL_RAISED_BODY_SIMILARITY
  );
}

export function listDeferredParts(
  stmts: DeferredPartStmts,
  args: { reviewRunId: string; projectId: string },
): DeferredPart[] {
  const list = stmts.listFinalizeReviewFindingsForRun;
  if (!list) return [];
  const findings = runChain(stmts, args.reviewRunId).flatMap(
    (id) => list.all(id) as FinalizeReviewFindingRow[],
  );
  return findings
    .filter((f, i) => f.deferred_card_id && !findings.slice(i + 1).some((l) => replaces(l, f)))
    .map((f) => ({
      cardId: f.deferred_card_id!,
      projectId: args.projectId,
      cardTitle:
        (stmts.getKanbanCard?.get(f.deferred_card_id) as KanbanCardRow | undefined)?.title ??
        'Deleted card',
      filePath: f.file_path,
      body: findingTextWithoutNotes(f.body)
        .replace(/\*\*\[\d+\s*\/\s*10\]\*\*/, '')
        .trim(),
    }));
}
