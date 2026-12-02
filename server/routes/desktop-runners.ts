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
        appVersion,
        connectedAt,
        folders,
      }));
    res.json({ runners });
  });

  return router;
}
