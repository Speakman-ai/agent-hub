/**
 * Orchestrate launch settings for one chat (Default build and Auto start),
 * the forward cards it already started, and per-card auto-start cancels.
 *
 * Clients mirror their rail switches here so the server can start forward
 * cards from turns that run while nobody has the chat open. Gated by
 * `userOwnsSession`.
 */
import { Router, type Request, type Response } from 'express';
import type { RouteDeps, SessionRow } from '../types.js';
import type { AuthenticatedRequest } from '../auth.js';
import { userOwnsSession } from '../session-ownership.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import { sessionForwardDispatchKey } from '../../shared/utils/sessionForwardDispatchKey.js';
import type { OrchestrateLaunchStore } from '../orchestrate-launch-store.js';
import { epicWorkerLevelsForManager } from '../epic-worker-level.js';
import { epicRunTarget } from '../desktop-runner/epic-run-target.js';
import { isLocalOnlyProject } from '../project-mode.js';
import type { KanbanEpicRow } from '../types.js';
import {
  ORCHESTRATE_AUTO_START_CANCELLED_EVENT,
  ORCHESTRATE_LAUNCH_UPDATED_EVENT,
  type OrchestrateAutoStarter,
} from '../orchestrate-auto-start.js';

export interface OrchestrateLaunchRouteDeps extends Pick<RouteDeps, 'stmts'> {
  broadcast?: RouteDeps['broadcast'];
  findProject?: RouteDeps['findProject'];
  getOrchestrateLaunchStore: () => OrchestrateLaunchStore | null;
  getOrchestrateAutoStarter: () => OrchestrateAutoStarter | null;
}

const SessionIdParam = z.object({
  sessionId: z.string().openapi({ description: 'Orchestrate chat session id.' }),
});

const BUILD_MODES = ['manual', 'review', 'push', 'merge'] as const;

const OrchestrateLaunchSettingsSchema = registerComponent(
  'OrchestrateLaunchSettings',
  z
    .object({
      mode: z.enum(BUILD_MODES).openapi({ description: 'Default build for forward cards.' }),
      autoStart: z.boolean().openapi({
        description: 'Forward cards start on their own after a 30 second countdown.',
      }),
      configured: z
        .boolean()
        .openapi({ description: 'False until settings were saved for this chat.' }),
      revision: z.number().int().openapi({
        description:
          'Bumped on every save (0 before the first). Clients ignore a value older than one they already have.',
      }),
    })
    .openapi({ description: "An Orchestrate chat's launch settings." }),
);

const LaunchedForwardSchema = z.object({
  dispatchKey: z.string().openapi({ description: "The card's dispatch idempotency key." }),
  sessionId: z.string(),
  agentId: z.string(),
  name: z.string(),
  mode: z.string(),
});

const OrchestrateLaunchResponse = z.object({
  settings: OrchestrateLaunchSettingsSchema,
  launched: z.array(LaunchedForwardSchema).openapi({
    description: 'Forward cards in this chat that already started a session.',
  }),
  cancelled: z.array(z.string()).openapi({
    description: 'Dispatch keys of cards whose auto start was cancelled on any device.',
  }),
  dismissed: z.array(z.string()).openapi({
    description:
      'Dispatch keys of cards the person dismissed on any device. Clients hide these cards; a subset of cancelled.',
  }),
  pending: z
    .array(
      z.object({
        dispatchKey: z.string(),
        remainingMs: z.number().int(),
        waiting: z.string().optional().openapi({
          description:
            'Set when an earlier start was refused and the server is retrying, e.g. the epic has no free worker slot. remainingMs is then the next retry, not a start time.',
        }),
      }),
    )
    .openapi({
      description:
        'Cards the server will start on its own, with the time left before it does. An epic run reports 0 and starts immediately.',
    }),
  epicWorkerModes: z.record(z.string(), z.enum(BUILD_MODES)).nullable().openapi({
    description:
      "When this chat manages an epic: the level each of the epic's kanban cards starts its worker at, keyed by card id, from the card's phase (or the epic) Auto Merge setting and the project's auto-merge. Default build does not apply to these workers. Null for any other chat.",
  }),
  epicRunTarget: z
    .union([
      z.object({ kind: z.literal('cloud') }),
      z.object({ kind: z.literal('local') }),
      z.object({
        kind: z.literal('desktop'),
        machineId: z.string().nullable(),
        machineName: z.string().nullable(),
        userId: z.string().optional(),
        otherPerson: z.boolean().optional(),
      }),
    ])
    .nullable()
    .optional()
    .openapi({
      description:
        "When this chat manages an epic: where the epic's workers run (its run target), which every forward card for one of its cards follows. Absent for any other chat.",
    }),
});

export const UpdateOrchestrateLaunchBody = z
  .object({
    mode: z.enum(BUILD_MODES).optional(),
    autoStart: z.boolean().optional(),
  })
  .strict();

export const CancelOrchestrateAutoStartBody = z
  .object({
    messageId: z.union([z.string().min(1), z.number().int()]),
    forwardId: z.string().min(1).max(256),
    occurrence: z.number().int().min(0).max(1000),
    dismissed: z.boolean().optional().openapi({
      description:
        'True when the person dismissed the card, so every client hides it. Without it only the countdown stops and the card stays open.',
    }),
  })
  .strict();

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/orchestrate-launch',
  summary: 'Get Orchestrate launch settings',
  tags: ['Sessions'],
  request: { params: SessionIdParam },
  responses: {
    200: {
      description: 'Settings and the forward cards already started.',
      content: { 'application/json': { schema: OrchestrateLaunchResponse } },
    },
    404: { description: 'Session not found' },
  },
});

registerPath({
  method: 'put',
  path: '/api/sessions/{sessionId}/orchestrate-launch',
  summary: 'Update Orchestrate launch settings',
  description:
    'Saves Default build and Auto start and broadcasts `orchestrate_launch_updated` to open clients. With Auto start on, a chat that is running an epic starts each forward card posted from then on as soon as its turn ends (cards posted earlier are never started automatically); turning it off stops any start that has not fired.',
  tags: ['Sessions'],
  request: {
    params: SessionIdParam,
    body: { content: { 'application/json': { schema: UpdateOrchestrateLaunchBody } } },
  },
  responses: {
    200: {
      description: 'Saved settings.',
      content: {
        'application/json': {
          schema: z.object({
            settings: OrchestrateLaunchSettingsSchema,
          }),
        },
      },
    },
    400: { description: 'Invalid body' },
    404: { description: 'Session not found' },
  },
});

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/orchestrate-launch/cancel',
  summary: "Cancel a forward card's auto start",
  description:
    'Stops the server countdown for the card for good (a manual press still starts it) and broadcasts `orchestrate_auto_start_cancelled` so open clients update the card. With `dismissed: true` the card is also closed on every client and device. Works in any chat, not only Orchestrate.',
  tags: ['Sessions'],
  request: {
    params: SessionIdParam,
    body: { content: { 'application/json': { schema: CancelOrchestrateAutoStartBody } } },
  },
  responses: {
    200: {
      description: 'Cancelled.',
      content: { 'application/json': { schema: z.object({ dispatchKey: z.string() }) } },
    },
    400: { description: 'Invalid body' },
    404: { description: 'Session not found' },
  },
});

export default function createOrchestrateLaunchRoutes(deps: OrchestrateLaunchRouteDeps): Router {
  const { stmts, broadcast, findProject, getOrchestrateLaunchStore, getOrchestrateAutoStarter } =
    deps;
  const router = Router();

  /** The run target of the epic this chat manages; omitted when it manages none. */
  const epicRunTargetField = (sessionId: string) => {
    const epic = stmts.getEpicByManagerSession?.get(sessionId) as KanbanEpicRow | undefined;
    if (!epic) return {};
    const board = stmts.getKanbanBoardById?.get(epic.board_id) as
      | { project_id?: string | null }
      | undefined;
    const project = board?.project_id ? findProject?.(board.project_id) : null;
    if (isLocalOnlyProject(project)) {
      return { epicRunTarget: { kind: 'local' as const } };
    }
    const target = epicRunTarget(epic);
    return {
      epicRunTarget: target
        ? {
            kind: 'desktop' as const,
            machineId: target.machineId,
            machineName: target.machineName,
            // Whose machine it is, for the per-viewer machine redaction.
            userId: target.userId,
          }
        : { kind: 'cloud' as const },
    };
  };

  const requireContext = (
    req: Request,
    res: Response,
  ): { session: SessionRow; store: OrchestrateLaunchStore } | null => {
    const sessionId = req.params.sessionId as string;
    const session = userOwnsSession(req as AuthenticatedRequest, sessionId)
      ? (stmts.getSession.get(sessionId) as SessionRow | undefined)
      : undefined;
    if (!session || session.deleted_at) {
      res.status(404).json({ error: 'Session not found' });
      return null;
    }
    const store = getOrchestrateLaunchStore();
    if (!store) {
      res.status(503).json({ error: 'Orchestrate launch settings are not available' });
      return null;
    }
    return { session, store };
  };

  router.get('/api/sessions/:sessionId/orchestrate-launch', (req: Request, res: Response) => {
    const ctx = requireContext(req, res);
    if (!ctx) return;
    res.json({
      settings: ctx.store.getSettings(ctx.session.id),
      launched: ctx.store.listLaunched(ctx.session.id, ctx.session.owner_user_id ?? null),
      cancelled: ctx.store.listCancelled(ctx.session.id),
      dismissed: ctx.store.listDismissed(ctx.session.id),
      pending: getOrchestrateAutoStarter()?.pendingCountdowns(ctx.session.id) ?? [],
      epicWorkerModes: epicWorkerLevelsForManager(stmts, ctx.session.id, findProject),
      ...epicRunTargetField(ctx.session.id),
    });
  });

  router.put('/api/sessions/:sessionId/orchestrate-launch', (req: Request, res: Response) => {
    const ctx = requireContext(req, res);
    if (!ctx) return;
    const parsed = UpdateOrchestrateLaunchBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid settings', issues: parsed.error.issues });
      return;
    }
    const settings = ctx.store.setSettings(ctx.session.id, parsed.data);
    const starter = getOrchestrateAutoStarter();
    if (settings.autoStart) starter?.noteTurnEnded(ctx.session.id);
    else starter?.stopSession(ctx.session.id);
    // Other open clients show the change.
    broadcast?.({
      type: ORCHESTRATE_LAUNCH_UPDATED_EVENT,
      sessionId: ctx.session.id,
      ownerUserId: ctx.session.owner_user_id ?? null,
      settings,
    });
    res.json({ settings });
  });

  router.post(
    '/api/sessions/:sessionId/orchestrate-launch/cancel',
    (req: Request, res: Response) => {
      const ctx = requireContext(req, res);
      if (!ctx) return;
      const parsed = CancelOrchestrateAutoStartBody.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid card', issues: parsed.error.issues });
        return;
      }
      const { dismissed, ...card } = parsed.data;
      const dispatchKey = sessionForwardDispatchKey({ sessionId: ctx.session.id, ...card });
      if (!dispatchKey) {
        res.status(400).json({ error: 'Invalid card' });
        return;
      }
      const starter = getOrchestrateAutoStarter();
      if (starter) starter.cancel(dispatchKey, { dismissed });
      else ctx.store.cancel(dispatchKey, { dismissed });
      broadcast?.({
        type: ORCHESTRATE_AUTO_START_CANCELLED_EVENT,
        sessionId: ctx.session.id,
        ownerUserId: ctx.session.owner_user_id ?? null,
        dispatchKey,
        ...(dismissed ? { dismissed: true } : {}),
      });
      res.json({ dispatchKey });
    },
  );

  return router;
}
