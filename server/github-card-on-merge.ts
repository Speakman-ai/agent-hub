/**
 * Kanban side effects for a github.com PR that Agent Hub knows has merged.
 *
 * Native Agent Hub-hosted PRs run through native-pr/card-on-merge.ts. This file
 * covers GitHub-backed projects where the merge happened through Agent Hub's
 * own `/api/pr/merge` route or Finalize auto-merge. It mirrors the native path:
 * resolve/link the card, move it to a Done-ish column, write an audit comment,
 * and emit the legacy `webhook_pr_merged` broadcast used by push notifications.
 * It also asks the default-branch watcher to poll, so CI on push starts now.
 */
import { randomUUID } from 'crypto';
import type { BroadcastFn, KanbanCardRow, KanbanColumnRow, Stmts } from './types.js';
import { pickDoneColumn } from './card-auto-close.js';
import { findKanbanCardForIncomingPr, linkKanbanCardPrUrl } from './kanban-pr-link.js';
import { getOrCreateBoard } from './routes/board.js';
import { maybeDispatchWikiDocOnMerge } from './wiki-doc-session.js';
import { recordGithubPrMerge } from './github-pr-merges.js';
import { closeResolvePrCardsOnMerge } from './resolve-card-on-merge.js';
import { requestDefaultBranchPoll } from './git-host/default-branch-poll-request.js';
import { reportDefect } from './signals/escaped-defect-events.js';
import { parseLocalShipUrl } from './finalize/local-repo-ship.js';

export interface GithubCardOnMergeDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
}

export interface GithubCardOnMergeArgs {
  projectId: string;
  prUrl: string;
  prNumber?: number;
  prTitle?: string | null;
  headRef?: string | null;
  mergedBy: string;
  mergeMethod?: string | null;
  /** Local merges: worktrees left on the base's old commit, named in the comment. */
  staleWorktrees?: ReadonlyArray<{ path: string; command: string }>;
}

function mergeComment(args: GithubCardOnMergeArgs): string {
  const how = `(${args.mergeMethod ?? 'squash'}) by ${args.mergedBy}`;
  const local = parseLocalShipUrl(args.prUrl);
  if (local) {
    const merged = `Merged ${local.headBranch} into ${local.baseBranch} locally ${how}`;
    const behind = (args.staleWorktrees ?? []).map(
      (t) =>
        `${t.path} still has the old ${local.baseBranch} files. Run \`${t.command}\` in that folder to bring it level.`,
    );
    return [merged, ...behind].join('\n\n');
  }
  return `Merged PR #${args.prNumber ?? '?'} ${how}`;
}

export function handleGithubCardOnMerge(
  deps: GithubCardOnMergeDeps,
  args: GithubCardOnMergeArgs,
): void {
  const { stmts, broadcast } = deps;
  const { projectId, prUrl } = args;
  recordGithubPrMerge({
    projectId,
    prUrl,
    prNumber: args.prNumber,
    headRef: args.headRef,
  });

  // The merge moved a branch on GitHub; if it was the default branch, start
  // its CI on push run now rather than on the watcher's next poll.
  requestDefaultBranchPoll(projectId);

  let card: KanbanCardRow | undefined;
  let cols: KanbanColumnRow[] = [];
  try {
    const board = getOrCreateBoard(stmts, projectId);
    cols = board.columns;
    const found = findKanbanCardForIncomingPr(stmts, board.board.id, {
      prUrl,
      headRef: args.headRef,
      prTitle: args.prTitle,
      cols,
      prNumber: args.prNumber,
    });
    card = found.card;
    if (card && found.path !== 'already_linked') {
      linkKanbanCardPrUrl(stmts, broadcast, projectId, card, prUrl, found.path, args.prNumber);
    }
  } catch (err: unknown) {
    console.warn(
      `[github-pr] card discovery failed for ${prUrl}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  if (card) {
    try {
      const freshBoard = getOrCreateBoard(stmts, projectId);
      cols = freshBoard.columns;
      const done = pickDoneColumn(cols);
      const fresh = stmts.getKanbanCard.get(card.id) as KanbanCardRow | undefined;
      if (done && fresh && fresh.column_id !== done.id) {
        stmts.moveKanbanCard.run(done.id, 0, card.id);
        broadcast({ type: 'kanban_update', projectId });
        broadcast({
          type: 'card_moved',
          // One id per move: lets subscribers tell a repeat broadcast from a new move.
          moveId: randomUUID(),
          projectId,
          cardId: card.id,
          cardTitle: fresh.title,
          columnName: done.name,
          assignee: fresh.assignee,
          prUrl: fresh.pr_url ?? prUrl,
          sessionId: fresh.session_id || undefined,
        });
      }
      stmts.createKanbanCardComment.run(randomUUID(), card.id, 'agenthub', mergeComment(args));
      broadcast({ type: 'kanban_update', projectId });
    } catch (err: unknown) {
      console.warn(
        `[github-pr] card Done-move failed for ${prUrl}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  if (args.prNumber) {
    // A "[Resolve PR #N]" session's own card is not the PR's linked card.
    try {
      const b = getOrCreateBoard(stmts, projectId);
      closeResolvePrCardsOnMerge(
        { stmts, broadcast },
        {
          projectId,
          boardId: b.board.id,
          columns: b.columns,
          prNumber: args.prNumber,
          excludeCardId: card?.id,
        },
      );
    } catch (err: unknown) {
      console.warn(
        `[github-pr] Resolve PR card close failed for ${projectId}#${args.prNumber}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  broadcast({
    type: 'webhook_pr_merged',
    projectId,
    prNumber: args.prNumber,
    prUrl,
    cardId: card?.id,
    cardTitle: card?.title,
    mergedBy: args.mergedBy,
  });

  reportDefect({ kind: 'merge', projectId });

  maybeDispatchWikiDocOnMerge({
    projectId,
    card: card ?? null,
    prNumber: args.prNumber,
    prTitle: args.prTitle,
    prUrl,
  });
}
