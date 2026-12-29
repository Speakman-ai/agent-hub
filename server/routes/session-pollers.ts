/**
 * Session pollers: the card an agent renders from an `agenthub:poller` block
 * posts here once the user confirms the schedule. The scheduler then wakes
 * the session every interval until the window ends.
 *
 * Gated by `userOwnsSession`, so the agent's `x-api-key` can list and stop its
 * own session's pollers too.
 */
import { desktopRunnerTarget, machineLabel } from '../desktop-runner/session-runner.js';
import { Router, type Request, type Response } from 'express';
import type { RouteDeps, SessionRow } from '../types.js';
import type { AuthenticatedRequest } from '../auth.js';
import { getSessionOwner, userOwnsSession } from '../session-ownership.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  POLLER_MAX_DURATION_MINUTES,
  POLLER_MAX_INTERVAL_MINUTES,
  POLLER_TASK_MAX_LEN,
} from '../../shared/utils/sessionPoller.js';
import { isQaModeActive, QA_AGENT_CHAT_REFUSAL } from '../session-mode.js';
import type { SessionPollerStore } from '../session-pollers/session-poller-store.js';
import { SESSION_POLLER_UPDATED_EVENT } from '../session-pollers/session-poller-scheduler.js';

export interface SessionPollerRouteDeps extends RouteDeps {
  getSessionPollerStore: () => SessionPollerStore | null;
  /** Run a scheduler pass now so the first check does not wait for the next tick. */
  kickSessionPollers?: () => void;
}

const SessionIdParam = z.object({
  sessionId: z.string().openapi({ description: 'Chat session id.' }),
});
const PollerIdParam = SessionIdParam.extend({
  id: z.string().openapi({ description: 'Session poller id.' }),
});

const SessionPollerSchema = registerComponent(
  'SessionPoller',
  z
    .object({
      id: z.string(),
      sessionId: z.string(),
      pollerId: z.string().openapi({ description: 'Id from the `agenthub:poller` block.' }),
      task: z.string(),
      intervalMinutes: z.number().int(),
      durationMinutes: z
        .number()
        .int()
        .openapi({ description: '0 when the poller runs until it is stopped.' }),
      notifyEachRun: z.boolean(),
      notifyOnComplete: z.boolean(),
      status: z.enum(['active', 'paused', 'completed', 'cancelled']).openapi({
        description:
          '`paused` when runs in a row reported the task cannot be done; it waits for Resume.',
      }),
      runCount: z.number().int(),
      startedAt: z.string(),
      endsAt: z
        .string()
        .nullable()
        .openapi({ description: 'Null when the poller runs until it is stopped.' }),
      nextRunAt: z.string().nullable(),
      lastRunAt: z.string().nullable(),
      finishedAt: z.string().nullable(),
      skippedRuns: z.number().int().optional().openapi({
        description:
          'Scheduled runs skipped because the session machine could not take them. Included in `runCount`.',
      }),
      lastSkippedAt: z.string().nullable().optional(),
      lastSkipReason: z
        .string()
        .nullable()
        .optional()
        .openapi({ description: 'Why the most recent run was skipped.' }),
      blockedRuns: z.number().int().optional().openapi({
        description: 'Runs in a row that reported the task cannot be done. A normal run resets it.',
      }),
      lastBlockedReason: z
        .string()
        .nullable()
        .optional()
        .openapi({ description: 'What the most recent blocked run said stops it.' }),
      pausedAt: z.string().nullable().optional(),
      machine: z.object({ name: z.string(), online: z.boolean() }).nullable().optional().openapi({
        description:
          'The machine a desktop-run session runs on. Runs that fall due while it is offline are skipped.',
      }),
    })
    .openapi({
      description:
        'A recurring check that wakes one session until its window ends, or until stopped when `durationMinutes` is 0.',
    }),
);

export const CreateSessionPollerBody = z.object({
  pollerId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
    .openapi({ description: 'Id from the `agenthub:poller` block; makes the create idempotent.' }),
  task: z.string().trim().min(1).max(POLLER_TASK_MAX_LEN),
  intervalMinutes: z.number().int().positive().max(POLLER_MAX_INTERVAL_MINUTES),
  durationMinutes: z.number().int().min(0).max(POLLER_MAX_DURATION_MINUTES).openapi({
    description:
      'Window length in minutes. 0 means no end time: the poller runs until stopped, and every 100th run notifies the owner that it is still running.',
  }),
  notifyEachRun: z.boolean().default(false),
  notifyOnComplete: z.boolean().default(true),
});

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/pollers',
  summary: 'List session pollers',
  tags: ['Sessions'],
  request: { params: SessionIdParam },
  responses: {
    200: {
      description: 'Pollers for the session, oldest first.',
      content: {
        'application/json': { schema: z.object({ pollers: z.array(SessionPollerSchema) }) },
      },
    },
    404: { description: 'Session not found' },
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/pollers',
  summary: 'Start a session poller',
  description:
    'Starts a poller confirmed on an `agenthub:poller` card. The first check runs right away. Repeating the same `pollerId` returns the existing poller with `created: false`.',
  tags: ['Sessions'],
  request: {
    params: SessionIdParam,
    body: { content: { 'application/json': { schema: CreateSessionPollerBody } } },
  },
  responses: {
    200: {
      description: 'A poller with this `pollerId` already existed.',
      content: {
        'application/json': {
          schema: z.object({ poller: SessionPollerSchema, created: z.literal(false) }),
        },
      },
    },
    201: {
      description: 'Poller started.',
      content: {
        'application/json': {
          schema: z.object({ poller: SessionPollerSchema, created: z.literal(true) }),
        },
      },
    },
    400: { description: 'Invalid body' },
    403: {
      description:
        'The session runs on a machine and the caller is not its owner. Only the owner can start a poller there. Also for a session of the QA agent, which cannot be chatted with.',
    },
    404: { description: 'Session not found' },
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/pollers/{id}/stop',
  summary: 'Stop a session poller',
  tags: ['Sessions'],
  request: { params: PollerIdParam },
  responses: {
    200: {
      description: 'The poller, now cancelled (or already finished).',
      content: { 'application/json': { schema: z.object({ poller: SessionPollerSchema }) } },
    },
    404: { description: 'Session or poller not found' },
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/pollers/{id}/resume',
  summary: 'Resume a paused session poller',
  description:
    'Restarts a poller that paused itself after blocked runs. The blocked count resets and the next check runs right away.',
  tags: ['Sessions'],
  request: { params: PollerIdParam },
  responses: {
    200: {
      description: 'The poller, active again.',
      content: { 'application/json': { schema: z.object({ poller: SessionPollerSchema }) } },
    },
    403: {
      description:
        'The session runs on a machine and the caller is not its owner. Only the owner can resume a poller there.',
    },
    404: { description: 'Session or poller not found' },
    409: {
      description: 'The poller is not paused.',
      content: {
        'application/json': {
          schema: z.object({ error: z.string(), poller: SessionPollerSchema }),
        },
      },
    },
  },
});

export default function createSessionPollerRoutes(deps: SessionPollerRouteDeps): Router {
  const { stmts, broadcast, getSessionPollerStore, kickSessionPollers } = deps;
  const router = Router();

  const requireContext = (
    req: Request,
    res: Response,
  ): { session: SessionRow; store: SessionPollerStore } | null => {
    const sessionId = req.params.sessionId as string;
    const session = userOwnsSession(req as AuthenticatedRequest, sessionId)
      ? (stmts.getSession.get(sessionId) as SessionRow | undefined)
      : undefined;
    if (!session || session.deleted_at) {
      res.status(404).json({ error: 'Session not found' });
      return null;
    }
    const store = getSessionPollerStore();
    if (!store) {
      res.status(503).json({ error: 'Session pollers are not available on this server' });
      return null;
    }
    return { session, store };
  };

  router.get('/api/sessions/:sessionId/pollers', (req: Request, res: Response) => {
    const ctx = requireContext(req, res);
    if (!ctx) return;
    res.json({ pollers: ctx.store.listForSession(ctx.session.id) });
  });

  router.post('/api/sessions/:sessionId/pollers', (req: Request, res: Response) => {
    const ctx = requireContext(req, res);
    if (!ctx) return;
    if (isQaModeActive(ctx.session)) return void res.status(403).json(QA_AGENT_CHAT_REFUSAL);
    const createdBy = (req as AuthenticatedRequest).authUserId ?? null;
    // Each run is a turn on the owner's machine, allowed because the owner
    // started the poller, so only the owner may start one there.
    if (!ownerMayRunOnMachine(req, res, ctx.session, 'start')) return;
    const parsed = CreateSessionPollerBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid poller', issues: parsed.error.issues });
      return;
    }
    const { poller, created } = ctx.store.create({
      ...parsed.data,
      sessionId: ctx.session.id,
      createdBy,
    });
    if (created) {
      broadcast({ type: SESSION_POLLER_UPDATED_EVENT, sessionId: ctx.session.id, poller });
      kickSessionPollers?.();
    }
    res.status(created ? 201 : 200).json({ poller, created });
  });

  router.post('/api/sessions/:sessionId/pollers/:id/stop', (req: Request, res: Response) => {
    const ctx = requireContext(req, res);
    if (!ctx) return;
    const existing = ctx.store.get(req.params.id as string);
    if (!existing || existing.sessionId !== ctx.session.id) {
      res.status(404).json({ error: 'Poller not found' });
      return;
    }
    const stopped = ctx.store.finish(existing.id, 'cancelled');
    if (stopped) {
      broadcast({ type: SESSION_POLLER_UPDATED_EVENT, sessionId: ctx.session.id, poller: stopped });
    }
    res.json({ poller: stopped ?? existing });
  });

  router.post('/api/sessions/:sessionId/pollers/:id/resume', (req: Request, res: Response) => {
    const ctx = requireContext(req, res);
    if (!ctx) return;
    const existing = ctx.store.get(req.params.id as string);
    if (!existing || existing.sessionId !== ctx.session.id) {
      res.status(404).json({ error: 'Poller not found' });
      return;
    }
    if (!ownerMayRunOnMachine(req, res, ctx.session, 'resume')) return;
    const resumed = ctx.store.resume(existing.id);
    if (!resumed) {
      res.status(409).json({ error: 'Poller is not paused', poller: existing });
      return;
    }
    broadcast({ type: SESSION_POLLER_UPDATED_EVENT, sessionId: ctx.session.id, poller: resumed });
    kickSessionPollers?.();
    res.json({ poller: resumed });
  });

  return router;
}

/** On a desktop-run session only its owner may start or resume a poller. Sends 403 otherwise. */
function ownerMayRunOnMachine(
  req: Request,
  res: Response,
  session: SessionRow,
  verb: 'start' | 'resume',
): boolean {
  const desktopTarget = desktopRunnerTarget(session);
  if (!desktopTarget) return true;
  const owner = getSessionOwner(session.id);
  if (owner && (req as AuthenticatedRequest).authUserId === owner) return true;
  res.status(403).json({
    error: `This session runs on ${machineLabel(desktopTarget)}. Only its owner can ${verb} a poller on it.`,
  });
  return false;
}
