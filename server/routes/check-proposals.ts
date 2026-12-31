/**
 * Checks the Hub proposed after a mistake kept coming back (`../check-proposals.ts`).
 *
 * Whoever sees the project may read them, agents too, but text that comes from a
 * session only if they may read that session. Approving one releases its
 * card as work and dismissing one silences its root cause, so only a person may,
 * and like other proposals of the reflector it takes an Admin.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import {
  approveCheckProposal,
  CheckProposalError,
  checkProposalCounts,
  dismissCheckProposal,
  listCheckProposals,
  type SessionAccess,
} from '../check-proposals.js';
import { isAgentCaller } from '../person-caller.js';
import { requireRole } from '../roles.js';
import {
  callerCanReadAllSessions,
  resolveOwnerUserId,
  userCanReadSession,
} from '../session-ownership.js';
import type { RouteDeps } from '../types.js';
import {
  CheckProposalQuerySchema,
  CheckProposalStatsQuerySchema,
} from './check-proposals.openapi.js';

export default function createCheckProposalRoutes(
  deps: Pick<RouteDeps, 'stmts' | 'findProject' | 'broadcast'>,
): Router {
  const router = Router();

  const accessOf =
    (req: Request): SessionAccess =>
    (sessionId) =>
      sessionId
        ? userCanReadSession(req as AuthenticatedRequest, sessionId)
        : callerCanReadAllSessions(req as AuthenticatedRequest);

  router.get('/api/projects/:projectId/check-proposals', (req: Request, res: Response) => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const query = CheckProposalQuerySchema.safeParse(req.query);
    if (!query.success) return res.status(400).json({ error: 'status: not a known status' });
    const { status } = query.data;
    const proposals = listCheckProposals(
      deps.stmts,
      project.id,
      accessOf(req),
      status === 'all' ? undefined : status,
    );
    return res.json({ proposals });
  });

  router.get('/api/projects/:projectId/stats/check-proposals', (req: Request, res: Response) => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const query = CheckProposalStatsQuerySchema.safeParse(req.query);
    if (!query.success) {
      const issue = query.error.issues[0];
      return res.status(400).json({ error: `${issue?.path.join('.')}: ${issue?.message}` });
    }
    return res.json(checkProposalCounts({ projectId: project.id, ...query.data }));
  });

  const decide =
    (run: typeof approveCheckProposal) =>
    (req: Request, res: Response): void => {
      const project = deps.findProject(req.params.projectId as string);
      if (!project) {
        res.status(404).json({ error: 'Project not found' });
        return;
      }
      const userId = resolveOwnerUserId(req as AuthenticatedRequest);
      try {
        const id = req.params.proposalId as string;
        res.json(run(deps, { project, id, userId, mayRead: accessOf(req) }));
      } catch (err) {
        if (!(err instanceof CheckProposalError)) throw err;
        res.status(err.status).json({ error: err.message });
      }
    };
  const personOnly = (req: Request, res: Response, next: () => void): void => {
    if (!isAgentCaller(req)) return next();
    res.status(403).json({
      error: 'Only a person can approve or dismiss a proposed check.',
      code: 'person_only',
    });
  };

  router.post(
    '/api/projects/:projectId/check-proposals/:proposalId/approve',
    personOnly,
    requireRole('Admin'),
    decide(approveCheckProposal),
  );
  router.post(
    '/api/projects/:projectId/check-proposals/:proposalId/dismiss',
    personOnly,
    requireRole('Admin'),
    decide(dismissCheckProposal),
  );

  return router;
}
