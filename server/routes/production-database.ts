/**
 * The production database of a self-running project: read it, restore it, switch the
 * app to a restored one. A project created without the option answers 404 to all of it.
 *
 * Every change is a person's own action, as Admin. An agent holds its owner's role
 * through its key and is refused: a switch leaves newer rows behind. The person's press
 * is the answer the always-ask list would ask for, and nothing automatic comes here.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { isPersonStart } from '../person-caller.js';
import {
  readProductionDatabase,
  removeSpareDatabase,
  requestPasswordChange,
  requestRestore,
  switchToDatabase,
  type DatabaseResult,
} from '../preview/production-database.js';
import { hasAtLeastRole } from '../roles.js';
import type { Project, RouteDeps } from '../types.js';
import type { ProductionDatabaseWire } from '../../shared/utils/productionDatabase.js';
import { RestoreRequestSchema } from './production-database.openapi.js';

const isAdmin = (req: Request): boolean =>
  hasAtLeastRole((req as AuthenticatedRequest).authRole, 'Admin');

export default function createProductionDatabaseRoutes(
  deps: Pick<RouteDeps, 'findProject'>,
): Router {
  const router = Router();
  const BASE = '/api/projects/:projectId/production/database';

  /** The project, or null after a 404 was sent. */
  function selfRunning(req: Request, res: Response): Project | null {
    const project = deps.findProject(String(req.params.projectId)) as Project | null;
    if (project?.autonomy) return project;
    res.status(404).json({ error: 'Project not found' });
    return null;
  }

  const send = (req: Request, res: Response, project: Project, status = 200): void => {
    res.status(status).json({
      ...readProductionDatabase(project.id),
      canManage: isAdmin(req),
    } satisfies ProductionDatabaseWire);
  };

  /** One change by a person. 404 comes first, so that other projects show nothing. */
  const change =
    (
      status: number,
      run: (req: Request, project: Project, userId: string | null) => DatabaseResult | string,
    ) =>
    (req: Request, res: Response): void => {
      const project = selfRunning(req, res);
      if (!project) return;
      if (!isAdmin(req)) {
        res.status(403).json({ error: 'This action requires the Admin role or higher.' });
        return;
      }
      if (!isPersonStart(req)) {
        res.status(403).json({
          error: 'A production database is changed by a person signed in to Agent Hub.',
          code: 'production_database_requires_person',
        });
        return;
      }
      const result = run(req, project, (req as AuthenticatedRequest).authUserId ?? null);
      if (typeof result === 'string') res.status(400).json({ error: result });
      else if (result.ok) send(req, res, project, status);
      else res.status(409).json({ error: result.message, code: result.reason });
    };

  router.get(BASE, (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (project) send(req, res, project);
  });

  router.post(
    `${BASE}/restores`,
    change(202, (req, project, userId) => {
      const parsed = RestoreRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) return '"time" must be an ISO 8601 time.';
      const restoreTime = Date.parse(parsed.data.time);
      return requestRestore({ projectId: project.id, restoreTime, userId });
    }),
  );

  router.post(
    `${BASE}/databases/:databaseId/use`,
    change(200, (req, project, userId) =>
      switchToDatabase({ projectId: project.id, id: String(req.params.databaseId), userId }),
    ),
  );

  router.delete(
    `${BASE}/databases/:databaseId`,
    change(200, (req, project) =>
      removeSpareDatabase({ projectId: project.id, id: String(req.params.databaseId) }),
    ),
  );

  router.post(
    `${BASE}/password`,
    change(202, (_req, project) => requestPasswordChange({ projectId: project.id })),
  );

  return router;
}
