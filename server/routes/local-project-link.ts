/**
 * /api/local/projects/:projectId/remote-link: link a local work-in-place
 * project to a project on a signed-in remote Hub. Local mode only. The logic
 * lives in `server/remote-project-link.ts` so other flows can link too.
 */
import { Router, type Request, type Response } from 'express';
import { isLocalBundledServer } from '../local-mode.js';
import { isAgentCaller } from './approvals.js';
import { RemoteHubBridgeError } from '../remote-hubs.js';
import {
  checkLocalProjectLink,
  linkLocalProject,
  ProjectLinkError,
  remoteProjectRepoSource,
  unlinkLocalProject,
} from '../remote-project-link.js';
import type { Project } from '../types.js';
import { CheckQuery, LinkBody } from './local-project-link.openapi.js';

const BRIDGE_STATUS: Record<string, number> = {
  unknown_hub: 404,
  signed_out: 422,
  unreachable: 502,
  unavailable: 503,
  timeout: 504,
};

export interface LocalProjectLinkDeps {
  findProject: (projectId: string) => Project | null;
  saveProjects: () => void;
  broadcast?: (data: Record<string, unknown>) => void;
}

function sendError(res: Response, e: unknown) {
  if (e instanceof ProjectLinkError) {
    res.status(e.status).json({ error: e.message, code: e.code, ...(e.details ?? {}) });
    return;
  }
  if (e instanceof RemoteHubBridgeError) {
    res.status(BRIDGE_STATUS[e.code] ?? 500).json({ error: e.message, code: e.code });
    return;
  }
  res.status(500).json({ error: (e as Error)?.message || 'Link failed', code: 'internal' });
}

export default function createLocalProjectLinkRoutes(deps: LocalProjectLinkDeps): Router {
  const router = Router();

  function localOnly(res: Response): boolean {
    if (isLocalBundledServer()) return true;
    res.status(400).json({
      error: 'Linking to a remote Hub is only available on the local desktop app.',
      code: 'project_link_requires_local_mode',
    });
    return false;
  }

  function person(req: Request, res: Response): boolean {
    if (!isAgentCaller(req)) return true;
    res.status(403).json({
      error: 'Linking a project to a remote Hub is done by a person, not an agent.',
      code: 'agent_caller',
    });
    return false;
  }

  const project = (req: Request) => deps.findProject(String(req.params.projectId));

  router.get(
    '/api/local/projects/:projectId/remote-link/check',
    async (req: Request, res: Response) => {
      if (!localOnly(res)) return;
      const parsed = CheckQuery.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message ?? 'Invalid query',
          code: 'invalid_request',
        });
        return;
      }
      try {
        res.json(await checkLocalProjectLink({ project: project(req), ...parsed.data }));
      } catch (e) {
        sendError(res, e);
      }
    },
  );

  router.get(
    '/api/local/remote-hubs/:hubId/projects/:remoteProjectId/repo-source',
    async (req: Request, res: Response) => {
      if (!localOnly(res) || !person(req, res)) return;
      try {
        res.json(
          await remoteProjectRepoSource(
            String(req.params.hubId),
            String(req.params.remoteProjectId),
          ),
        );
      } catch (e) {
        sendError(res, e);
      }
    },
  );

  router.put('/api/local/projects/:projectId/remote-link', async (req: Request, res: Response) => {
    if (!localOnly(res) || !person(req, res)) return;
    const parsed = LinkBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid body',
        code: 'invalid_request',
      });
      return;
    }
    try {
      res.json(await linkLocalProject(deps, { project: project(req), ...parsed.data }));
    } catch (e) {
      sendError(res, e);
    }
  });

  router.delete('/api/local/projects/:projectId/remote-link', (req: Request, res: Response) => {
    if (!localOnly(res) || !person(req, res)) return;
    try {
      unlinkLocalProject(deps, project(req));
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e);
    }
  });

  return router;
}
