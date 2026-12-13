/**
 * How many commits an epic worker's branch has on top of its base branch.
 * The epic manager asks this when a worker's turn ends idle: zero means the
 * card has nothing that could ever merge and close it.
 */
import type { SessionRow, Stmts } from './types.js';
import { resolveSessionPrBaseBranch } from './kanban-pr-base.js';
import { sessionWorktreeIoFor } from './session-worktree-io.js';
import { resolveDefaultBranchIn } from './git-default-branch.js';
import type { SessionWorktreeIo } from './session-env/worktree-io.js';

/**
 * Commits ahead of the base branch, 0 when the worker has no worktree (its
 * setup failed, so nothing can merge), or null when git cannot tell.
 *
 * The base is the one the worker's PR targets: the session's override, then
 * its card's, then the epic's, then the repository default. Compared against
 * that base, not the upstream: a pushed branch is up to date with its
 * upstream and still has commits to merge.
 */
export async function epicWorkerCommitsAhead(
  stmts: Pick<Stmts, 'getKanbanCardBySession' | 'getKanbanEpic'>,
  session: Pick<SessionRow, 'id' | 'worktree_path' | 'pr_base_branch'>,
  ioFor: (sessionId: string, hostPath: string) => Promise<SessionWorktreeIo> = sessionWorktreeIoFor,
): Promise<number | null> {
  if (!session.worktree_path) return 0;
  const io = await ioFor(session.id, session.worktree_path);
  const base = resolveSessionPrBaseBranch(stmts, session) ?? (await resolveDefaultBranchIn(io));
  if (!base) return null;
  for (const ref of [`origin/${base}`, base]) {
    const out = await io.git(['rev-list', '--count', `${ref}..HEAD`]);
    if (out.exitCode !== 0) continue;
    const n = Number.parseInt(out.stdout.trim(), 10);
    if (Number.isFinite(n)) return n;
  }
  return null;
}
