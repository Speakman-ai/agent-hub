/**
 * Read-only REST surface for a project's committed rules (see
 * `server/project-rules.ts`). Schemas live in `project-rules.openapi.ts`.
 *
 *   GET /api/projects/:projectId/rules         every rule without bodies, plus load errors
 *   GET /api/projects/:projectId/rules/:name   one rule with its body
 *
 * Both read the project checkout, or with `?sessionId=` that session's
 * worktree, so a rule added on a branch can be checked before it merges. The
 * project itself goes through the app-level project visibility gate; the
 * session must be readable by the caller and belong to this project. Rule
 * names may contain `/`; send them raw or percent-encoded.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { userCanReadSession } from '../session-ownership.js';
import { desktopRunnerWorktreeFor } from '../desktop-runner/turn-context.js';
import { loadProjectRules, summarizeRule } from '../project-rules.js';
import type { RouteDeps, SessionRow } from '../types.js';

export default function createProjectRulesRoutes(deps: RouteDeps): Router {
  const { findProject, findAgent, stmts } = deps;
  const router = Router();

  const resolveRoot = (
    req: Request,
    res: Response,
  ): { projectId: string; sessionId: string | null; root: string } | null => {
    const project = findProject(req.params.projectId as string);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return null;
    }
    const rawSession = req.query.sessionId;
    if (rawSession !== undefined) {
      if (typeof rawSession !== 'string' || !rawSession) {
        res.status(400).json({ error: 'sessionId must be a single non-empty string' });
        return null;
      }
      const session = userCanReadSession(req as AuthenticatedRequest, rawSession)
        ? (stmts.getSession.get(rawSession) as SessionRow | undefined)
        : undefined;
      const sessionProjectId = session ? (findAgent(session.agent_id)?.project?.id ?? null) : null;
      if (!session || sessionProjectId !== project.id) {
        res.status(404).json({ error: 'Session not found' });
        return null;
      }
      const root = session.worktree_path || desktopRunnerWorktreeFor(session.id) || project.cwd;
      if (!root) {
        res.status(409).json({ error: 'no_checkout', message: 'Session has no worktree.' });
        return null;
      }
      return { projectId: project.id, sessionId: session.id, root };
    }
    if (!project.cwd) {
      res.status(409).json({ error: 'no_checkout', message: 'Project has no checkout directory.' });
      return null;
    }
    return { projectId: project.id, sessionId: null, root: project.cwd };
  };

  router.get('/api/projects/:projectId/rules', async (req: Request, res: Response) => {
    const target = resolveRoot(req, res);
    if (!target) return;
    const loaded = await loadProjectRules(target.root);
    res.json({
      project_id: target.projectId,
      session_id: target.sessionId,
      rules: loaded.rules.map(summarizeRule),
      errors: loaded.errors,
    });
  });

  router.get('/api/projects/:projectId/rules/:name(*)', async (req: Request, res: Response) => {
    const target = resolveRoot(req, res);
    if (!target) return;
    const name = req.params.name as string;
    const loaded = await loadProjectRules(target.root);
    const rule = loaded.rules.find((r) => r.name === name);
    if (!rule) return res.status(404).json({ error: 'Rule not found' });
    return res.json({ project_id: target.projectId, session_id: target.sessionId, rule });
  });

  return router;
}
