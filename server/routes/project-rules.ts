/**
 * Read-only REST surface for a project's committed rules (see
 * `server/project-rules.ts`). Schemas live in `project-rules.openapi.ts`.
 *
 *   GET /api/projects/:projectId/rules         every rule without bodies, plus load errors
 *   GET /api/projects/:projectId/rules/:name   one rule with its body
 *   GET /api/projects/:projectId/rule-match    rules that attach to `?path=`, with the caller's personal ones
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
import { normalizeRepoPath, ruleGlobMatches } from '../rules-resolver.js';
import { listPersonalRulesForSession } from '../user-rules.js';
import type { RuleMatch } from '../../shared/utils/projectRules.js';
import type { RouteDeps, SessionRow } from '../types.js';

const MAX_MATCH_PATH = 1024;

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

  // A sibling of /rules rather than /rules/match, which a rule named `match` would own.
  router.get('/api/projects/:projectId/rule-match', async (req: Request, res: Response) => {
    const raw = req.query.path;
    const file = typeof raw === 'string' ? normalizeRepoPath(raw) : '';
    if (!file || file.length > MAX_MATCH_PATH) {
      return res.status(400).json({ error: 'path must be a non-empty repo-relative file path' });
    }
    const target = resolveRoot(req, res);
    if (!target) return;
    const loaded = await loadProjectRules(target.root);
    const userId = (req as AuthenticatedRequest).authUserId;
    const personal = userId ? listPersonalRulesForSession(userId, target.projectId) : [];
    const rules: RuleMatch[] = [];
    for (const rule of [...loaded.rules, ...personal]) {
      const base = {
        name: rule.name,
        source: rule.source,
        path: rule.path,
        mode: rule.mode,
        bytes: rule.bytes,
      };
      if (rule.mode === 'always') {
        rules.push({ ...base, reason: 'always', glob: null });
      } else if (rule.mode === 'auto') {
        const glob = rule.globs.find((g) => ruleGlobMatches(g, file));
        if (glob) rules.push({ ...base, reason: 'glob', glob });
      }
    }
    return res.json({
      project_id: target.projectId,
      session_id: target.sessionId,
      path: file,
      rules,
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
