/**
 * Read surface for a session's verification evidence (see
 * server/verification-evidence.ts). Finalize review reads it to show what the
 * dev agent proved in the preview before the diff. Schemas live in
 * `verification-evidence.openapi.ts`.
 */
import { Router, type Request, type Response } from 'express';
import type { RouteDeps } from '../types.js';
import type { AuthenticatedRequest } from '../auth.js';
import { userOwnsSession } from '../session-ownership.js';
import { getSessionVerificationGate } from '../verification-evidence.js';

export default function createVerificationEvidenceRoutes(deps: RouteDeps): Router {
  const { stmts, findAgent } = deps;
  const router = Router();

  router.get('/api/sessions/:sessionId/verification', async (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const gate = await getSessionVerificationGate({ stmts, findAgent }, sessionId);
    if (!gate) return res.status(404).json({ error: 'Session not found' });
    return res.json(gate);
  });

  return router;
}
