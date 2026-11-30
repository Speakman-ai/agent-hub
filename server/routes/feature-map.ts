/**
 * REST surface for a project's feature map (`.agent-hub/features.yaml` in the
 * project checkout). Schemas live in `feature-map.openapi.ts`.
 *
 *   GET /api/projects/:projectId/features            raw YAML + parsed entries
 *   GET /api/projects/:projectId/features/list       ids and names only
 *   GET /api/projects/:projectId/features/:featureId one entry
 *   PUT /api/projects/:projectId/features            validate, then write (Admin)
 *
 * Reads go through the app-level project visibility gate. A malformed file is
 * reported in `error` with a 200 so the settings editor can still load and fix
 * it. PUT writes the checkout's working tree only; committing is left to a
 * human or an agent session.
 */
import { Router, type Request, type Response } from 'express';
import { requireRole } from '../roles.js';
import {
  FEATURE_MAP_RELATIVE_PATH,
  listFeatures,
  loadFeatureMap,
  saveFeatureMap,
} from '../feature-map.js';
import type { RouteDeps } from '../types.js';

export default function createFeatureMapRoutes(deps: RouteDeps): Router {
  const { findProject } = deps;
  const router = Router();

  const projectRoot = (req: Request, res: Response): { id: string; cwd: string } | null => {
    const project = findProject(req.params.projectId as string);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return null;
    }
    if (!project.cwd) {
      res.status(409).json({ error: 'no_checkout', message: 'Project has no checkout directory.' });
      return null;
    }
    return { id: project.id, cwd: project.cwd };
  };

  router.get('/api/projects/:projectId/features', async (req: Request, res: Response) => {
    const p = projectRoot(req, res);
    if (!p) return;
    const loaded = await loadFeatureMap(p.cwd);
    res.json({
      project_id: p.id,
      path: FEATURE_MAP_RELATIVE_PATH,
      exists: loaded.exists,
      content: loaded.content,
      features: loaded.map?.features ?? [],
      error: loaded.error,
    });
  });

  router.get('/api/projects/:projectId/features/list', async (req: Request, res: Response) => {
    const p = projectRoot(req, res);
    if (!p) return;
    const loaded = await loadFeatureMap(p.cwd);
    res.json({
      project_id: p.id,
      features: loaded.map ? listFeatures(loaded.map) : [],
      error: loaded.error,
    });
  });

  router.get(
    '/api/projects/:projectId/features/:featureId',
    async (req: Request, res: Response) => {
      const p = projectRoot(req, res);
      if (!p) return;
      const loaded = await loadFeatureMap(p.cwd);
      if (loaded.error) {
        return res.status(422).json({ error: 'feature_map_invalid', ...loaded.error });
      }
      const feature = loaded.map?.features.find((f) => f.id === req.params.featureId);
      if (!feature) return res.status(404).json({ error: 'Feature not found' });
      return res.json({ project_id: p.id, feature });
    },
  );

  router.put(
    '/api/projects/:projectId/features',
    requireRole('Admin'),
    async (req: Request, res: Response) => {
      const p = projectRoot(req, res);
      if (!p) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.content !== 'string') {
        return res.status(400).json({ error: 'content must be a string' });
      }
      try {
        const saved = await saveFeatureMap(p.cwd, body.content);
        if (!saved.ok) {
          return res.status(400).json({ error: 'feature_map_invalid', ...saved.error });
        }
        return res.json({ ok: true, project_id: p.id, features: saved.map.features });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[feature-map] write failed for project=${p.id}: ${message}`);
        return res.status(500).json({ error: 'write_failed', message });
      }
    },
  );

  return router;
}
