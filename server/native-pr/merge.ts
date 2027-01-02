/**
 * Worktree-free merge of a native PR into its base branch,
 * performed directly in the hosted bare repo:
 *
 *   1. `git merge-tree --write-tree` — dry-run merge → tree OID or
 *      conflicts (no checkout, git >= 2.38).
 *   2. `git commit-tree` — build the squash/merge commit from that tree.
 *   3. `git update-ref refs/heads/<base> <new> <oldBase>` — compare-and-
 *      swap so a concurrent base move can't be silently overwritten; on
 *      a CAS race the whole sequence re-runs once from step 1.
 *
 * No scratch clones: atomic (the CAS either lands or doesn't), no
 * cleanup path. Tests use fixture bare repos.
 */

import type { CommitIdentity } from '../commit-identity.js';
import { execGit } from '../git-exec.js';
import { actorForTrailer, prBodyForCommit } from '../commit-message-redaction.js';
import { checkCommitMessage } from './commit-message-check.js';
import { git, mergeTree, revParse } from './git-read.js';

export type MergeMethod = 'squash' | 'merge';

export type LandCheck = (land: {
  repoPath: string;
  baseSha: string;
  headSha: string;
}) => Promise<string | null>;

export interface MergeArgs {
  repoPath: string;
  baseBranch: string;
  headBranch: string;
  /** Null for a branch merged without a pull request: no `#N` in the message. */
  prNumber: number | null;
  prTitle: string;
  prBody: string;
  method: MergeMethod;
  /** Recorded in the commit message trailer (userId or username). */
  actor: string;
  /** Expected head sha (refuse if the branch moved past the PR record). */
  expectedHeadSha?: string | null;
  /**
   * Author of the merge commit (`resolveMergeAuthor`). Without one it is Agent
   * Hub, which stays the committer either way.
   */
  author?: CommitIdentity | null;
  /** Delete the head branch after merging (default true, GitHub-style). */
  deleteHeadBranch?: boolean;
  /**
   * Asked about the exact commits that are about to be merged, for a condition
   * that has to read them. A reason refuses the merge. Runs before `beforeLand`,
   * so that one stays the last word.
   */
  checkLand?: LandCheck;
  /**
   * Called right before the base ref moves; a non-null reason refuses the
   * merge. Lets a caller re-check a condition that can change while the
   * merge awaits git, as late as the merge allows.
   */
  beforeLand?: (land: { headSha: string }) => string | null;
  /**
   * Called after `beforeLand` passes, right before the base ref moves, with
   * the commit about to land. A throw refuses the merge: a merge whose
   * intent could not be recorded must not land.
   */
  onLanding?: (land: { baseSha: string; headSha: string; mergedSha: string }) => void;
  /**
   * Moves the base to the merged commit instead of `update-ref`, for a base
   * checked out in a working tree that must follow it. Returns a reason to
   * refuse; a throw is treated like a ref race.
   */
  landBase?: (land: { baseSha: string; mergedSha: string }) => Promise<string | null>;
}

export type MergeResult =
  | {
      ok: true;
      mergedSha: string;
      headSha: string;
      /** Labels of banned tokens redacted from the commit message. */
      messageRedactions: string[];
    }
  | { ok: false; reason: 'conflict'; detail: string }
  | { ok: false; reason: 'missing_ref'; detail: string }
  | { ok: false; reason: 'head_moved'; detail: string }
  | { ok: false; reason: 'refused'; detail: string }
  | { ok: false; reason: 'race'; detail: string };

const COMMITTER_ENV = {
  GIT_AUTHOR_NAME: 'Agent Hub',
  GIT_AUTHOR_EMAIL: 'agent-hub@localhost',
  GIT_COMMITTER_NAME: 'Agent Hub',
  GIT_COMMITTER_EMAIL: 'agent-hub@localhost',
};

async function commitTree(
  repoPath: string,
  treeOid: string,
  parents: string[],
  message: string,
  author: CommitIdentity | null | undefined,
): Promise<string> {
  const args = ['-C', repoPath, 'commit-tree', treeOid];
  for (const parent of parents) args.push('-p', parent);
  args.push('-m', message);
  const { stdout } = await execGit(args, {
    timeout: 60_000,
    env: {
      ...process.env,
      ...COMMITTER_ENV,
      ...(author ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email } : {}),
    },
  });
  return stdout.trim();
}

export async function mergePullRequest(args: MergeArgs): Promise<MergeResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await tryMergeOnce(args);
    if (result.ok || result.reason !== 'race') return result;
  }
  return {
    ok: false,
    reason: 'race',
    detail: 'base branch kept moving during merge; retry the merge',
  };
}

async function tryMergeOnce(args: MergeArgs): Promise<MergeResult> {
  const { repoPath, baseBranch, headBranch, method } = args;

  const baseSha = await revParse(repoPath, `refs/heads/${baseBranch}`);
  if (!baseSha) {
    return { ok: false, reason: 'missing_ref', detail: `base branch ${baseBranch} not found` };
  }
  const headSha = await revParse(repoPath, `refs/heads/${headBranch}`);
  if (!headSha) {
    return { ok: false, reason: 'missing_ref', detail: `head branch ${headBranch} not found` };
  }
  if (args.expectedHeadSha && args.expectedHeadSha !== headSha) {
    return {
      ok: false,
      reason: 'head_moved',
      detail: `head branch advanced past the PR record (expected ${args.expectedHeadSha.slice(0, 12)}, found ${headSha.slice(0, 12)})`,
    };
  }

  const tree = await mergeTree(repoPath, baseSha, headSha);
  if (!tree.mergeable || !tree.treeOid) {
    return { ok: false, reason: 'conflict', detail: tree.conflictDetail ?? 'merge conflicts' };
  }

  const trailer = `\n\nMerged-by: Agent Hub (${actorForTrailer(args.actor)})`;
  let rawMessage: string;
  let parents: string[];
  if (method === 'squash') {
    const body = prBodyForCommit(args.prBody ?? '').trim();
    const ref = args.prNumber != null ? ` (#${args.prNumber})` : '';
    rawMessage = `${args.prTitle}${ref}${body ? `\n\n${body}` : ''}${trailer}`;
    parents = [baseSha];
  } else {
    const subject =
      args.prNumber != null
        ? `Merge pull request #${args.prNumber} from ${headBranch}`
        : `Merge branch '${headBranch}'`;
    rawMessage = `${subject}\n\n${args.prTitle}${trailer}`;
    parents = [baseSha, headSha];
  }
  const checked = await checkCommitMessage(repoPath, tree.treeOid, rawMessage);
  if (!checked.ok) return { ok: false, reason: 'refused', detail: checked.detail };
  const mergedSha = await commitTree(repoPath, tree.treeOid, parents, checked.message, args.author);

  const unfit = (await args.checkLand?.({ repoPath, baseSha, headSha })) ?? null;
  if (unfit) return { ok: false, reason: 'refused', detail: unfit };
  const refused = args.beforeLand?.({ headSha }) ?? null;
  if (refused) return { ok: false, reason: 'refused', detail: refused };
  try {
    args.onLanding?.({ baseSha, headSha, mergedSha });
  } catch (err: unknown) {
    return {
      ok: false,
      reason: 'refused',
      detail: `could not record the merge: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // CAS: refuse to clobber a base that moved since we computed the merge.
  try {
    if (args.landBase) {
      const landRefused = await args.landBase({ baseSha, mergedSha });
      if (landRefused) return { ok: false, reason: 'refused', detail: landRefused };
    } else {
      await git(repoPath, ['update-ref', `refs/heads/${baseBranch}`, mergedSha, baseSha]);
    }
  } catch (err: unknown) {
    return {
      ok: false,
      reason: 'race',
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  // Best-effort head-branch cleanup — GitHub's "automatically delete head
  // branches". Opt-out via Project.deleteBranchOnMerge=false; a failure
  // here never fails the merge.
  if (args.deleteHeadBranch !== false) {
    try {
      await git(repoPath, ['update-ref', '-d', `refs/heads/${headBranch}`, headSha]);
    } catch {
      /* branch advanced or already gone — leave it */
    }
  }

  return { ok: true, mergedSha, headSha, messageRedactions: checked.redacted };
}

/**
 * Whether `mergedSha` is reachable from the base branch: true when a merge
 * recorded before `update-ref` landed, false when it never did, null when git
 * can't tell (missing base ref, git error) and the caller should keep the
 * record and decide later.
 */
export async function mergeLandedInBase(
  repoPath: string,
  baseBranch: string,
  mergedSha: string,
): Promise<boolean | null> {
  const baseSha = await revParse(repoPath, `refs/heads/${baseBranch}`);
  if (!baseSha) return null;
  try {
    await git(repoPath, ['merge-base', '--is-ancestor', mergedSha, baseSha]);
    return true;
  } catch (err: unknown) {
    // Exit 1: not an ancestor. 128 for a commit git never wrote is also "never landed".
    const code = (err as { code?: unknown }).code;
    if (code === 1) return false;
    if (code === 128) {
      const exists = await revParse(repoPath, mergedSha);
      return exists ? null : false;
    }
    return null;
  }
}
