/**
 * The goals of a self-running project (`project-goals.ts`), and what a person changes
 * about them in the project settings. 404 on any other project.
 *
 *   GET /api/projects/:projectId/goals
 *   PUT /api/projects/:projectId/goals                             commit an edit in a session
 *   PUT /api/projects/:projectId/goals/measures/:measureId/value   enter a number
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { ENTERED_NUMBER_SOURCE, type ProjectGoalsWire } from '../../shared/utils/projectGoals.js';
import { currentDbHandle, type DbHandle } from '../db.js';
import { goalMeasureSources } from '../goal-measure-registry.js';
import { stayInOrg } from '../org-work.js';
import {
  GoalsEditError,
  goalsWriteRefusal,
  pendingGoalsEdit,
  saveGoalsEdit,
  type GoalsEditDeps,
} from '../project-goals-edit.js';
import { enterGoalValue, readProjectGoals } from '../project-goals.js';
import { enrichSessionForClient } from '../session-checkpoint-rewind.js';
import { resolveOwnerUserId } from '../session-ownership.js';
import type { Project, RouteDeps } from '../types.js';
import { getUserById } from '../users-store.js';
import { GoalValueSchema, GoalsEditSchema } from './project-goals.openapi.js';

export default function createProjectGoalsRoutes(
  deps: GoalsEditDeps & Pick<RouteDeps, 'findProject'>,
): Router {
  const router = Router();

  type Handler = (req: Request, res: Response, project: Project, org: DbHandle) => Promise<unknown>;
  /**
   * `write` is for an Admin or Owner, as a person. The whole request is about the
   * organization that is active when it arrives.
   */
  const handle =
    (run: Handler, write = false) =>
    async (req: Request, res: Response): Promise<void> => {
      const project = deps.findProject(String(req.params.projectId));
      if (!project?.autonomy) {
        res.status(404).json({ error: 'Project not found' });
        return;
      }
      try {
        const refused = write ? goalsWriteRefusal(req) : null;
        if (refused) throw refused;
        await stayInOrg(() => run(req, res, project, currentDbHandle()));
      } catch (err) {
        if (err instanceof GoalsEditError) {
          res.status(err.status).json({ error: err.message, code: err.code });
          return;
        }
        console.error(`[goals] ${req.method} for project=${project.id} failed:`, err);
        res.status(500).json({ error: 'Internal error' });
      }
    };

  const wireOf = async (
    req: Request,
    project: Project,
    org: DbHandle,
  ): Promise<ProjectGoalsWire> => {
    const { document, measures } = (await readProjectGoals(project))!;
    const userId = resolveOwnerUserId(req as AuthenticatedRequest);
    const canEdit = goalsWriteRefusal(req) === null;
    return {
      projectId: project.id,
      canEdit,
      document,
      measures: measures.map((m) => ({
        ...m,
        enteredBy: m.enteredBy && (getUserById(m.enteredBy)?.username ?? null),
      })),
      sources: goalMeasureSources().map(({ key, label, description }) => ({
        key,
        label,
        description,
      })),
      pending: canEdit
        ? await pendingGoalsEdit(deps, org, project, userId, document?.version ?? null)
        : null,
    };
  };

  router.get(
    '/api/projects/:projectId/goals',
    handle(async (req, res, project, org) => res.json(await wireOf(req, project, org))),
  );

  router.put(
    '/api/projects/:projectId/goals',
    handle(async (req, res, project, org) => {
      const body = GoalsEditSchema.safeParse(req.body ?? {});
      if (!body.success) {
        throw new GoalsEditError(
          400,
          'goals_invalid',
          body.error.issues[0]?.message ?? 'Invalid body',
        );
      }
      const session = await saveGoalsEdit(deps, req, project, body.data);
      res.status(201).json({ session: enrichSessionForClient(session, org.stmts, project) });
    }, true),
  );

  router.put(
    '/api/projects/:projectId/goals/measures/:measureId/value',
    handle(async (req, res, project, org) => {
      const body = GoalValueSchema.safeParse(req.body ?? {});
      if (!body.success) {
        throw new GoalsEditError(400, 'invalid_value', 'value must be a number.');
      }
      const { document } = (await readProjectGoals(project))!;
      const measure = document?.goals?.measures.find((m) => m.id === req.params.measureId);
      if (!measure) {
        res.status(404).json({ error: 'The goals have no such measure.' });
        return;
      }
      if (measure.source !== ENTERED_NUMBER_SOURCE) {
        throw new GoalsEditError(
          409,
          'measure_not_entered',
          'Agent Hub reads this measure itself, so no number can be entered.',
        );
      }
      const userId = resolveOwnerUserId(req as AuthenticatedRequest);
      enterGoalValue(project, measure, body.data.value, userId);
      res.json(await wireOf(req, project, org));
    }, true),
  );

  return router;
}
