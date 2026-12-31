/**
 * The live app of a self-running project: read it, and start and stop it.
 *
 *   GET  /api/projects/:projectId/production
 *   GET  /api/projects/:projectId/production/logs
 *   GET  /api/projects/:projectId/production/health
 *   POST /api/projects/:projectId/production/start
 *   POST /api/projects/:projectId/production/stop
 *
 * A project created without the option answers 404 to all of them. Starting and
 * stopping are for an Admin in person: an agent holds its owner's role through its
 * key, and must not take a live app down with it.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { z, registerPath } from '../openapi/registry.js';
import { isPersonStart } from '../person-caller.js';
import { stopProductionApp } from '../preview/production-deploy.js';
import { deployUnderWay } from '../preview/production-release.js';
import {
  getProductionEnvironment,
  readProductionEnvironment,
  replaceUnhealthyInstance,
  startProductionInstance,
} from '../preview/production-environment.js';
import { readProductionHealth } from '../preview/production-health-history.js';
import { publicUrlOf } from '../preview/production-domains.js';
import { PRODUCTION_APP_SIZES, type ProductionAppSize } from '../preview/production-app-size.js';
import { requireRole } from '../roles.js';
import type { Project, RouteDeps } from '../types.js';
import {
  PRODUCTION_STATES,
  type ProductionEnvironmentResponse,
} from '../../shared/utils/productionEnvironment.js';

const Params = z.object({ projectId: z.string() });
const ErrorSchema = z.object({ error: z.string(), code: z.string().optional() });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({ description, content: json(ErrorSchema) });

const SIZES = Object.keys(PRODUCTION_APP_SIZES) as [ProductionAppSize, ...ProductionAppSize[]];

export const StartProductionSchema = z
  .object({
    version: z.enum(['latest', 'last']).default('latest').openapi({
      description:
        '`latest` builds the head of the default branch. `last` starts the last built version again without a build.',
    }),
    size: z.enum(SIZES).optional().openapi({
      description:
        'What the whole app may use, shared by its services. Default `small`. Not used with `last`, which keeps its size.',
    }),
  })
  .strict();

const Environment = z.object({
  instanceId: z.string(),
  state: z.enum(PRODUCTION_STATES),
  reason: z.string().nullable().openapi({
    description:
      '`build_failed`, `migration_failed`, `start_failed`, `keeps_crashing`, `not_answering`, `production_host_unreachable`, `production_ports_used_up`, or why the host pool refused it, such as `production_pool_full`.',
  }),
  detail: z.string().nullable(),
  stopping: z.boolean().openapi({
    description: 'Stopped, and its host has not confirmed that it is gone.',
  }),
  commit: z.string().nullable(),
  size: z.string(),
  restarts: z.number().int().openapi({ description: 'Recent restarts of its containers.' }),
  ephemeralServices: z.array(z.string()).openapi({
    description: 'Services whose data is lost when the app is started again or moved.',
  }),
  skippedSteps: z.array(z.string()).openapi({
    description: 'Steps of the `preview` block in deploy.yaml, which production does not run.',
  }),
  createdAt: z.number().openapi({ description: 'Epoch ms.' }),
  liveSince: z.number().nullable(),
});

const Body = z.object({
  environment: Environment.nullable().openapi({ description: 'Null while nothing was started.' }),
  canRestart: z.boolean().openapi({ description: 'Whether `last` has a version to start.' }),
  publicUrl: z.string().nullable().openapi({
    description: 'Where people reach the app. Null while this Hub gives apps no addresses.',
  }),
});

const notHere = err('No such project, or it was created without the self-running option.');
const personOnly = err('Not an Admin, or not a person signed in to Agent Hub.');

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/production',
  tags: ['Environments'],
  summary: 'The production app of a self-running project',
  request: { params: Params },
  responses: { 200: { description: 'Its state.', content: json(Body) }, 404: notHere },
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/production/logs',
  tags: ['Environments'],
  summary: 'The kept output of a production app that is not well (Admin)',
  description:
    'The end of the output of its containers, or of its build, from when it last failed. Secrets of the production environment are masked.',
  request: { params: Params },
  responses: {
    200: {
      description: 'The output, null when none was kept.',
      content: json(z.object({ logs: z.string().nullable() })),
    },
    403: err('Not an Admin.'),
    404: notHere,
  },
});

const Uptime = z.object({
  uptime: z.number().nullable().openapi({
    description:
      'Part of 1 of the minutes in which it was up. Null when nothing was seen. Time a person had it stopped, or its host was not in contact, does not count.',
  }),
  restarts: z.number().int().openapi({ description: 'Containers that ended and were restarted.' }),
});
const figure = z.number().nullable();
const Health = z.object({
  state: z.enum(PRODUCTION_STATES).nullable().openapi({
    description: 'Null while nothing was started.',
  }),
  stopping: z.boolean(),
  detail: z.string().nullable(),
  commit: z.string().nullable(),
  liveSince: z.number().nullable().openapi({ description: 'Epoch ms.' }),
  size: z
    .object({
      ...{ name: z.string(), cpus: z.number(), memoryMib: z.number(), diskGib: z.number() },
    })
    .nullable()
    .openapi({ description: 'What is reserved for the app.' }),
  now: z
    .object({ at: z.number(), cpus: z.number(), memoryMib: z.number(), diskMib: figure })
    .nullable()
    .openapi({
      description:
        'What all its containers use together. Null when it does not run or its host sent nothing for five minutes.',
    }),
  day: Uptime,
  week: Uptime,
  history: z
    .array(
      z.object({
        ...{ at: z.number(), up: z.boolean(), cpus: figure, memoryMib: figure, diskMib: figure },
      }),
    )
    .openapi({ description: 'The last 24 hours in steps of ten minutes, oldest first.' }),
});

registerPath({
  method: 'get',
  path: '/api/projects/{projectId}/production/health',
  tags: ['Environments'],
  summary: 'Uptime, restarts and use of a production app',
  description: "Measured on Agent Hub's own production hosts. No AWS account is asked.",
  request: { params: Params },
  responses: { 200: { description: 'The figures.', content: json(Health) }, 404: notHere },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/production/start',
  tags: ['Environments'],
  summary: 'Start the production app (Admin)',
  description:
    'People only: agent credentials are refused. The build and start go on in the background. An app that is unhealthy is replaced; one that runs or is starting is not.',
  request: { params: Params, body: { content: json(StartProductionSchema) } },
  responses: {
    202: { description: 'It is on its way.', content: json(Body) },
    400: err('Not a valid request.'),
    403: personOnly,
    404: notHere,
    409: err(
      'Not possible now. `code` says why: `production_environment_running`, `production_deploy_running`, `production_pool_off`, `production_pool_full` and so on.',
    ),
  },
});

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/production/stop',
  tags: ['Environments'],
  summary: 'Stop the production app (Admin)',
  description:
    'People only: agent credentials are refused. Stops every version of it, and cancels a deploy under way and one that waits.',
  request: { params: Params },
  responses: {
    200: { description: 'It is being taken down.', content: json(Body) },
    403: personOnly,
    404: notHere,
    409: err('Nothing is running (`production_environment_not_running`).'),
  },
});

export default function createProductionEnvironmentRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'broadcast'>,
): Router {
  const router = Router();
  const BASE = '/api/projects/:projectId/production';

  /** The project, or null after a 404 was sent. */
  function selfRunning(req: Request, res: Response): Project | null {
    const project = deps.findProject(req.params.projectId as string) as Project | null;
    if (project?.autonomy) return project;
    res.status(404).json({ error: 'Project not found' });
    return null;
  }

  /** The project when a person sent this, or null after an answer was sent. */
  function forPerson(req: Request, res: Response): Project | null {
    const project = selfRunning(req, res);
    if (!project || isPersonStart(req)) return project;
    res.status(403).json({
      error: 'A production app is started and stopped by a person signed in to Agent Hub.',
      code: 'production_requires_person',
    });
    return null;
  }

  const body = (project: Project): ProductionEnvironmentResponse => ({
    ...readProductionEnvironment(project.id),
    publicUrl: publicUrlOf(project.id),
  });

  router.get(BASE, (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (project) res.json(body(project));
  });

  router.get(`${BASE}/logs`, requireRole('Admin'), (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (project) res.json({ logs: getProductionEnvironment(project.id)?.logs ?? null });
  });

  router.get(`${BASE}/health`, (req: Request, res: Response) => {
    const project = selfRunning(req, res);
    if (project) res.json(readProductionHealth(project.id));
  });

  router.post(`${BASE}/start`, requireRole('Admin'), (req: Request, res: Response) => {
    const project = forPerson(req, res);
    if (!project) return;
    const parsed = StartProductionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request body' });
      return;
    }
    const current = getProductionEnvironment(project.id);
    const open = current && current.endedAt === null && current.stopRequestedAt === null;
    if (open && current.state !== 'unhealthy') {
      res.status(409).json({
        error: 'The app is running already. Stop it first.',
        code: 'production_environment_running',
      });
      return;
    }
    if (deployUnderWay(project.id)) {
      res.status(409).json({
        error: 'A deploy of the app is under way. Wait until it is over, or stop the app.',
        code: 'production_deploy_running',
      });
      return;
    }
    const { version, size } = parsed.data;
    const result = startProductionInstance({
      project,
      by: { kind: 'person', userId: (req as AuthenticatedRequest).authUserId ?? null },
      ...(version === 'last' ? { restart: {} } : { ...(size && { size }) }),
    });
    if (!result.ok) {
      res.status(409).json({ error: result.message, code: result.reason });
      return;
    }
    if (open) replaceUnhealthyInstance(current.id, result.instance.id);
    res.status(202).json(body(project));
  });

  router.post(`${BASE}/stop`, requireRole('Admin'), (req: Request, res: Response) => {
    const project = forPerson(req, res);
    if (!project) return;
    if (!stopProductionApp(project.id, deps.broadcast)) {
      res.status(409).json({
        error: 'The app is not running.',
        code: 'production_environment_not_running',
      });
      return;
    }
    res.json(body(project));
  });

  return router;
}
