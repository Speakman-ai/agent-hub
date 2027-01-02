/**
 * The review findings a QA fix turn is told about: those the run waived as late
 * and nobody fixed. The agent gets a turn anyway, and each one left open costs a
 * follow-up card with a worker and a Finalize run of its own.
 *
 * Missing-test-data turns intentionally get no review findings. Their contract
 * permits only seed changes so passing CI results can carry over. A finding's
 * path or category cannot prove its fix stays within that contract. Omitted
 * findings remain eligible for a later product-fix turn or a follow-up card.
 */
import { isAcceptedFinding } from './late-finding-note.js';
import {
  listOpenLateFindings,
  type FileLateFindingFollowUpsArgs,
  type FileLateFindingFollowUpsDeps,
} from './late-finding-follow-up.js';
import type { ReviewNote } from './reviewer-dispatch.js';

export interface QaFixOpenFindingsArgs extends Pick<
  FileLateFindingFollowUpsArgs,
  'reviewRunId' | 'worktreePath' | 'headSha' | 'env'
> {
  /** The turn is asked for nothing but missing test data. */
  testDataOnly: boolean;
}

export async function listQaFixOpenFindings(
  deps: Pick<FileLateFindingFollowUpsDeps, 'db' | 'stmts' | 'runGit'>,
  args: QaFixOpenFindingsArgs,
): Promise<ReviewNote[]> {
  if (args.testDataOnly) return [];
  return (await listOpenLateFindings(deps, args)).filter((f) => !isAcceptedFinding(f.body));
}
