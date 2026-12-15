/**
 * /api/local/projects/:projectId/remote-link: link a local work-in-place
 * project to a project on a signed-in remote Hub. Local mode only. The logic
 * lives in `server/remote-project-link.ts` so other flows can link too.
 */
import { Router, type Request, type Response } from 'express';
import { isLocalBundledServer } from '../local-mode.js';
import { isAgentCaller } from './approvals.js';
import { RemoteHubBridgeError } from '../remote-hubs.js';
import { getLinkTransfer } from '../project-link-transfer.js';
import { buildLinkedProjectRow } from '../linked-project-row.js';
import { detachHubProjectFolder } from '../hub-project-sync.js';
import {
  checkLocalProjectLink,
  createLinkedProject,
  type NewLinkedProjectRow,
  type LinkDeps,
  linkLocalProject,
  localLinkBusySessions,
  ProjectLinkError,
  remoteProjectRepoSource,
  unlinkLocalProject,
  unlinkWithDownload,
} from '../remote-project-link.js';
import { resolveActingUserId } from '../acting-user.js';
import { defaultUserExists } from './project-transfer.js';
import type { AgentLookup, Project } from '../types.js';
import { CheckQuery, CreateLinkedBody, LinkBody } from './local-project-link.openapi.js';

const BRIDGE_STATUS: Record<string, number> = {
  unknown_hub: 404,
  signed_out: 422,
  unreachable: 502,
  unavailable: 503,
  timeout: 504,
};

export interface LocalProjectLinkDeps extends LinkDeps {
  findProject: (projectId: string) => Project | null;
  saveProjects: () => void;
  broadcast?: (data: Record<string, unknown>) => void;
  /** Needed by POST /api/local/linked-projects. */
  getProjects?: () => Project[];
  findAgent?: (agentId: string) => AgentLookup | null;
  /** Test seam: whether a user id from a downloaded bundle exists here. */
  userExists?: (userId: string) => boolean;
  /** Test seam: build the row for a new linked project. */
  buildProject?: (row: NewLinkedProjectRow) => Project;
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

  router.get('/api/local/projects/:projectId/remote-link/status', (req: Request, res: Response) => {
    if (!localOnly(res) || !person(req, res)) return;
    const p = project(req);
    if (!p) return res.status(404).json({ error: 'Project not found', code: 'unknown_project' });
    res.json({ transfer: getLinkTransfer(p.id) });
  });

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

  router.post('/api/local/linked-projects', async (req: Request, res: Response) => {
    if (!localOnly(res) || !person(req, res)) return;
    const parsed = CreateLinkedBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'Invalid body',
        code: 'invalid_request',
      });
      return;
    }
    const getProjects = deps.getProjects;
    if (!getProjects) {
      res.status(500).json({ error: 'Projects are not available', code: 'internal' });
      return;
    }
    try {
      const { project, created } = await createLinkedProject(
        {
          saveProjects: deps.saveProjects,
          broadcast: deps.broadcast,
          getProjects,
          idTaken: (id) =>
            !!deps.findProject(id) || !!deps.findAgent?.(`${id}-dev`) || !!deps.findAgent?.(id),
          buildProject: deps.buildProject ?? buildLinkedProjectRow,
        },
        parsed.data,
      );
      res.status(created ? 201 : 200).json({ project, created });
    } catch (e) {
      sendError(res, e);
    }
  });

  router.post(
    '/api/local/projects/:projectId/remote-link/unlink',
    async (req: Request, res: Response) => {
      if (!localOnly(res) || !person(req, res)) return;
      try {
        res.json(
          await unlinkWithDownload(deps, {
            project: project(req),
            importingUserId: resolveActingUserId(req, null),
            userExists: deps.userExists ?? defaultUserExists,
          }),
        );
      } catch (e) {
        sendError(res, e);
      }
    },
  );

  // A Hub project keeps its Hub data and stays in the app; only the folder on
  // this computer is let go (nothing in it is deleted).
  router.delete('/api/local/projects/:projectId/folder', async (req: Request, res: Response) => {
    if (!localOnly(res) || !person(req, res)) return;
    try {
      const updated = await detachHubProjectFolder(
        {
          saveProjects: deps.saveProjects,
          broadcast: deps.broadcast,
          busySessionIds: deps.busySessionIds ?? ((p) => localLinkBusySessions(p)),
        },
        project(req),
      );
      res.json({ project: updated });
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
