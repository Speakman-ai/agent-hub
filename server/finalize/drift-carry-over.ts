/**
 * What a round's results are still worth after the rebase that base drift
 * asked for.
 *
 * Judged once the rebase is done, on the two commits the next round really
 * compares: the base may have advanced again since the push gate looked, and a
 * conflict fix or a new commit may have changed the branch. So the whole base
 * movement goes through the policy, and nothing carries over unless the
 * rebased files are exactly the mechanical merge of what was validated and
 * what the base gained.
 */
import {
  branchChangedPaths,
  evaluateBaseDrift,
  sharedHazardGround,
  worktreeGitRunner,
} from './base-drift.js';
import {
  decideBaseDriftAction,
  fastFallbackNote,
  type BaseDriftAction,
  type BaseDriftPolicy,
} from './base-drift-policy.js';
import { additivePathsOf, loadBaseDriftRules } from './base-drift-rules.js';
import { withTrialMerger, type TrialMerge } from './trial-merge.js';

export interface ValidatedCommit {
  /** Base commit the validation sat on. */
  baseSha: string;
  headSha: string;
}

export type CarryOverVerdict =
  | { kind: 'judged'; action: BaseDriftAction }
  | { kind: 'nothing'; fastFallbackNote: string | null };

export async function judgeCarryOver(args: {
  worktreePath: string;
  env?: NodeJS.ProcessEnv;
  policy: BaseDriftPolicy;
  before: ValidatedCommit;
  now: ValidatedCommit;
  onWarn?: (message: string) => void;
}): Promise<CarryOverVerdict> {
  const { worktreePath, env, policy, before, now } = args;
  if (policy.mode !== 'fast') return { kind: 'nothing', fastFallbackNote: null };
  const nothing = (why: string): CarryOverVerdict => ({
    kind: 'nothing',
    fastFallbackNote: fastFallbackNote(why),
  });
  if (before.baseSha === now.baseSha) return nothing('the base branch moved back');

  const basePaths = await branchChangedPaths({
    worktreePath,
    env,
    baseSha: before.baseSha,
    headSha: now.baseSha,
  });
  const branchPaths = await branchChangedPaths({ worktreePath, env, ...before });
  if (!basePaths || !branchPaths) return nothing('what the base branch changed could not be read');

  const rules = await loadBaseDriftRules(worktreePath, args.onWarn);
  const { hazardPaths } = policy;
  let merge: TrialMerge | null = null;
  if (sharedHazardGround({ basePaths, branchPaths, hazardPaths }).length === 0) {
    merge = await withTrialMerger(
      { repoPath: worktreePath, env, additivePaths: additivePathsOf(rules) },
      (run) => run(before.baseSha, now.baseSha, before.headSha),
    );
  }
  const outcome = evaluateBaseDrift(
    { validatedBaseSha: before.baseSha, currentBaseSha: now.baseSha, basePaths, branchPaths },
    { hazardPaths, merge },
  );
  const action: BaseDriftAction =
    outcome.kind === 'stale'
      ? decideBaseDriftAction(outcome, policy, rules)
      : { kind: 'rerun_fast', keeps: () => true, detail: outcome.detail };
  if (action.kind !== 'rerun_fast') return { kind: 'judged', action };

  const mechanical = merge && 'tree' in merge ? merge.tree : null;
  const rebased = await worktreeGitRunner(
    worktreePath,
    env,
  )(['rev-parse', `${now.headSha}^{tree}`]).catch(() => '');
  if (mechanical === null || rebased.trim() !== mechanical) {
    return nothing("this branch's own changes are not the same after the rebase");
  }
  return { kind: 'judged', action };
}
