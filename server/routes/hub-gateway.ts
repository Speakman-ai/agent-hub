/**
 * GET /api/local/hub-gateway/projects: linked projects whose REST calls the
 * desktop server forwards to their Hub (`server/hub-gateway.ts`), with each
 * project's last known reachability. Local mode only.
 */
import { Router, type Request, type Response } from 'express';
import { isLocalBundledServer } from '../local-mode.js';
import { listGatewayProjects } from '../hub-gateway.js';
import type { Project } from '../types.js';

export default function createHubGatewayRoutes(deps: { getProjects: () => Project[] }): Router {
  const router = Router();
  router.get('/api/local/hub-gateway/projects', (_req: Request, res: Response) => {
    if (!isLocalBundledServer()) {
      res.status(404).json({ error: 'Not found', code: 'not_found' });
      return;
    }
    res.json({ projects: listGatewayProjects(deps.getProjects) });
  });
  return router;
}
