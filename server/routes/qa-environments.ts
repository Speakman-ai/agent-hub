/**
 * QA environments and project QA settings REST surface
 * (`/api/projects/:projectId/qa/environments`, `/api/projects/:projectId/qa/settings`).
 *
 * Project members can read (passwords come back masked); writes need Admin.
 * The project visibility gate mounted on `/api/projects/:projectId` in
 * `server/index.ts` runs first and scopes the project to the caller's org.
 */
import { Router, type Request, type Response } from 'express';
import type { z } from 'zod';
import { requireRole } from '../roles.js';
import {
  createQaEnvironment,
  deleteQaEnvironment,
  getQaProjectSettings,
  listAllQaEnvironments,
  listQaEnvironments,
  QaEnvironmentError,
  updateQaEnvironment,
  updateQaProjectSettings,
} from '../qa-environments.js';
import { getStmts } from '../db.js';
import { readSessionIdHeader } from '../kanban-caller-session.js';
import { qaRunEnvironmentId } from '../qa-run-preview-target.js';
import type { RouteDeps, SessionRow } from '../types.js';
import {
  CreateQaEnvironmentRequestSchema,
  UpdateQaEnvironmentRequestSchema,
  UpdateQaProjectSettingsRequestSchema,
} from './qa-environments.openapi.js';

function parse<T extends z.ZodTypeAny>(
  schema: T,
  value: unknown,
  res: Response,
): z.infer<T> | undefined {
  const result = schema.safeParse(value);
  if (!result.success) {
    const first = result.error.issues[0];
    res.status(400).json({
      error: first?.message ?? 'Validation failed',
      details: result.error.issues.map((i) => ({ path: i.path, message: i.message })),
    });
    return undefined;
  }
  return result.data;
}

export default function createQaEnvironmentRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'broadcast'>,
): Router {
  const { findProject, broadcast } = deps;
  const router = Router();
  const BASE = '/api/projects/:projectId/qa/environments';

  const handle =
    (fn: (req: Request, res: Response, projectId: string) => void) =>
    (req: Request, res: Response): void => {
      const projectId = req.params.projectId as string;
      if (!findProject(projectId)) {
        res.status(404).json({ error: 'Project not found' });
        return;
      }
      try {
        fn(req, res, projectId);
      } catch (e) {
        if (e instanceof QaEnvironmentError) {
          res.status(e.status).json({ error: e.message });
          return;
        }
        console.error('[qa] environment route error:', e);
        res.status(500).json({ error: 'Internal error' });
      }
    };

  const changed = (projectId: string, environmentId: string) =>
    broadcast({ type: 'qa_update', projectId, action: 'environments_updated', environmentId });

  router.get(
    BASE,
    handle((req, res, projectId) => {
      // A QA session sees only the accounts it can use; the settings screen
      // (and any other caller) sees every entry.
      const sessionId = readSessionIdHeader(req);
      const session = sessionId
        ? (getStmts().getSession.get(sessionId) as SessionRow | undefined)
        : undefined;
      const environments =
        sessionId && session?.session_mode === 'qa'
          ? listQaEnvironments(
              projectId,
              qaRunEnvironmentId(getStmts(), sessionId) ? 'finalize' : 'deployed',
            )
          : listAllQaEnvironments(projectId);
      res.json({ environments });
    }),
  );

  router.post(
    BASE,
    requireRole('Admin'),
    handle((req, res, projectId) => {
      const body = parse(CreateQaEnvironmentRequestSchema, req.body, res);
      if (!body) return;
      const environment = createQaEnvironment(projectId, body);
      changed(projectId, environment.id);
      res.status(201).json({ environment });
    }),
  );

  router.patch(
    `${BASE}/:environmentId`,
    requireRole('Admin'),
    handle((req, res, projectId) => {
      const body = parse(UpdateQaEnvironmentRequestSchema, req.body, res);
      if (!body) return;
      const environment = updateQaEnvironment(projectId, req.params.environmentId as string, body);
      changed(projectId, environment.id);
      res.json({ environment });
    }),
  );

  router.delete(
    `${BASE}/:environmentId`,
    requireRole('Admin'),
    handle((req, res, projectId) => {
      const id = req.params.environmentId as string;
      if (!deleteQaEnvironment(projectId, id)) {
        res.status(404).json({ error: 'Environment not found' });
        return;
      }
      changed(projectId, id);
      res.json({ ok: true });
    }),
  );

  const SETTINGS = '/api/projects/:projectId/qa/settings';

  router.get(
    SETTINGS,
    handle((_req, res, projectId) => {
      res.json({ settings: getQaProjectSettings(projectId) });
    }),
  );

  router.put(
    SETTINGS,
    requireRole('Admin'),
    handle((req, res, projectId) => {
      const body = parse(UpdateQaProjectSettingsRequestSchema, req.body ?? {}, res);
      if (!body) return;
      const settings = updateQaProjectSettings(projectId, body);
      broadcast({ type: 'qa_update', projectId, action: 'settings_updated' });
      res.json({ settings });
    }),
  );

  return router;
}
