/**
 * POST /api/sessions/:sessionId/forward-check: would a Session forward card
 * posted in this chat start? Starts nothing. The desktop app asks it for a
 * session it runs for this Hub (`hub-forward-check.ts`).
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { z, registerPath } from '../openapi/registry.js';
import { getProjects, findAgent } from '../project-model.js';
import { postedForwardRefusal } from '../session-forward-check.js';
import { userOwnsSession } from '../session-ownership.js';
import type { RouteDeps, SessionRow } from '../types.js';

const ForwardCheckBody = z.object({
  projectId: z.string().max(200).default(''),
  agentId: z.string().min(1).max(200),
  cardId: z.string().max(80).optional(),
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/forward-check',
  summary: 'Check whether a Session forward card would start',
  description:
    'Runs the checks a press of the card runs (project, agent, epic card and its readiness) without starting anything.',
  tags: ['Sessions'],
  request: {
    params: z.object({ sessionId: z.string() }),
    body: { content: { 'application/json': { schema: ForwardCheckBody } } },
  },
  responses: {
    200: {
      description: 'Why the press would be refused, or null when the card would start.',
      content: {
        'application/json': {
          schema: z.object({
            refusal: z.object({ error: z.string(), code: z.string() }).nullable(),
          }),
        },
      },
    },
    400: { description: 'Invalid body' },
    404: { description: 'Session not found, or not owned by the caller' },
  },
});

export default function createSessionForwardCheckRoutes({
  stmts,
}: Pick<RouteDeps, 'stmts'>): Router {
  const router = Router();
  router.post('/api/sessions/:sessionId/forward-check', (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    const session = userOwnsSession(req as AuthenticatedRequest, sessionId)
      ? (stmts.getSession.get(sessionId) as SessionRow | undefined)
      : undefined;
    const chatProject = session ? findAgent(session.agent_id)?.project : null;
    if (!session || session.deleted_at || !chatProject) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const parsed = ForwardCheckBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid card', issues: parsed.error.issues });
      return;
    }
    const refusal = postedForwardRefusal(
      { stmts, getProjects },
      { forward: parsed.data, callingSession: session, chatProject },
    );
    res.json({ refusal: refusal && { error: refusal.error, code: refusal.code } });
  });
  return router;
}
