/**
 * Manual merge of a branch Finalize shipped into a desktop project's own
 * folder (`local-branch:<base>...<head>` in place of a PR URL).
 *
 *   POST /api/projects/:projectId/finalize/local-merge  { cardId } | { runId }
 *
 * At Build and Push there is no PR on any host, so this is the only way to
 * land the branch. It runs the same merge as Auto Merge (`mergeIntoLocalRepo`),
 * except that a base checked out in one clean folder fast-forwards there
 * (a person pressed Merge, so their checkout may move). Then it runs the
 * same card side effects (`handleGithubCardOnMerge`), so the card
 * goes Done and the epic's next phase can start.
 */
import { Router, Request, Response } from 'express';
import type { FinalizeRunRow, KanbanCardRow, RouteDeps, SessionRow } from '../types.js';
import type { AuthenticatedRequest } from '../auth.js';
import { requireRole } from '../roles.js';
import { isPersonStart } from '../person-caller.js';
import { goalsRefuseAutomatedMerge } from '../project-goals-merge.js';
import { getDb } from '../db.js';
import { getOrCreateBoard } from './board.js';
import { handleGithubCardOnMerge } from '../github-card-on-merge.js';
import { isLocalOnlyProject } from '../project-mode.js';
import {
  mergeIntoLocalRepo,
  missingLocalShipBranches,
  parseLocalShipUrl,
} from '../finalize/local-repo-ship.js';
import { LocalBranchMergeRequest } from './local-branch-merge.openapi.js';

function actorFor(req: Request): string {
  const areq = req as AuthenticatedRequest;
  return areq.authUser ?? areq.authUserId ?? 'unknown';
}

export default function createLocalBranchMergeRoutes(deps: RouteDeps): Router {
  const { stmts, findProject } = deps;
  const router = Router();

  router.post(
    '/api/projects/:projectId/finalize/local-merge',
    requireRole('User'),
    async (req: Request, res: Response) => {
      const db = getDb();
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const parsed = LocalBranchMergeRequest.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Send exactly one of cardId or runId' });
      }
      const { cardId, runId } = parsed.data;

      let prUrl: string | null = null;
      let title: string | null = null;
      let sessionId: string | null = null;
      if (cardId) {
        const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
        const boardId = getOrCreateBoard(stmts, project.id).board.id;
        if (!card || card.board_id !== boardId) {
          return res.status(404).json({ error: 'Card not found' });
        }
        prUrl = card.pr_url;
        title = card.title;
        sessionId = card.session_id;
      } else if (runId) {
        const run = stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
        if (!run || run.project_id !== project.id) {
          return res.status(404).json({ error: 'Finalize run not found' });
        }
        prUrl = run.pr_url;
        sessionId = run.session_id;
        if (run.card_id) {
          const card = stmts.getKanbanCard.get(run.card_id) as KanbanCardRow | undefined;
          title = card?.title ?? null;
        }
      }

      const session = sessionId
        ? (stmts.getSession.get(sessionId) as SessionRow | undefined)
        : undefined;
      const ownerUserId = session?.owner_user_id ?? null;

      const ref = parseLocalShipUrl(prUrl);
      if (!ref || !prUrl) {
        return res.status(400).json({ error: 'This was not shipped to a local branch' });
      }
      // The reference is editable on the card, so only a project whose
      // branches really live in its own folder may be merged this way.
      if (!isLocalOnlyProject(project) || project.gitHost === 'agenthub' || !project.cwd) {
        return res
          .status(400)
          .json({ error: 'Only a project on this computer can merge a local branch' });
      }

      const missing = await missingLocalShipBranches(project.cwd, ref);
      if (missing.length > 0) {
        return res.status(409).json({
          error: `Branch ${missing.join(' and ')} no longer exists in ${project.cwd}`,
        });
      }

      const actor = actorFor(req);
      const result = await mergeIntoLocalRepo({
        project,
        shipUrl: prUrl,
        title,
        actor,
        ownerUserId,
        fastForwardCheckout: true,
        ...(!isPersonStart(req) && {
          landCheck: (land) => goalsRefuseAutomatedMerge(db, stmts, project, land),
        }),
      });
      if (!result.merged) return res.status(409).json({ error: result.note });

      handleGithubCardOnMerge(
        { stmts, broadcast: deps.broadcast },
        {
          projectId: project.id,
          prUrl,
          prTitle: title,
          headRef: ref.headBranch,
          mergedBy: actor,
          mergeMethod: 'squash',
          ...(result.staleWorktrees.length ? { staleWorktrees: result.staleWorktrees } : {}),
        },
      );

      return res.json({
        merged: true,
        baseBranch: ref.baseBranch,
        headBranch: ref.headBranch,
        mergedSha: result.mergedSha,
        note: result.note,
        staleWorktrees: result.staleWorktrees,
      });
    },
  );

  return router;
}
