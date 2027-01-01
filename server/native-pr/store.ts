/**
 * DB layer for native pull requests.
 *
 * Number allocation runs inside one write transaction together with the
 * insert, so MAX(number)+1 cannot race.
 */

import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db.js';
import type { NativePrMergeIntentRow, PullRequestRow, Stmts } from '../types.js';

export interface CreateOrGetOpenPrArgs {
  projectId: string;
  title: string;
  body: string;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  /** Hub user id who opened the pull request. */
  author: string;
}

/**
 * Idempotent create: an open PR for the same head branch is reused (its
 * head_sha/title/body refreshed), mirroring the GitHub path's
 * `gh pr list --head` check before `gh pr create`.
 */
export function createOrGetOpenPullRequest(
  stmts: Stmts,
  args: CreateOrGetOpenPrArgs,
): { row: PullRequestRow; created: boolean } {
  const run = getDb().transaction((): { row: PullRequestRow; created: boolean } => {
    const now = Date.now();
    const existing = stmts.getOpenPullRequestByHeadBranch.get(args.projectId, args.headBranch) as
      | PullRequestRow
      | undefined;
    if (existing) {
      stmts.updatePullRequestHead.run(args.headSha, args.title, args.body, now, existing.id);
      const refreshed = stmts.getPullRequestByNumber.get(
        args.projectId,
        existing.number,
      ) as PullRequestRow;
      return { row: refreshed, created: false };
    }
    const maxRow = stmts.maxPullRequestNumberForProject.get(args.projectId) as {
      max_number: number;
    };
    const number = maxRow.max_number + 1;
    const id = uuidv4();
    stmts.insertPullRequest.run(
      id,
      args.projectId,
      number,
      args.title,
      args.body,
      args.headBranch,
      args.baseBranch,
      args.headSha,
      args.author,
      now,
      now,
    );
    // Consume a pending `git push -o automerge` intent recorded before the PR
    // existed: arm the freshly-created PR and clear the intent so it fires once.
    const intent = stmts.getPrAutoMergeIntent.get(args.projectId, args.headBranch) as
      | { branch: string }
      | undefined;
    if (intent) {
      stmts.setPullRequestAutoMerge.run(1, now, id);
      stmts.deletePrAutoMergeIntent.run(args.projectId, args.headBranch);
    }
    const row = stmts.getPullRequestByNumber.get(args.projectId, number) as PullRequestRow;
    return { row, created: true };
  });
  // Take the write lock before the first read. The WAL checkpoint worker writes
  // through its own connection, and SQLite does not wait on `busy_timeout` when a
  // transaction that already read has to upgrade: it fails with SQLITE_BUSY.
  return run.immediate();
}

export function getPullRequest(
  stmts: Stmts,
  projectId: string,
  number: number,
): PullRequestRow | null {
  return (
    (stmts.getPullRequestByNumber.get(projectId, number) as PullRequestRow | undefined) ?? null
  );
}

export type PrListState = 'open' | 'closed' | 'all';

export function listPullRequests(
  stmts: Stmts,
  projectId: string,
  state: PrListState,
  limit: number,
  offset = 0,
): PullRequestRow[] {
  return stmts.listPullRequestsForProject.all(
    projectId,
    state,
    state,
    state,
    limit,
    Math.max(0, Math.trunc(offset)),
  ) as PullRequestRow[];
}

/**
 * Every PR (any state) whose base or head branch is `branch`. Unbounded — the
 * set is naturally scoped to a single branch, so nothing gets paged out.
 *
 * The branch is trimmed before matching so it agrees with the in-memory
 * matchers (`matchEpicForPrBranches` / `prsForEpicFeatureBranch`), which treat
 * blank-after-trim as "no branch". A blank branch returns `[]` rather than
 * running a predicate that could never match a stored (trimmed) branch.
 */
export function listPullRequestsForBranch(
  stmts: Stmts,
  projectId: string,
  branch: string,
): PullRequestRow[] {
  const normalized = branch.trim();
  if (!normalized) return [];
  return stmts.listPullRequestsForBranch.all(projectId, normalized, normalized) as PullRequestRow[];
}

/**
 * Guarded open → merged transition. Returns the updated row, or null when
 * the row wasn't open anymore (someone else merged/closed it first).
 */
export function markMerged(
  stmts: Stmts,
  row: PullRequestRow,
  args: { mergedSha: string; mergedBy: string; mergeMethod: 'squash' | 'merge' },
): PullRequestRow | null {
  const now = Date.now();
  const result = stmts.markPullRequestMerged.run(
    args.mergedSha,
    args.mergedBy,
    args.mergeMethod,
    now,
    now,
    row.id,
  );
  if (result.changes === 0) return null;
  return getPullRequest(stmts, row.project_id, row.number);
}

/** Durable record of a native merge about to move its base ref. */
export function recordMergeIntent(
  stmts: Stmts,
  row: PullRequestRow,
  args: {
    headSha: string;
    baseShaBefore: string;
    mergedSha: string;
    mergeMethod: 'squash' | 'merge';
    actor: string;
    deleteHeadBranch: boolean;
  },
): void {
  stmts.upsertNativePrMergeIntent.run(
    row.id,
    row.project_id,
    row.number,
    row.base_branch,
    row.head_branch,
    args.headSha,
    args.baseShaBefore,
    args.mergedSha,
    args.mergeMethod,
    args.actor,
    args.deleteHeadBranch ? 1 : 0,
    Date.now(),
  );
}

export function getMergeIntent(stmts: Stmts, prId: string): NativePrMergeIntentRow | null {
  return (stmts.getNativePrMergeIntent.get(prId) as NativePrMergeIntentRow | undefined) ?? null;
}

export function listMergeIntents(stmts: Stmts): NativePrMergeIntentRow[] {
  return stmts.listNativePrMergeIntents.all() as NativePrMergeIntentRow[];
}

export function clearMergeIntent(stmts: Stmts, prId: string): void {
  stmts.deleteNativePrMergeIntent.run(prId);
}

/**
 * `markMerged` and the intent delete in one transaction: a crash leaves
 * either both (boot finishes the merge) or neither (nothing to do).
 */
export function markMergedClearingIntent(
  stmts: Stmts,
  row: PullRequestRow,
  args: { mergedSha: string; headSha: string; mergedBy: string; mergeMethod: 'squash' | 'merge' },
): PullRequestRow | null {
  return getDb().transaction(() => {
    const updated = markMerged(stmts, row, args);
    if (updated) stmts.setPullRequestMergedHead.run(args.headSha, row.id);
    clearMergeIntent(stmts, row.id);
    return updated && { ...updated, merged_head_sha: args.headSha };
  })();
}

/**
 * Records the revert commit on a merged PR. Returns null when the row wasn't
 * merged or was already reverted — the guard lives in SQL, so two concurrent
 * reverts can't both claim the row.
 */
export function markReverted(
  stmts: Stmts,
  row: PullRequestRow,
  args: { revertSha: string; revertedBy: string },
): PullRequestRow | null {
  const now = Date.now();
  const result = stmts.markPullRequestReverted.run(
    args.revertSha,
    args.revertedBy,
    now,
    now,
    row.id,
  );
  if (result.changes === 0) return null;
  return getPullRequest(stmts, row.project_id, row.number);
}

/**
 * Retargets an open PR onto a new base branch. Returns null when the row
 * wasn't open (the guard lives in SQL). The diff/mergeability recompute from
 * base_branch at read time, so this row update is the whole retarget.
 */
export function retargetBase(
  stmts: Stmts,
  row: PullRequestRow,
  baseBranch: string,
): PullRequestRow | null {
  const result = stmts.updatePullRequestBase.run(baseBranch, Date.now(), row.id);
  if (result.changes === 0) return null;
  return getPullRequest(stmts, row.project_id, row.number);
}

/** Guarded open → closed transition; null when the row wasn't open. */
export function markClosed(stmts: Stmts, row: PullRequestRow): PullRequestRow | null {
  const now = Date.now();
  const result = stmts.markPullRequestClosed.run(now, now, row.id);
  if (result.changes === 0) return null;
  return getPullRequest(stmts, row.project_id, row.number);
}
