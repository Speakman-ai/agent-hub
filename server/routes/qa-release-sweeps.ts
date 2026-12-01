/**
 * Release sweep REST surface (`/api/projects/:projectId/qa/release-sweeps`):
 * recent sweeps with their summaries, a manual start, and the per-project
 * settings (opt-in and target URL per deploy environment, feature cap, token
 * budget, auto-fix). Members read; writes and manual starts need Admin.
 * Schemas live in `qa-release-sweeps.openapi.ts`.
 */
import { Router, type Request, type Response } from 'express';
import type { z } from 'zod';
import type { AuthenticatedRequest } from '../auth.js';
import { requireRole } from '../roles.js';
import {
  getReleaseSweep,
  getReleaseSweepSettings,
  listReleaseSweeps,
  ReleaseSweepError,
  serializeReleaseSweep,
  startManualReleaseSweep,
  updateReleaseSweepSettings,
  type ReleaseSweepDeps,
} from '../qa-release-sweep.js';
import {
  ListReleaseSweepsQuerySchema,
  StartReleaseSweepRequestSchema,
  UpdateReleaseSweepSettingsRequestSchema,
} from './qa-release-sweeps.openapi.js';

function parse<T extends z.ZodTypeAny>(
  schema: T,
  value: unknown,
  res: Response,
): z.infer<T> | undefined {
  const result = schema.safeParse(value);
  if (!result.success) {
    res.status(400).json({ error: result.error.issues[0]?.message ?? 'Validation failed' });
    return undefined;
  }
  return result.data;
}

export default function createQaReleaseSweepRoutes(deps: ReleaseSweepDeps): Router {
  const { findProject, broadcast } = deps;
  const router = Router();
  const BASE = '/api/projects/:projectId/qa/release-sweeps';

  const handle =
    (fn: (req: Request, res: Response, projectId: string) => void | Promise<void>) =>
    async (req: Request, res: Response): Promise<void> => {
      const projectId = req.params.projectId as string;
      if (!findProject(projectId)) {
        res.status(404).json({ error: 'Project not found' });
        return;
      }
      try {
        await fn(req, res, projectId);
      } catch (e) {
        if (e instanceof ReleaseSweepError) {
          res.status(e.status).json({ error: e.message, code: e.code });
          return;
        }
        console.error('[qa] release sweep route error:', e);
        if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
      }
    };

  router.get(
    BASE,
    handle((req, res, projectId) => {
      const query = parse(ListReleaseSweepsQuerySchema, req.query, res);
      if (!query) return;
      res.json({ sweeps: listReleaseSweeps(projectId, query.limit ?? 10) });
    }),
  );

  router.post(
    BASE,
    requireRole('Admin'),
    handle(async (req, res, projectId) => {
      const body = parse(StartReleaseSweepRequestSchema, req.body ?? {}, res);
      if (!body) return;
      const row = await startManualReleaseSweep(
        deps,
        projectId,
        body.environment,
        (req as AuthenticatedRequest).authUserId ?? null,
      );
      res.status(201).json({ sweep: serializeReleaseSweep(row) });
    }),
  );

  // Registered before /:sweepId so "settings" is never read as a sweep id.
  router.get(
    `${BASE}/settings`,
    handle((_req, res, projectId) => {
      res.json({ settings: getReleaseSweepSettings(projectId) });
    }),
  );

  router.put(
    `${BASE}/settings`,
    requireRole('Admin'),
    handle((req, res, projectId) => {
      const body = parse(UpdateReleaseSweepSettingsRequestSchema, req.body ?? {}, res);
      if (!body) return;
      const settings = updateReleaseSweepSettings(projectId, body);
      broadcast({ type: 'qa_update', projectId, action: 'sweep_settings_updated' });
      res.json({ settings });
    }),
  );

  router.get(
    `${BASE}/:sweepId`,
    handle((req, res, projectId) => {
      const sweep = getReleaseSweep(projectId, req.params.sweepId as string);
      if (!sweep) {
        res.status(404).json({ error: 'Release sweep not found' });
        return;
      }
      res.json({ sweep });
    }),
  );

  return router;
}
