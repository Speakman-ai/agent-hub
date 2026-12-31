/**
 * The launch of a self-running project (`launch-run.ts`): read it, and retry a step that
 * failed. No route starts one: a launch is recorded while its project is created.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { launchRunWire, LAUNCH_RUN_EVENT, retryLaunchRun } from '../launch-run.js';
import { wakeLaunchRuns } from '../launch-run-wake.js';
import { isAgentCaller, isPersonStart } from '../person-caller.js';
import { hasAtLeastRole } from '../roles.js';
import type { Project, RouteDeps } from '../types.js';
import { LAUNCH_ERROR } from '../../shared/utils/launchRun.js';
import { AUTONOMY_ERROR } from '../../shared/utils/projectAutonomy.js';
import { autonomyWriteRefusal } from './project-autonomy.js';
import './launch-run.openapi.js';

export default function createLaunchRunRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'broadcast'>,
): Router {
  const router = Router();

  const send = (req: Request, res: Response, project: Project): void => {
    const { authLocalOrgBypass, authRole } = req as AuthenticatedRequest;
    const wire = launchRunWire(project.id, {
      mayRetry: !isAgentCaller(req) && (!!authLocalOrgBypass || hasAtLeastRole(authRole, 'Admin')),
    });
    if (wire) res.json(wire);
    else res.status(404).json({ error: 'This project has no launch.', code: LAUNCH_ERROR.noRun });
  };

  router.get('/api/projects/:projectId/launch-run', (req: Request, res: Response) => {
    const project = deps.findProject(String(req.params.projectId));
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (!project.autonomy) {
      return res.status(409).json({
        error: 'Only a project created with the self-running option has a launch.',
        code: AUTONOMY_ERROR.onlyAtCreation,
      });
    }
    send(req, res, project);
  });

  router.post('/api/projects/:projectId/launch-run/retry', (req: Request, res: Response) => {
    const project = deps.findProject(String(req.params.projectId));
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const refusal = autonomyWriteRefusal(req, project);
    if (refusal) return res.status(refusal.status).json(refusal.body);
    if (!isPersonStart(req)) {
      return res.status(403).json({
        error: 'A launch must be retried by a person signed in to Agent Hub.',
        code: AUTONOMY_ERROR.requiresPerson,
      });
    }
    const result = retryLaunchRun(project.id);
    if (!result.ok && result.reason === 'not_failed') {
      return res.status(409).json({
        error: `Only a launch that failed can be retried. This one is ${result.state}.`,
        code: LAUNCH_ERROR.notFailed,
      });
    }
    if (result.ok) {
      deps.broadcast({ type: LAUNCH_RUN_EVENT, projectId: project.id });
      wakeLaunchRuns();
    }
    send(req, res, project);
  });

  return router;
}
