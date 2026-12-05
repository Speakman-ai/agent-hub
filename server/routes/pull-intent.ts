/**
 * The request behind an Agent Hub-hosted PR (see server/pull-intent.ts).
 * Schemas live in `pull-intent.openapi.ts`.
 *
 * The route sits under `/api/projects/:projectId`, so project visibility
 * decides who sees that a session authored the PR. The prompt text itself is
 * only returned to callers who can read that session, because sessions are
 * private to their owner.
 */
import { Router, type Request, type Response } from 'express';
import type { PullRequestRow, RouteDeps } from '../types.js';
import type { AuthenticatedRequest } from '../auth.js';
import { userOwnsSession } from '../session-ownership.js';
import { buildPullIntent, originatingSessionForBranch } from '../pull-intent.js';

export default function createPullIntentRoutes(deps: RouteDeps): Router {
  const { stmts, findAgent } = deps;
  const router = Router();

  router.get('/api/projects/:projectId/pulls/:number/intent', (req: Request, res: Response) => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const number = Number.parseInt(String(req.params.number), 10);
    if (!Number.isFinite(number) || number <= 0) {
      return res.status(400).json({ error: 'Invalid PR number' });
    }
    const pr = stmts.getPullRequestByNumber.get(project.id, number) as PullRequestRow | undefined;
    if (!pr) return res.status(404).json({ error: 'Pull request not found' });

    const session = originatingSessionForBranch({ stmts, findAgent }, project.id, pr.head_branch);
    if (!session) return res.json({ intent: null });
    const canRead = userOwnsSession(req as AuthenticatedRequest, session.id);
    return res.json({ intent: buildPullIntent({ stmts, findAgent }, session, canRead) });
  });

  return router;
}
