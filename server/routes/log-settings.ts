/** `GET` and `PATCH /api/projects/:projectId/logs/settings`. */
import { Router, type Request, type Response } from 'express';
import { getLogProjectSettings, setLogProjectSettings } from '../logs/log-settings-store.js';
import { canViewProject } from '../project-visibility.js';
import { resolveVisibilityCaller } from '../project-visibility-middleware.js';
import { requireRole } from '../roles.js';
import type { RouteDeps } from '../types.js';
import { LogSettingsPatch } from './log-settings.openapi.js';

export default function createLogSettingsRoutes({ findProject }: RouteDeps): Router {
  const router = Router({ mergeParams: true });

  const visibleProjectId = (req: Request, res: Response): string | null => {
    const projectId = req.params.projectId as string;
    const project = findProject(projectId);
    if (project && canViewProject(project, resolveVisibilityCaller(req))) return projectId;
    res.status(404).json({ error: 'Project not found' });
    return null;
  };

  router.get(
    '/api/projects/:projectId/logs/settings',
    requireRole('User'),
    (req: Request, res: Response) => {
      const projectId = visibleProjectId(req, res);
      if (projectId) res.json(getLogProjectSettings(projectId));
    },
  );

  router.patch(
    '/api/projects/:projectId/logs/settings',
    requireRole('Admin'),
    (req: Request, res: Response) => {
      const projectId = visibleProjectId(req, res);
      if (!projectId) return;
      const parsed = LogSettingsPatch.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid settings' });
        return;
      }
      res.json(setLogProjectSettings(projectId, parsed.data, Date.now()));
    },
  );

  return router;
}
