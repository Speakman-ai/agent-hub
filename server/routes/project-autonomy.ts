/**
 * Read a self-running project's option and limits, and pause and resume its
 * automatic work.
 *
 *   GET  /api/projects/:projectId/autonomy
 *   POST /api/projects/:projectId/autonomy/pause
 *   POST /api/projects/:projectId/autonomy/resume
 *
 * Turning the option off and on and changing its level and caps go through the
 * project PATCH, which uses {@link autonomyWriteRefusal} too.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { hasAtLeastRole } from '../roles.js';
import { z, registerPath } from '../openapi/registry.js';
import { ProjectAutonomySchema } from '../openapi/schemas/project-autonomy.js';
import { getEpicManager } from '../epic-manager.js';
import { GATEWAY_CALLER_HEADER } from '../epic-plan-approval.js';
import { AutonomyPauseSchema, pausedAutonomy, resumedAutonomy } from '../project-autonomy.js';
import { modelSpendLimits } from '../project-spend-limit.js';
import {
  AUTONOMY_ERROR,
  hasModelSpendCap,
  type ProjectAutonomy,
} from '../../shared/utils/projectAutonomy.js';
import type { Project, RouteDeps } from '../types.js';
import { isAgentCaller } from './approvals.js';

export interface AutonomyRefusal {
  status: 400 | 403 | 409;
  body: { error: string; code: string };
}

const refusal = (
  status: AutonomyRefusal['status'],
  code: string,
  message: string,
): AutonomyRefusal => ({ status, body: { error: message, code } });

/** The option hands agents work to start on their own, so an agent may not take it. */
export function autonomyPersonRefusal(req: Request): AutonomyRefusal | null {
  // A desktop app's agents reach the Hub with the person's own key; its gateway says who asked.
  return isAgentCaller(req) || req.get(GATEWAY_CALLER_HEADER) === 'agent'
    ? refusal(
        403,
        AUTONOMY_ERROR.requiresPerson,
        'The self-running option must be chosen, changed, paused and resumed by a person.',
      )
    : null;
}

/** Why this caller may not change `project.autonomy`, or null when they may. */
export function autonomyWriteRefusal(req: Request, project: Project): AutonomyRefusal | null {
  if (!project.autonomy) {
    return refusal(
      409,
      AUTONOMY_ERROR.onlyAtCreation,
      'Self-running can only be chosen when a project is created.',
    );
  }
  const areq = req as AuthenticatedRequest;
  const notPerson = autonomyPersonRefusal(req);
  if (notPerson) return notPerson;
  if (!areq.authLocalOrgBypass && !hasAtLeastRole(areq.authRole, 'Admin')) {
    return refusal(
      403,
      AUTONOMY_ERROR.requiresAdmin,
      'Changing the self-running option requires the Admin role or higher.',
    );
  }
  return null;
}

/**
 * Why `next` may not be stored, or null. Agents that start work themselves need
 * a model spend cap. A write that only turns the option off always passes.
 */
export function spendCapRefusal(
  next: ProjectAutonomy,
  patch: { enabled?: boolean; level?: string; modelSpend?: unknown },
): AutonomyRefusal | null {
  const onlyOff =
    patch.enabled !== true && patch.level === undefined && patch.modelSpend === undefined;
  if (onlyOff || next.level !== 'self_running' || hasModelSpendCap(next)) return null;
  return refusal(
    400,
    AUTONOMY_ERROR.spendCapRequired,
    'A self-running project needs a model spend cap. Set autonomy.modelSpend.dailyUsd or autonomy.modelSpend.monthlyUsd.',
  );
}

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});
const ErrorSchema = z.object({ error: z.string(), code: z.string().optional() });
const Params = z.object({ projectId: z.string() });
const AutonomyResponse = z.object({ projectId: z.string(), autonomy: ProjectAutonomySchema });

const LimitSchema = z.object({
  limit: z.string().openapi({ description: '`model_spend`.' }),
  window: z.enum(['day', 'month']).openapi({ description: 'A UTC day or calendar month.' }),
  capUsd: z.number().nullable().openapi({ description: 'Null: this window has no cap.' }),
  spentUsd: z.number().openapi({
    description:
      'What the cap is compared with. Runs with no reported cost count at a high estimate, so it can be above `totals.total_usd` of the spend route.',
  }),
  estimatedUsd: z
    .number()
    .openapi({ description: 'The part of `spentUsd` that no engine reported.' }),
  estimatedRuns: z.number().int(),
  reached: z.boolean().openapi({
    description: 'Automatic work is refused with `model_spend_cap` while the option is on.',
  }),
  windowStart: z.string(),
  resetsAt: z.string().openapi({ description: 'ISO time the window ends and spend starts over.' }),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/autonomy',
  tags: ['Projects'],
  summary: 'The self-running option of a project and its limits',
  request: { params: Params },
  responses: {
    200: {
      description: 'The option, and the current spend against each cap.',
      content: jsonContent(AutonomyResponse.extend({ limits: z.array(LimitSchema) })),
    },
    404: {
      description:
        'Unknown project, one the caller cannot open, or one created without the self-running option.',
      content: jsonContent(ErrorSchema),
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/autonomy/pause',
  tags: ['Projects'],
  summary: 'Pause automatic work on a self-running project',
  description:
    'Admin or Owner, signed in as a person. Running turns and deploys finish; no epic card, scheduled background agent, automatic deploy, fix session or docs session starts until resume. Pausing a paused project keeps its `pausedAt`.',
  request: {
    params: Params,
    body: { content: jsonContent(AutonomyPauseSchema), required: false },
  },
  responses: {
    200: { description: 'Paused.', content: jsonContent(AutonomyResponse) },
    400: { description: 'Invalid reason.', content: jsonContent(ErrorSchema) },
    403: {
      description:
        'The caller is an agent (`autonomy_requires_person`) or below Admin (`autonomy_requires_admin`).',
      content: jsonContent(ErrorSchema),
    },
    404: { description: 'Unknown project.', content: jsonContent(ErrorSchema) },
    409: {
      description:
        'The project was created without the option (`autonomy_only_at_creation`), or it is turned off (`autonomy_off`).',
      content: jsonContent(ErrorSchema),
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/autonomy/resume',
  tags: ['Projects'],
  summary: 'Resume automatic work on a self-running project',
  description:
    'Admin or Owner, signed in as a person. Ready epic cards are offered right away. A merge or schedule that passed while paused is not deployed afterwards; a release gate that is still satisfied fires on its next check.',
  request: { params: Params },
  responses: {
    200: { description: 'Resumed.', content: jsonContent(AutonomyResponse) },
    403: {
      description:
        'The caller is an agent (`autonomy_requires_person`) or below Admin (`autonomy_requires_admin`).',
      content: jsonContent(ErrorSchema),
    },
    404: { description: 'Unknown project.', content: jsonContent(ErrorSchema) },
    409: {
      description: 'The project was created without the option (`autonomy_only_at_creation`).',
      content: jsonContent(ErrorSchema),
    },
  },
});

type Deps = Pick<RouteDeps, 'findProject' | 'saveProjects' | 'broadcast' | 'runAutonomousLoop'>;

export default function createProjectAutonomyRoutes(deps: Deps): Router {
  const router = Router();

  /** The project and its option, or null after the error response was sent. */
  function writable(
    req: Request,
    res: Response,
  ): { project: Project; autonomy: ProjectAutonomy } | null {
    const project = deps.findProject(String(req.params.projectId));
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return null;
    }
    const refused = autonomyWriteRefusal(req, project);
    if (refused || !project.autonomy) {
      if (refused) res.status(refused.status).json(refused.body);
      return null;
    }
    return { project, autonomy: project.autonomy };
  }

  function save(project: Project, next: ProjectAutonomy, res: Response): void {
    const previous = project.autonomy;
    project.autonomy = next;
    try {
      deps.saveProjects();
    } catch (err) {
      project.autonomy = previous;
      throw err;
    }
    deps.broadcast({ type: 'projects_updated', reason: 'project-autonomy-updated' });
    res.json({ projectId: project.id, autonomy: next });
  }

  router.get('/api/projects/:projectId/autonomy', (req: Request, res: Response) => {
    const project = deps.findProject(String(req.params.projectId));
    if (!project?.autonomy) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    res.json({
      projectId: project.id,
      autonomy: project.autonomy,
      limits: modelSpendLimits(project),
    });
  });

  router.post('/api/projects/:projectId/autonomy/pause', (req: Request, res: Response) => {
    const found = writable(req, res);
    if (!found) return;
    if (!found.autonomy.enabled) {
      res.status(409).json({
        error: 'Self-running is turned off for this project, so there is nothing to pause.',
        code: AUTONOMY_ERROR.off,
      });
      return;
    }
    const parsed = AutonomyPauseSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid reason' });
      return;
    }
    save(found.project, pausedAutonomy(found.autonomy, parsed.data.reason ?? null), res);
  });

  router.post('/api/projects/:projectId/autonomy/resume', (req: Request, res: Response) => {
    const found = writable(req, res);
    if (!found) return;
    save(found.project, resumedAutonomy(found.project, found.autonomy), res);
    getEpicManager()?.releaseHeldWakes(found.project.id);
    deps.runAutonomousLoop(found.project.id).catch((err: unknown) => {
      console.error(`[autonomy] dispatch after resume failed for ${found.project.id}:`, err);
    });
  });

  return router;
}
