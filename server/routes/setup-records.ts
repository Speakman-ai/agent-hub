/**
 * Unattended setup over HTTP: the start the three wizard routes share, and
 *
 *   GET /api/projects/:projectId/setup-records
 *
 * Both exist only for projects created with the self-running option.
 */
import { Router, type Request, type Response } from 'express';
import { resolveOwnerUserId } from '../session-ownership.js';
import type { AuthenticatedRequest } from '../auth.js';
import {
  openUnattendedSetupSession,
  readSetupRecords,
  startUnattendedSetup,
  type StartUnattendedSetupResult,
  type UnattendedSetupDeps,
} from '../unattended-setup.js';
import { isAgentCaller, isPersonStart } from '../person-caller.js';
import type { Project, RouteDeps } from '../types.js';
import { AUTONOMY_ERROR } from '../../shared/utils/projectAutonomy.js';
import type { SetupKind } from '../../shared/utils/setupRecord.js';
import { autonomyWriteRefusal } from './project-autonomy.js';
import { callingSessionId } from './qa-route-helpers.js';
import './setup-records.openapi.js';

/** Only `true` counts, so a caller that knows nothing of it gets the guided session. */
export const wantsUnattended = (req: Request): boolean =>
  (req.body as { unattended?: unknown } | undefined)?.unattended === true;

/**
 * The session a write of setup settings comes from. An agent that names none, as
 * plain curl with the Hub's own key does, is taken for the one of the open run.
 */
export function setupCallerSession(req: Request, project: Project): string | null {
  return (
    callingSessionId(req) ?? (isAgentCaller(req) ? openUnattendedSetupSession(project.id) : null)
  );
}

type Started = Omit<Extract<StartUnattendedSetupResult, { ok: true }>, 'ok'>;

/**
 * Start an unattended setup for an Admin or Owner in person. Null after a refusal
 * was sent. The Hub's own callers use `startUnattendedSetup` instead.
 */
export async function startUnattendedFromRoute(
  deps: UnattendedSetupDeps,
  req: Request,
  res: Response,
  project: Project,
  kind: SetupKind,
): Promise<Started | null> {
  const refusal = autonomyWriteRefusal(req, project);
  if (refusal) {
    res.status(refusal.status).json(refusal.body);
    return null;
  }
  if (!isPersonStart(req)) {
    res.status(403).json({
      error: 'An unattended setup must be started by a person signed in to Agent Hub.',
      code: AUTONOMY_ERROR.requiresPerson,
    });
    return null;
  }
  let result: StartUnattendedSetupResult;
  try {
    result = await startUnattendedSetup(deps, {
      project,
      kind,
      fallbackOwnerUserId: resolveOwnerUserId(req as AuthenticatedRequest),
    });
  } catch (err) {
    console.error(`[setup] starting ${kind} for project=${project.id} failed:`, err);
    res.status(500).json({ error: 'Internal error' });
    return null;
  }
  if (!result.ok) {
    res.status(result.status).json({ error: result.error, code: result.code });
    return null;
  }
  const { sessionId, agentId, draft, session } = result;
  return { sessionId, agentId, draft, session };
}

export default function createSetupRecordRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'saveProjects' | 'broadcast'>,
): Router {
  const router = Router();
  router.get('/api/projects/:projectId/setup-records', (req: Request, res: Response) => {
    const project = deps.findProject(String(req.params.projectId));
    if (!project?.autonomy) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    res.json({ projectId: project.id, records: readSetupRecords(deps, project) });
  });
  return router;
}
