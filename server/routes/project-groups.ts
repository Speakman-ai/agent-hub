/**
 * /api/me/project-groups: the caller's own group labels for the project
 * switcher. Labels are per user; no route reads or writes another user's.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import type { RouteDeps } from '../types.js';
import { canViewProject } from '../project-visibility.js';
import { resolveVisibilityCaller } from '../project-visibility-middleware.js';
import {
  listProjectGroups,
  reorderProjectGroupLabels,
  setProjectGroupLabel,
} from '../project-groups-store.js';
import { UpdateProjectGroupsRequestSchema } from './project-groups.openapi.js';

/**
 * Callers without a per-user identity (the desktop app's local user, auth
 * disabled, the break-glass API key) share one set of labels.
 */
export const SHARED_GROUPS_OWNER = 'local';

function groupsOwner(req: Request): string {
  return (req as AuthenticatedRequest).authUserId || SHARED_GROUPS_OWNER;
}

export default function createProjectGroupRoutes(
  deps: Pick<RouteDeps, 'getProjects' | 'findProject'>,
): Router {
  const router = Router();

  function visibleIds(req: Request): Set<string> {
    const caller = resolveVisibilityCaller(req);
    return new Set(
      deps
        .getProjects()
        .filter((p) => canViewProject(p, caller))
        .map((p) => p.id),
    );
  }

  router.get('/api/me/project-groups', (req: Request, res: Response) => {
    res.json(listProjectGroups(groupsOwner(req), visibleIds(req)));
  });

  router.put('/api/me/project-groups', (req: Request, res: Response) => {
    const parsed = UpdateProjectGroupsRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
      return res.status(400).json({ error: `${where}${issue?.message ?? 'Invalid body'}` });
    }
    const body = parsed.data;
    const owner = groupsOwner(req);
    if (body.projectId !== undefined) {
      const project = deps.findProject(body.projectId);
      if (!project || !canViewProject(project, resolveVisibilityCaller(req))) {
        return res.status(404).json({ error: 'Project not found' });
      }
      setProjectGroupLabel(owner, project.id, body.label ?? null);
    }
    if (body.labels) reorderProjectGroupLabels(owner, body.labels);
    res.json(listProjectGroups(owner, visibleIds(req)));
  });

  return router;
}
