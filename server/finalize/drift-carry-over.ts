/**
 * What a round's results are still worth after the rebase that base drift
 * asked for.
 *
 * Judged once the rebase is done, on the two commits the next round really
 * compares: the base may have advanced again since the push gate looked, and a
 * conflict fix or a new commit may have changed the branch. So the whole base
 * movement goes through the policy, and nothing carries over unless the
 * branch's own diff came out of the rebase unchanged.
 */
import { branchChangedPaths, branchDiffId, evaluateBaseDrift } from './base-drift.js';
import {
  decideBaseDriftAction,
  fastFallbackNote,
  type BaseDriftAction,
  type BaseDriftPolicy,
} from './base-drift-policy.js';
import { loadBaseDriftRules } from './base-drift-rules.js';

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

  const diffBefore = await branchDiffId({ worktreePath, env, ...before });
  if (diffBefore === null || diffBefore !== (await branchDiffId({ worktreePath, env, ...now }))) {
    return nothing("this branch's own changes are not the same after the rebase");
  }
  const basePaths = await branchChangedPaths({
    worktreePath,
    env,
    baseSha: before.baseSha,
    headSha: now.baseSha,
  });
  const branchPaths = await branchChangedPaths({ worktreePath, env, ...before });
  if (!basePaths || !branchPaths) return nothing('what the base branch changed could not be read');

  const outcome = evaluateBaseDrift({
    validatedBaseSha: before.baseSha,
    // The gate saw drift, so equal bases would mean a base that moved back.
    currentBaseSha: now.baseSha,
    basePaths,
    branchPaths,
  });
  if (outcome.kind !== 'stale') return nothing('the base branch moved back');
  const rules = await loadBaseDriftRules(worktreePath, args.onWarn);
  return { kind: 'judged', action: decideBaseDriftAction(outcome, policy, rules) };
}
