/**
 * Finalize on a desktop app's Local session in a project linked to a Hub:
 * `POST /api/sessions/:sessionId/move-to-hub` moves the session to the Hub,
 * which finalizes it (see `desktop-runner/local-session-handoff.ts`). Only the
 * desktop app's bundled server serves it; elsewhere it is 404.
 */
import { Router, type Request, type Response } from 'express';
import { isLocalBundledServer } from '../local-mode.js';
import type { AuthenticatedRequest } from '../auth.js';
import { userOwnsSession } from '../session-ownership.js';
import { checkLevelApproval, takeLevelApproval } from '../session-level-approval.js';
import {
  moveLocalSessionToHub,
  type LocalHandoffDeps,
} from '../desktop-runner/local-session-handoff.js';

export default function createLocalSessionMoveRoutes(
  deps: LocalHandoffDeps,
  opts: { move?: typeof moveLocalSessionToHub; localServer?: () => boolean } = {},
): Router {
  const router = Router();
  const move = opts.move ?? moveLocalSessionToHub;
  const localServer = opts.localServer ?? isLocalBundledServer;

  router.post('/api/sessions/:sessionId/move-to-hub', async (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    if (!localServer()) return res.status(404).json({ error: 'not_found' });
    if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
      return res.status(404).json({ error: 'not_found', message: 'Session not found.' });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await move(deps, {
      sessionId,
      machineId: body.machineId,
      commitAll: body.commitAll,
      commitMessage: body.commitMessage,
      branchName: body.branchName,
      automation: body.automation,
      setBy: (req as AuthenticatedRequest).authUserId ?? null,
      // Moving starts Finalize on the Hub. The hand-off asks with the level it
      // will really send, which for a retry of an unconfirmed move is that
      // move's level, not the request's or the session's current one.
      authorizeLevel: (level, spend) => {
        const args = { kind: 'finalize' as const, level, sessionId };
        if (spend) return takeLevelApproval(req, args)?.body ?? null;
        const check = checkLevelApproval(req, args);
        return check.ok ? null : check.refusal.body;
      },
    });
    if (result.ok) return res.status(200).json(result);
    const { status, ...rest } = result;
    return res.status(status).json(rest);
  });

  return router;
}
