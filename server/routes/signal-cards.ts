/**
 * Read what the Hub did with a project's production signals.
 *
 *   GET /api/projects/:projectId/signals
 *   GET /api/projects/:projectId/signals/owners
 *
 * The settings are part of the project (`signals` in its PATCH).
 */
import { Router, type Request, type Response } from 'express';
import type { RouteDeps } from '../types.js';
import { getUserById } from '../users-store.js';
import { signalSettings, type SignalOwnerList } from '../../shared/utils/signals.js';
import { canOwnSignalSessions, signalOwnerCandidates } from '../signals/signal-owner.js';
import { mayChooseSignalOwner } from '../signals/signal-settings.js';
import { listSignals } from '../signals/signal-store.js';
import { SignalListQuerySchema } from './signal-cards.openapi.js';

export default function createSignalCardRoutes(deps: Pick<RouteDeps, 'findProject'>): Router {
  const router = Router();

  router.get('/api/projects/:projectId/signals', (req: Request, res: Response) => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const query = SignalListQuerySchema.safeParse(req.query);
    if (!query.success) {
      const issue = query.error.issues[0];
      return res.status(400).json({ error: `${issue?.path.join('.')}: ${issue?.message}` });
    }
    const { held, ...rest } = query.data;
    const page = listSignals({
      projectId: project.id,
      ...rest,
      held: held === undefined ? undefined : held === 'true',
    });
    if (!page) return res.status(400).json({ error: 'cursor: not a cursor of this list' });
    res.json(page);
  });

  router.get('/api/projects/:projectId/signals/owners', (req: Request, res: Response) => {
    const project = deps.findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const userId = signalSettings(project).sessionOwnerUserId;
    const owners = signalOwnerCandidates(project);
    res.json({
      owners,
      current: userId
        ? {
            userId,
            name:
              owners.find((o) => o.userId === userId)?.name ??
              getUserById(userId)?.username ??
              null,
            available: canOwnSignalSessions(project, userId),
          }
        : null,
      canChange: mayChooseSignalOwner(req),
    } satisfies SignalOwnerList);
  });

  return router;
}
