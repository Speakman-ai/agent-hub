/**
 * Desktop app: state and manual trigger of the project folder's default
 * branch sync (`server/default-branch-sync.ts`).
 *
 *   GET  /api/projects/:projectId/default-branch-sync
 *   POST /api/projects/:projectId/default-branch-sync
 */
import { Router, Request, Response } from 'express';
import type { RouteDeps } from '../types.js';
import { requireRole } from '../roles.js';
import { getDefaultBranchSyncer, syncsDefaultBranch } from '../default-branch-sync.js';
import './default-branch-sync.openapi.js';

export default function createDefaultBranchSyncRoutes(
  deps: Pick<RouteDeps, 'findProject'>,
): Router {
  const router = Router();
  const path = '/api/projects/:projectId/default-branch-sync';

  router.get(path, requireRole('User'), (req: Request, res: Response) => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const syncer = getDefaultBranchSyncer();
    res.json({
      enabled: !!syncer && syncsDefaultBranch(project),
      available: !!syncer,
      last: syncer?.last(project.id) ?? null,
    });
  });

  router.post(path, requireRole('User'), async (req: Request, res: Response) => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const syncer = getDefaultBranchSyncer();
    if (!syncer || !syncsDefaultBranch(project)) {
      return res
        .status(409)
        .json({ error: 'Keep default branch up to date is not on for this project.' });
    }
    res.json(await syncer.sync(project));
  });

  return router;
}
