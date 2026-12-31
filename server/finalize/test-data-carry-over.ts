/**
 * What the last checked commit's results are worth after a commit that only
 * adds test data for QA (`.agent-hub/test-data.yaml`, test-data-rules.ts).
 *
 * The new commit is compared with the mechanical merge of what was checked and
 * what the base gained since, so neither a rebase nor what it brought in counts
 * as this branch's change. If only test data differs, the jobs the project
 * names run again and the reviewer sees just that difference. A base that moved
 * is judged by the same policy as after base drift (drift-carry-over.ts).
 *
 * Null whenever anything else changed or git cannot tell: then everything runs.
 */
import {
  branchChangedPaths,
  evaluateBaseDrift,
  sharedHazardGround,
  worktreeGitRunner,
} from './base-drift.js';
import {
  decideBaseDriftAction,
  type BaseDriftAction,
  type BaseDriftPolicy,
} from './base-drift-policy.js';
import { additivePathsOf, loadBaseDriftRules } from './base-drift-rules.js';
import type { CiConfig } from './ci-config-jobs.js';
import type { ValidatedCommit } from './drift-carry-over.js';
import { collectDiffBetween, type ReviewerLocalDiffInputs } from './reviewer-dispatch.js';
import {
  isTestDataPath,
  parseTestDataRules,
  TEST_DATA_RULES_PATH,
  type TestDataRules,
} from './test-data-rules.js';
import { withTrialMerger } from './trial-merge.js';

export interface TestDataCarryOver {
  action: Extract<BaseDriftAction, { kind: 'rerun_fast' }>;
  /** Jobs that must run on the new commit, whatever test selection says. */
  jobs: string[];
  /** Only what changed since the approved commit. */
  review: ReviewerLocalDiffInputs;
}

export async function judgeTestDataCommit(args: {
  worktreePath: string;
  env?: NodeJS.ProcessEnv;
  policy: BaseDriftPolicy;
  /** The last commit that was approved and went through the checks. */
  before: ValidatedCommit;
  /** The CI config those checks ran with. */
  config: CiConfig;
  now: ValidatedCommit;
  onWarn?: (message: string) => void;
}): Promise<TestDataCarryOver | null> {
  const { worktreePath, env, policy, before, now, onWarn } = args;
  if (before.headSha === now.headSha) return null;
  try {
    const rules = await readRules(args);
    if (!rules) return null;

    const moved = before.baseSha !== now.baseSha;
    const [basePaths, branchPaths] = moved
      ? await Promise.all([
          branchChangedPaths({
            worktreePath,
            env,
            baseSha: before.baseSha,
            headSha: now.baseSha,
          }),
          branchChangedPaths({ worktreePath, env, ...before }),
        ])
      : [[], []];
    if (!basePaths || !branchPaths || basePaths.includes(TEST_DATA_RULES_PATH)) return null;
    const { hazardPaths } = policy;
    if (sharedHazardGround({ basePaths, branchPaths, hazardPaths }).length > 0) return null;
    const driftRules = moved ? await loadBaseDriftRules(worktreePath, onWarn) : null;

    return await withTrialMerger(
      { repoPath: worktreePath, env, additivePaths: additivePathsOf(driftRules) },
      async (merge, git) => {
        let checked = before.headSha;
        let keeps = (_jobId: string): boolean => true;
        if (moved) {
          const merged = await merge(before.baseSha, now.baseSha, before.headSha);
          if (!('tree' in merged)) return null;
          checked = merged.tree;
          const drift = evaluateBaseDrift(
            {
              validatedBaseSha: before.baseSha,
              currentBaseSha: now.baseSha,
              basePaths,
              branchPaths,
            },
            { hazardPaths, merge: merged },
          );
          if (drift.kind === 'stale') {
            const action = decideBaseDriftAction(drift, policy, driftRules);
            if (action.kind !== 'rerun_fast') return null;
            ({ keeps } = action);
          }
        }

        const raw = await git(['diff', '--name-only', '-z', '--no-renames', checked, now.headSha]);
        const changed = raw.split('\0').filter(Boolean);
        if (changed.length === 0 || !changed.every((p) => isTestDataPath(p, rules))) return null;

        const review = await collectDiffBetween({
          cwd: worktreePath,
          runGit: async (gitArgs) => ({ stdout: await git(gitArgs), stderr: '' }),
          baseSha: checked,
          headSha: now.headSha,
        });
        const jobs = [...new Set([...rules.jobs, ...(driftRules?.cleanMergeJobs ?? [])])];
        return {
          action: {
            kind: 'rerun_fast',
            keeps: (jobId) => keeps(jobId) && !jobs.includes(jobId),
            detail: `only test data changed since ${before.headSha}`,
          },
          jobs,
          review: { ...review, baseSha: now.baseSha, approvedSha: before.headSha },
        };
      },
    );
  } catch (err) {
    onWarn?.(`could not compare with the last checked commit: ${String(err)}`);
    return null;
  }
}

/** The rules as committed, or null when there are none that can be used. */
async function readRules(
  args: Pick<
    Parameters<typeof judgeTestDataCommit>[0],
    'worktreePath' | 'env' | 'now' | 'config' | 'onWarn'
  >,
): Promise<TestDataRules | null> {
  const git = worktreeGitRunner(args.worktreePath, args.env);
  const text = await git(['show', `${args.now.headSha}:${TEST_DATA_RULES_PATH}`]).catch(() => null);
  if (text === null) return null;
  const parsed = parseTestDataRules(text);
  if (!parsed.ok) {
    args.onWarn?.(`${TEST_DATA_RULES_PATH} is invalid, ignoring it: ${parsed.error}`);
    return null;
  }
  // A misspelled job would leave the test data unchecked.
  const unknown = parsed.rules.jobs.filter((id) => !Object.hasOwn(args.config.jobs, id));
  if (unknown.length > 0) {
    args.onWarn?.(
      `${TEST_DATA_RULES_PATH} names jobs the CI config does not have: ${unknown.join(', ')}`,
    );
    return null;
  }
  return parsed.rules;
}
