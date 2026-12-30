/**
 * `GET /api/projects/:projectId/setup-status`: what a self-running project has set
 * up and what is missing (`project-setup-status.ts`). 404 on any other project.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { readSetupStatus, type SetupStatusDeps } from '../project-setup-status.js';
import { hasAtLeastRole } from '../roles.js';
import type { SetupStatusWire } from '../../shared/utils/setupStatus.js';
import './project-setup-status.openapi.js';

export default function createProjectSetupStatusRoutes(deps: SetupStatusDeps): Router {
  const router = Router();
  router.get('/api/projects/:projectId/setup-status', async (req: Request, res: Response) => {
    const project = deps.findProject(String(req.params.projectId));
    try {
      const items = project && (await readSetupStatus(deps, project));
      if (!items) {
        res.status(404).json({ error: 'Project not found' });
        return;
      }
      res.json({
        projectId: project.id,
        // What the setup routes ask for.
        canStart: hasAtLeastRole((req as AuthenticatedRequest).authRole, 'Admin'),
        items,
      } satisfies SetupStatusWire);
    } catch (err) {
      console.error(`[setup-status] project=${String(req.params.projectId)} failed:`, err);
      res.status(500).json({ error: 'Internal error' });
    }
  });
  return router;
}
