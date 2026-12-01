/**
 * /api/local/remote-proxy/api/projects/:projectId/*: board and wiki calls from
 * sessions of a local project linked to a remote Hub, forwarded to the remote
 * project with the user's key. Local mode only. The logic lives in
 * `server/remote-board-link.ts`.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { isSingleSessionId, readSessionIdHeader } from '../kanban-caller-session.js';
import { proxyRemoteBoardRequest, REMOTE_PROXY_PREFIX } from '../remote-board-link.js';
import type { Project } from '../types.js';

export interface LocalRemoteProxyDeps {
  findProject: (projectId: string) => Project | null;
}

export const REMOTE_PROXY_ROUTE = `${REMOTE_PROXY_PREFIX}/api/projects/:projectId/*`;

function callerSessionId(req: Request): string | null {
  const header = readSessionIdHeader(req);
  if (isSingleSessionId(header)) return header;
  return (req as AuthenticatedRequest).authSpawnSessionId?.trim() || null;
}

export default function createLocalRemoteProxyRoutes(deps: LocalRemoteProxyDeps): Router {
  const router = Router();

  async function forward(req: Request, res: Response) {
    const q = req.originalUrl.indexOf('?');
    const result = await proxyRemoteBoardRequest({
      project: deps.findProject(String(req.params.projectId)),
      method: req.method,
      rest: String((req.params as Record<string, string>)[0] ?? ''),
      search: q >= 0 ? req.originalUrl.slice(q) : '',
      body: req.body && Object.keys(req.body as object).length ? req.body : undefined,
      localSessionId: callerSessionId(req),
    });
    for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
    res.status(result.status).send(result.body);
  }

  router.get(REMOTE_PROXY_ROUTE, forward);
  router.post(REMOTE_PROXY_ROUTE, forward);
  router.put(REMOTE_PROXY_ROUTE, forward);
  router.patch(REMOTE_PROXY_ROUTE, forward);
  router.delete(REMOTE_PROXY_ROUTE, forward);

  return router;
}
