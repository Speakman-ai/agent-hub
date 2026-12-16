/**
 * /api/me/rules: the caller's personal rules (store in `server/user-rules.ts`,
 * schemas in `user-rules.openapi.ts`). Every lookup is keyed on
 * the caller: the signed-in user, or for an agent using the global key with
 * `X-Agent-Hub-Session-Id`, that session's owner. Another user's rule answers
 * 404, and there is no admin route. In the desktop app, calls naming a project linked to a Hub are
 * forwarded by the Hub gateway before they reach this router.
 */
import { Router, type Request, type Response } from 'express';
import { resolveActingUserId } from '../acting-user.js';
import type { RouteDeps } from '../types.js';
import {
  UserRuleConflictError,
  UserRuleValidationError,
  createUserRule,
  deleteUserRule,
  getUserRule,
  listUserRules,
  updateUserRule,
} from '../user-rules.js';
import { PersonalRuleCreateSchema, PersonalRuleUpdateSchema } from './user-rules.openapi.js';

export default function createUserRulesRoutes(deps: Pick<RouteDeps, 'findProject'>): Router {
  const router = Router();

  function caller(req: Request, res: Response): string | null {
    // An agent calling with the global key acts as its session's owner.
    const userId = resolveActingUserId(req, undefined);
    if (!userId) {
      res.status(401).json({ error: 'Authentication required' });
      return null;
    }
    return userId;
  }

  function fail(res: Response, err: unknown): void {
    if (err instanceof UserRuleValidationError) {
      res.status(400).json({ error: err.message });
    } else if (err instanceof UserRuleConflictError) {
      res.status(409).json({ error: err.message });
    } else {
      throw err;
    }
  }

  function queryProjectId(req: Request): string | null {
    const v = req.query.projectId;
    return typeof v === 'string' && v ? v : null;
  }

  /**
   * The rule if the caller owns it, else 404. With `?projectId`, the rule must
   * be one that GET lists for that project: the project's own or an
   * all-project rule.
   */
  function owned(req: Request, res: Response, userId: string) {
    const rule = getUserRule(userId, String(req.params.id ?? ''));
    const projectId = queryProjectId(req);
    if (!rule || (projectId && rule.projectId !== null && rule.projectId !== projectId)) {
      res.status(404).json({ error: 'Rule not found' });
      return null;
    }
    return rule;
  }

  router.get('/api/me/rules', (req: Request, res: Response) => {
    const userId = caller(req, res);
    if (!userId) return;
    res.json({ rules: listUserRules(userId, { projectId: queryProjectId(req) }) });
  });

  router.post('/api/me/rules', (req: Request, res: Response) => {
    const userId = caller(req, res);
    if (!userId) return;
    const parsed = PersonalRuleCreateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid body' });
    }
    const { projectId } = parsed.data;
    if (projectId && !deps.findProject(projectId)) {
      return res.status(400).json({ error: `Unknown project: ${projectId}` });
    }
    try {
      res.status(201).json(createUserRule(userId, parsed.data));
    } catch (err) {
      fail(res, err);
    }
  });

  router.put('/api/me/rules/:id', (req: Request, res: Response) => {
    const userId = caller(req, res);
    if (!userId) return;
    const rule = owned(req, res, userId);
    if (!rule) return;
    const parsed = PersonalRuleUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid body' });
    }
    try {
      const updated = updateUserRule(userId, rule.id, parsed.data);
      if (!updated) return res.status(404).json({ error: 'Rule not found' });
      res.json(updated);
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete('/api/me/rules/:id', (req: Request, res: Response) => {
    const userId = caller(req, res);
    if (!userId) return;
    const rule = owned(req, res, userId);
    if (!rule) return;
    deleteUserRule(userId, rule.id);
    res.status(204).end();
  });

  return router;
}
