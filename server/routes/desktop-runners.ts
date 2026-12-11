/**
 * REST view of the caller's connected desktop runners. The runner socket
 * itself is `/api/desktop-runner/ws` (see `desktop-runner/hub-websocket.ts`).
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import {
  desktopRunnerRegistry,
  type DesktopRunnerInfo,
  type DesktopRunnerRegistry,
} from '../desktop-runner/registry.js';
import { getDb } from '../db.js';
import {
  SqliteDetachedMachinesStore,
  type DetachedMachinesStore,
} from '../desktop-runner/detached-machines.js';

export default function createDesktopRunnersRoutes(
  deps: { registry?: DesktopRunnerRegistry; detached?: DetachedMachinesStore } = {},
): Router {
  const registry = deps.registry ?? desktopRunnerRegistry;
  let detachedStore = deps.detached ?? null;
  const detached = () => (detachedStore ??= new SqliteDetachedMachinesStore(getDb()));
  // A machine that connects (or links a folder while connected) is back in
  // every project it has a folder for, whether or not anyone lists runners.
  const rejoin = ({ userId, machineId, folders }: DesktopRunnerInfo) => {
    for (const folder of folders) detached().remove(userId, folder.remoteProjectId, machineId);
  };
  registry.on('connect', rejoin);
  registry.on('folders', rejoin);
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
    const runners = registry.listRunners(userId).map(({ machineId, machineName, folders }) => ({
      machineId,
      machineName,
      // `userId` names the owner, so the per-viewer machine redaction keeps
      // the caller's own machines as they are.
      userId,
      linked: folders.some((f) => f.remoteProjectId === projectId),
    }));
    const store = detached();
    const detachedIds = new Set(store.list(userId, projectId));
    for (const runner of runners) {
      // Connected with a folder linked to this project: it is in the project again.
      if (runner.linked && detachedIds.delete(runner.machineId)) {
        store.remove(userId, projectId, runner.machineId);
      }
    }
    res.json({
      runners: runners.filter((r) => !detachedIds.has(r.machineId)),
      detachedMachineIds: [...detachedIds],
    });
  });

  router.post(
    '/api/projects/:projectId/desktop-runners/:machineId/detach',
    (req: Request, res: Response) => {
      const userId = (req as AuthenticatedRequest).authUserId;
      if (!userId) {
        res.status(401).json({ error: 'A signed-in user is required to detach a machine.' });
        return;
      }
      const projectId = String(req.params.projectId);
      const machineId = String(req.params.machineId);
      const runner = registry.listRunners(userId).find((r) => r.machineId === machineId);
      if (runner?.folders.some((f) => f.remoteProjectId === projectId)) {
        res.status(409).json({
          error: `${runner.machineName || 'This machine'} is connected with a folder linked to this project. Unlink the folder in the desktop app first.`,
          code: 'machine_linked',
        });
        return;
      }
      detached().add(userId, projectId, machineId);
      res.json({ ok: true, machineId });
    },
  );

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
