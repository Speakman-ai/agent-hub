/**
 * REST view of the caller's connected desktop runners. The runner socket
 * itself is `/api/desktop-runner/ws` (see `desktop-runner/hub-websocket.ts`).
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { desktopRunnerRegistry, type DesktopRunnerRegistry } from '../desktop-runner/registry.js';

export default function createDesktopRunnersRoutes(
  deps: { registry?: DesktopRunnerRegistry } = {},
): Router {
  const registry = deps.registry ?? desktopRunnerRegistry;
  const router = Router();

  // Project-scoped so the desktop gateway selects the project's Hub. The
  // registry is still scoped to the caller; no other person's machines leak.
  router.get('/api/projects/:projectId/desktop-runners', (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).authUserId;
    if (!userId) {
      res.status(401).json({ error: 'A signed-in user is required to list desktop runners.' });
      return;
    }
    const projectId = String(req.params.projectId);
    res.json({
      // `userId` names the owner, so the per-viewer machine redaction keeps
      // the caller's own machines as they are.
      runners: registry.listRunners(userId).map(({ machineId, machineName, folders }) => ({
        machineId,
        machineName,
        userId,
        linked: folders.some((f) => f.remoteProjectId === projectId),
      })),
    });
  });

  router.get('/api/desktop-runners', (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).authUserId;
    if (!userId) {
      res.status(401).json({ error: 'A signed-in user is required to list desktop runners.' });
      return;
    }
    const runners = registry
      .listRunners(userId)
      .map(({ machineId, machineName, appVersion, connectedAt, folders }) => ({
        machineId,
        machineName,
        userId,
        appVersion,
        connectedAt,
        folders,
      }));
    res.json({ runners });
  });

  return router;
}
