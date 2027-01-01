/**
 * Read a self-running project's option, its limits and which actions always
 * wait for a person, pause and resume its automatic work, and take over as the
 * person it runs as.
 *
 *   GET  /api/projects/:projectId/autonomy
 *   GET  /api/projects/:projectId/autonomy/always-ask
 *   POST /api/projects/:projectId/autonomy/pause
 *   POST /api/projects/:projectId/autonomy/resume
 *   POST /api/projects/:projectId/autonomy/take-over
 *
 * Turning the option off and on, changing its level and caps and editing that
 * list go through the project PATCH, which uses {@link autonomyWriteRefusal} and
 * {@link autonomyLooseningRefusal}.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { getAuthRecord } from '../auth-store.js';
import { letsOutreachOut } from '../outreach-ask.js';
import { hasAtLeastRole } from '../roles.js';
import { z, registerPath } from '../openapi/registry.js';
import { ProjectAutonomySchema } from '../openapi/schemas/project-autonomy.js';
import { getEpicManager } from '../epic-manager.js';
import { describeAlwaysAsk } from '../always-ask-kinds.js';
import { GATEWAY_CALLER_HEADER, isAgentCaller, isPersonStart } from '../person-caller.js';
import { autonomyOwnerProblem } from '../project-autonomy-owner.js';
import { autonomyUpdatedEvent, storeAutonomy } from '../project-autonomy-pause.js';
import { takeOverAutomaticWork } from '../project-autonomy-takeover.js';
import {
  automaticWorkStop,
  AutonomyPauseSchema,
  AutonomyTakeOverSchema,
  patchMayLoosen,
  pausedAutonomy,
  resumedAutonomy,
  takenOverAutonomy,
  type AutonomyPatchSchema,
} from '../project-autonomy.js';
import { projectLimits } from '../project-spend-limit.js';
import { getUserById } from '../users-store.js';
import {
  AUTONOMY_ERROR,
  AUTONOMY_OWNER_MISSING,
  AUTONOMY_OWNER_NO_ACCESS,
  hasModelSpendCap,
  type ProjectAutonomy,
} from '../../shared/utils/projectAutonomy.js';
import { OUTREACH_ERROR } from '../../shared/utils/outreach.js';
import type { Project, RouteDeps } from '../types.js';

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

/** A launch starts spending at once, so it needs a model spend cap at either level. */
export const launchCapRefusal = (autonomy: ProjectAutonomy): AutonomyRefusal | null =>
  hasModelSpendCap(autonomy)
    ? null
    : refusal(
        400,
        AUTONOMY_ERROR.spendCapRequired,
        'Launching a project needs a daily or monthly model spend cap. Set autonomy.modelSpend.dailyUsd or autonomy.modelSpend.monthlyUsd.',
      );

/**
 * Why this caller may not make this change, beyond {@link autonomyWriteRefusal}:
 * one that can loosen a limit needs proof that a person sent it. A person's bare
 * API key is none, since an agent on their computer may hold it.
 */
export function autonomyLooseningRefusal(
  req: Request,
  patch: z.infer<typeof AutonomyPatchSchema>,
): AutonomyRefusal | null {
  return patchMayLoosen(patch) && !isPersonStart(req)
    ? refusal(
        403,
        AUTONOMY_ERROR.requiresPerson,
        'A change that can loosen a limit of a self-running project must be made by a person signed in to Agent Hub, not with an API key.',
      )
    : null;
}

/** Whether this is the person automatic work runs as, sitting there themselves. */
export function isAutonomyOwner(req: Request, project: Project): boolean {
  const { authUserId, authLocalOrgBypass } = req as AuthenticatedRequest;
  const owner = project.autonomy?.ownerUserId;
  if (!project.autonomy || !isPersonStart(req)) return false;
  // An install without sign-in has one person, who is everybody.
  if (authLocalOrgBypass || (!authUserId && !getAuthRecord())) return true;
  return !!owner && owner === authUserId;
}

/**
 * Why `next` may not be stored, or null: what the outreach agent drafts may leave without
 * asking only when the person whose name and mailbox it uses says so, and no other Admin.
 */
export function outreachOwnerRefusal(
  req: Request,
  project: Project,
  next: ProjectAutonomy,
): AutonomyRefusal | null {
  return letsOutreachOut(project.autonomy!, next) && !isAutonomyOwner(req, project)
    ? refusal(
        403,
        OUTREACH_ERROR.requiresOwner,
        'Only the person this project runs as, signed in themselves, can let outreach go out without asking, raise its daily limits or change who messages are from.',
      )
    : null;
}

/**
 * Why this caller may not become the person automatic work runs as, or null.
 * They must pass the test the gate asks of that person, or work would be
 * refused again at once.
 */
export function autonomyTakeOverRefusal(req: Request, project: Project): AutonomyRefusal | null {
  const refused = autonomyWriteRefusal(req, project);
  if (refused) return refused;
  if (!isPersonStart(req)) {
    return refusal(
      403,
      AUTONOMY_ERROR.requiresPerson,
      'Only a person signed in to Agent Hub can take over, not an agent or an API key.',
    );
  }
  const { authUserId } = req as AuthenticatedRequest;
  if (!authUserId || !getUserById(authUserId)) {
    return refusal(
      409,
      AUTONOMY_OWNER_MISSING,
      'Automatic work needs an account to run as. Sign in with your Agent Hub account to take over.',
    );
  }
  return autonomyOwnerProblem(project, authUserId)
    ? refusal(
        409,
        AUTONOMY_OWNER_NO_ACCESS,
        'You are not a member who can open this project, so automatic work could not run as you. Ask an Owner to add you to the project first.',
      )
    : null;
}

const jsonContent = <T extends z.ZodTypeAny>(schema: T) => ({
  'application/json': { schema },
});
const ErrorSchema = z.object({ error: z.string(), code: z.string().optional() });
const Params = z.object({ projectId: z.string() });
const AutonomyResponse = z.object({ projectId: z.string(), autonomy: ProjectAutonomySchema });

const LimitSchema = z.object({
  limit: z.string().openapi({
    description: '`model_spend`, or `total_spend` for model, hosting and database together.',
  }),
  window: z.enum(['day', 'month']).openapi({ description: 'A UTC day or calendar month.' }),
  capUsd: z.number().nullable().openapi({ description: 'Null: this window has no cap.' }),
  spentUsd: z.number().openapi({
    description:
      'What the cap is compared with. Runs with no reported cost count at a high estimate, so it can be above `totals.total_usd` of the spend route.',
  }),
  estimatedUsd: z.number().openapi({
    description:
      'The part of `spentUsd` that no engine reported, and for `total_spend` hosting and database too.',
  }),
  estimatedRuns: z.number().int().openapi({ description: 'Model runs that reported no cost.' }),
  reached: z.boolean().openapi({
    description:
      'Automatic work is refused with `model_spend_cap` or `total_spend_cap` while the option is on.',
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
      description: 'The option, the current spend against each cap, and what stops automatic work.',
      content: jsonContent(
        AutonomyResponse.extend({
          ownerName: z.string().nullable().openapi({
            description:
              'Name of the person automatic work runs as. Null when none is stored or the account is gone.',
          }),
          ownerProblem: z
            .enum([AUTONOMY_OWNER_MISSING, AUTONOMY_OWNER_NO_ACCESS])
            .nullable()
            .openapi({
              description:
                'Why automatic work cannot run as this person, also while something else stops it: the account is gone, or it can no longer open the project. Null when it can.',
            }),
          canTakeOver: z.boolean().openapi({
            description:
              'Whether this caller may make themselves the person automatic work runs as. False when they already are.',
          }),
          canChange: z.boolean().openapi({
            description:
              'Whether this caller may change the option: an Admin or Owner, as a person.',
          }),
          stop: z
            .object({
              reason: z.string().openapi({
                description:
                  '`project_paused` when a person paused it, else the limit that stops it, such as `model_spend_cap` or `total_spend_cap`.',
              }),
              detail: z
                .string()
                .nullable()
                .openapi({ description: 'The limit in full sentences. Null for a pause.' }),
            })
            .nullable()
            .openapi({
              description:
                'What keeps all automatic work from starting now. Null while work may start or the option is off.',
            }),
          limits: z.array(LimitSchema),
        }),
      ),
    },
    404: {
      description:
        'Unknown project, one the caller cannot open, or one created without the self-running option.',
      content: jsonContent(ErrorSchema),
    },
  },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/autonomy/always-ask',
  tags: ['Projects'],
  summary: 'List the actions that always wait for a person on a self-running project',
  description:
    'Every kind of action the Hub knows, with its label and whether this project asks before it. While the option is off nothing is asked, and this still shows what is stored. Change the list with `autonomy.alwaysAsk` in the project PATCH.',
  request: { params: Params },
  responses: {
    200: {
      description: 'The kinds.',
      content: jsonContent(
        z.object({
          projectId: z.string(),
          alwaysAsk: z.array(
            z.object({
              kind: z.string().openapi({ example: 'production_deploy' }),
              label: z.string(),
              description: z.string(),
              asks: z.boolean().openapi({ description: 'Whether it is on the list.' }),
            }),
          ),
        }),
      ),
    },
    404: {
      description: 'Unknown project, or one created without the self-running option.',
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

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/autonomy/take-over',
  tags: ['Projects'],
  summary: 'Become the person automatic work on a self-running project runs as',
  description:
    'Admin or Owner, signed in as a person and able to open the project; only for themselves. Automatic work, approvals and reports go through them from now on. Approvals that wait for the previous person move to the caller, and that person is told when they can still open the project. Work that was held because of them is offered right away. Does nothing for the current one.',
  request: {
    params: Params,
    body: { content: jsonContent(AutonomyTakeOverSchema), required: false },
  },
  responses: {
    200: { description: 'The caller is the owner now.', content: jsonContent(AutonomyResponse) },
    400: {
      description: 'The body names someone else (`autonomy_owner_self_only`) or is invalid.',
      content: jsonContent(ErrorSchema),
    },
    403: {
      description:
        'The caller is an agent or a bare API key (`autonomy_requires_person`), or below Admin (`autonomy_requires_admin`).',
      content: jsonContent(ErrorSchema),
    },
    404: { description: 'Unknown project.', content: jsonContent(ErrorSchema) },
    409: {
      description:
        'The project was created without the option (`autonomy_only_at_creation`), or automatic work could not run as the caller (`autonomy_owner_missing`, `autonomy_owner_no_access`).',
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

  const store = (req: Request, project: Project, next: ProjectAutonomy) =>
    storeAutonomy(
      project,
      next,
      deps.saveProjects,
      (req as AuthenticatedRequest).authUserId ?? null,
    );

  function answer(project: Project, res: Response): void {
    deps.broadcast(autonomyUpdatedEvent(project.id));
    res.json({ projectId: project.id, autonomy: project.autonomy });
  }

  /** What held automatic work is gone: offer it now instead of on the next tick. */
  function startHeldWork(projectId: string): void {
    getEpicManager()?.releaseHeldWakes(projectId);
    deps.runAutonomousLoop(projectId).catch((err: unknown) => {
      console.error(`[autonomy] dispatch of held work failed for ${projectId}:`, err);
    });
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
      ownerName: getUserById(project.autonomy.ownerUserId ?? '')?.username ?? null,
      ownerProblem: autonomyOwnerProblem(project, project.autonomy.ownerUserId),
      canTakeOver:
        (req as AuthenticatedRequest).authUserId !== project.autonomy.ownerUserId &&
        autonomyTakeOverRefusal(req, project) === null,
      canChange: autonomyWriteRefusal(req, project) === null,
      stop: automaticWorkStop(project),
      limits: projectLimits(project),
    });
  });

  router.get('/api/projects/:projectId/autonomy/always-ask', (req: Request, res: Response) => {
    const project = deps.findProject(String(req.params.projectId));
    if (!project?.autonomy) {
      res.status(404).json({
        error: project ? 'This project is not self-running.' : 'Project not found',
      });
      return;
    }
    res.json({ projectId: project.id, alwaysAsk: describeAlwaysAsk(project.autonomy) });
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
    store(req, found.project, pausedAutonomy(found.autonomy, parsed.data.reason ?? null));
    answer(found.project, res);
  });

  router.post('/api/projects/:projectId/autonomy/resume', (req: Request, res: Response) => {
    const found = writable(req, res);
    if (!found) return;
    store(req, found.project, resumedAutonomy(found.project, found.autonomy));
    answer(found.project, res);
    startHeldWork(found.project.id);
  });

  router.post('/api/projects/:projectId/autonomy/take-over', (req: Request, res: Response) => {
    const found = writable(req, res);
    if (!found) return;
    const { project, autonomy } = found;
    const refused = autonomyTakeOverRefusal(req, project);
    if (refused) {
      res.status(refused.status).json(refused.body);
      return;
    }
    const userId = (req as AuthenticatedRequest).authUserId!;
    const parsed = AutonomyTakeOverSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid body' });
      return;
    }
    if (parsed.data.ownerUserId !== undefined && parsed.data.ownerUserId !== userId) {
      res.status(400).json({
        error: 'You can only take over yourself. The other person has to do it when signed in.',
        code: AUTONOMY_ERROR.ownerSelfOnly,
      });
      return;
    }
    if (autonomy.ownerUserId === userId) {
      res.json({ projectId: project.id, autonomy });
      return;
    }
    takeOverAutomaticWork(project, userId, {
      store: () => store(req, project, takenOverAutonomy(autonomy, userId)),
      broadcast: deps.broadcast,
    });
    console.log(
      `[autonomy] ${project.id}: ${userId} took over from ${autonomy.ownerUserId ?? 'nobody'}`,
    );
    answer(project, res);
    startHeldWork(project.id);
  });

  return router;
}
