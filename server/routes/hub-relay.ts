/**
 * Hub relay routes, called by a hub channel's assistant (`relay.sh`):
 *
 * POST /api/me/relay/sessions — start a consult or build session on a project agent.
 * POST /api/me/relay/sessions/:sessionId/messages — follow up on a relayed session.
 * POST /api/me/relay/background — offload a task to a background run of the channel.
 *
 * All run as the hub session's owner. A session reports back to the channel
 * that started it, and only that channel may send it follow-ups.
 * Push and Auto Merge sessions are refused here: they start from a forward
 * card the person taps.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import type { RouteDeps } from '../types.js';
import { canViewProject } from '../project-visibility.js';
import { resolveVisibilityCaller } from '../project-visibility-middleware.js';
import { resolveGoogleConnectionUserId } from '../google-connection-user.js';
import { isInternalSystemProject } from '../../shared/utils/hub.js';
import { HUB_RELAY_LIMITS } from '../../shared/utils/hubRelay.js';
import appConfig from '../config.js';
import { ownedChannelOfSession } from '../hub-relay-store.js';
import {
  buildBackgroundTaskPrompt,
  startBackgroundRun,
  type BackgroundRunStart,
} from '../hub-background-run.js';
import { failBackgroundRun, sendHubRelayMessage, startHubRelayConsult } from '../hub-relay.js';

const HubRelayStartRequest = registerComponent(
  'HubRelayStartRequest',
  z
    .object({
      projectId: z.string().min(1),
      agentId: z.string().min(1).optional().openapi({
        description:
          "Project agent to start the session on. Defaults to the project's first agent that can host a session.",
      }),
      prompt: z.string().trim().min(1).max(50_000).openapi({
        description: 'First message sent to the session.',
      }),
      name: z.string().trim().min(1).max(120).optional(),
      mode: z.string().optional().openapi({
        description:
          '`consult` (default, read-only), `manual` (Build) or `review` (Build and Review). `push` and `merge` are refused with 409 `confirm_required`: they need the person to tap Start on a forward card.',
      }),
    })
    .openapi({ description: 'Start a consult or build session for a hub channel.' }),
);

const HubRelayBackgroundRequest = registerComponent(
  'HubRelayBackgroundRequest',
  z.object({
    name: z.string().trim().min(1).max(120).openapi({ description: 'Short title of the task.' }),
    task: z.string().trim().min(1).max(HUB_RELAY_LIMITS.messageChars).openapi({
      description: 'What the person asked for, with the context the run needs.',
    }),
  }),
);

const HubRelayBackgroundResponse = registerComponent(
  'HubRelayBackgroundResponse',
  z.object({ sessionId: z.string(), channelId: z.string(), name: z.string() }),
);

const HubRelayStartResponse = registerComponent(
  'HubRelayStartResponse',
  z.object({
    sessionId: z.string(),
    agentId: z.string(),
    projectId: z.string(),
    name: z.string(),
    mode: z.string(),
    skippedSkills: z.array(z.string()),
    ref: z.string().openapi({ description: 'Chat ref token linking the session.' }),
    channelId: z.string().openapi({ description: 'The channel its results report back to.' }),
  }),
);

const HubRelayMessageRequest = registerComponent(
  'HubRelayMessageRequest',
  z.object({ content: z.string().trim().min(1).max(HUB_RELAY_LIMITS.messageChars) }),
);

const HubRelayMessageResponse = registerComponent(
  'HubRelayMessageResponse',
  z.object({ ok: z.literal(true), sessionId: z.string(), channelId: z.string() }),
);

const HubRelayError = registerComponent(
  'HubRelayError',
  z.object({ error: z.string(), code: z.string().optional() }),
);

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });

registerPath({
  method: 'post',
  path: '/api/me/relay/sessions',
  tags: ['Hub'],
  summary: 'Start a consult or build session from a hub channel',
  description:
    "Starts a session on a project agent as the caller, without a confirm tap: a read-only consult, or a build at `manual` or `review`. It is an ordinary project session, listed in that project. The calling session goes in `X-Agent-Hub-Session-Id` (a hub channel's session, or a background run of one); each turn the new session ends is reported back to that channel as a wake turn.",
  request: { body: { content: json(HubRelayStartRequest) } },
  responses: {
    201: { description: 'Session started.', content: json(HubRelayStartResponse) },
    400: { description: 'Invalid body or missing calling session.', content: json(HubRelayError) },
    401: { description: 'No user identity.', content: json(HubRelayError) },
    403: {
      description: 'The calling session is not a hub channel the caller owns.',
      content: json(HubRelayError),
    },
    404: { description: 'Project not found or not visible.', content: json(HubRelayError) },
    409: {
      description:
        'Push or Auto Merge was asked for (`confirm_required`): emit a forward card for the person to tap instead.',
      content: json(HubRelayError),
    },
    503: { description: 'Relay or dispatch not ready.', content: json(HubRelayError) },
  },
});

registerPath({
  method: 'post',
  path: '/api/me/relay/sessions/{sessionId}/messages',
  tags: ['Hub'],
  summary: 'Send a follow-up to a relayed session',
  description:
    'Sends a message to a session started from the calling hub channel (by the relay or a tapped forward card). Its answer reports back to that channel; a session started from another channel is refused.',
  request: {
    params: z.object({ sessionId: z.string() }),
    body: { content: json(HubRelayMessageRequest) },
  },
  responses: {
    200: {
      description: 'Message stored, as a new turn or queued.',
      content: json(HubRelayMessageResponse),
    },
    400: { description: 'Invalid body or missing calling session.', content: json(HubRelayError) },
    401: { description: 'No user identity.', content: json(HubRelayError) },
    403: {
      description:
        'The session belongs to another user (`not_session_owner`), its project is no longer visible to the caller (`project_forbidden`), was not started from a hub channel (`not_relayed`), reports to another channel of the caller (`other_channel`), or the calling session is not a hub channel the caller owns.',
      content: json(HubRelayError),
    },
    404: { description: 'Session not found.', content: json(HubRelayError) },
    409: { description: 'The session refused the turn.', content: json(HubRelayError) },
    500: { description: 'The turn could not start.', content: json(HubRelayError) },
  },
});

registerPath({
  method: 'post',
  path: '/api/me/relay/background',
  tags: ['Hub'],
  summary: 'Offload a task to a background run of a hub channel',
  description:
    'Starts a background run for the calling hub channel (`X-Agent-Hub-Session-Id`): a hidden Server Agent session that does the task out of sight, launching or messaging project sessions through the relay where needed. Its closing summary comes back to the channel as a wake turn, and the run closes itself once that is queued unless it is waiting on the person.',
  request: { body: { content: json(HubRelayBackgroundRequest) } },
  responses: {
    201: { description: 'Run started.', content: json(HubRelayBackgroundResponse) },
    400: { description: 'Invalid body or missing calling session.', content: json(HubRelayError) },
    401: { description: 'No user identity.', content: json(HubRelayError) },
    403: {
      description: 'The calling session is not a hub channel the caller owns.',
      content: json(HubRelayError),
    },
    502: { description: 'The run could not start.', content: json(HubRelayError) },
  },
});

function callingSessionId(req: Request): string | null {
  return (
    (req as AuthenticatedRequest).authSpawnSessionId?.trim() ||
    req.get('X-Agent-Hub-Session-Id')?.trim() ||
    null
  );
}

/** How long the background route waits for a run's turn to fail before answering. */
export const BACKGROUND_START_GRACE_MS = 1_500;

export default function createHubRelayRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'findAgent' | 'stmts'> &
    Partial<Pick<RouteDeps, 'broadcast' | 'handleChat' | 'config'>>,
  opts: { backgroundStartGraceMs?: number } = {},
): Router {
  const backgroundStartGraceMs = opts.backgroundStartGraceMs ?? BACKGROUND_START_GRACE_MS;
  const router = Router();

  router.post('/api/me/relay/sessions', (req: Request, res: Response) => {
    const parsed = HubRelayStartRequest.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid request',
        code: 'invalid_request',
      });
      return;
    }
    const ownerUserId = resolveGoogleConnectionUserId(req, { getSession: deps.stmts.getSession });
    if (!ownerUserId) {
      res.status(401).json({ error: 'Authentication required', code: 'authentication_required' });
      return;
    }
    const project = deps.findProject(parsed.data.projectId);
    if (
      !project ||
      isInternalSystemProject(project) ||
      !canViewProject(project, resolveVisibilityCaller(req))
    ) {
      res.status(404).json({ error: 'Project not found', code: 'project_not_found' });
      return;
    }
    const outcome = startHubRelayConsult({
      project,
      ownerUserId,
      callingSessionId: callingSessionId(req),
      prompt: parsed.data.prompt,
      agentId: parsed.data.agentId,
      name: parsed.data.name,
      mode: parsed.data.mode,
    });
    res.status(outcome.status).json(outcome.body);
  });

  router.post('/api/me/relay/sessions/:sessionId/messages', async (req: Request, res: Response) => {
    const parsed = HubRelayMessageRequest.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid request',
        code: 'invalid_request',
      });
      return;
    }
    const ownerUserId = resolveGoogleConnectionUserId(req, { getSession: deps.stmts.getSession });
    if (!ownerUserId) {
      res.status(401).json({ error: 'Authentication required', code: 'authentication_required' });
      return;
    }
    const caller = resolveVisibilityCaller(req);
    const outcome = await sendHubRelayMessage({
      ownerUserId,
      projectOfAgent: (agentId) => deps.findAgent(agentId)?.project ?? null,
      canUseProject: (project) =>
        !isInternalSystemProject(project) && canViewProject(project, caller),
      callingSessionId: callingSessionId(req),
      targetSessionId: String(req.params.sessionId),
      content: parsed.data.content,
    });
    res.status(outcome.status).json(outcome.body);
  });

  router.post('/api/me/relay/background', async (req: Request, res: Response) => {
    const parsed = HubRelayBackgroundRequest.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid request',
        code: 'invalid_request',
      });
      return;
    }
    const ownerUserId = resolveGoogleConnectionUserId(req, { getSession: deps.stmts.getSession });
    if (!ownerUserId) {
      res.status(401).json({ error: 'Authentication required', code: 'authentication_required' });
      return;
    }
    const calling = callingSessionId(req);
    if (!calling) {
      res.status(400).json({
        error: "Send the hub channel's session id in X-Agent-Hub-Session-Id.",
        code: 'calling_session_required',
      });
      return;
    }
    // Only the channel itself offloads work: a background run cannot start another.
    const channel = ownedChannelOfSession(calling, ownerUserId);
    if (!channel) {
      res.status(403).json({
        error: 'Only a hub channel session can start a background run.',
        code: 'not_hub_channel',
      });
      return;
    }
    if (!deps.handleChat || !deps.broadcast) {
      res.status(503).json({ error: 'Hub relay is not ready.', code: 'relay_not_ready' });
      return;
    }
    let run: BackgroundRunStart;
    try {
      run = startBackgroundRun(
        {
          stmts: deps.stmts,
          broadcast: deps.broadcast,
          handleChat: deps.handleChat,
          config: deps.config ?? appConfig,
        },
        {
          userId: ownerUserId,
          channelSessionId: calling,
          name: parsed.data.name,
          prompt: buildBackgroundTaskPrompt(parsed.data.task),
        },
      );
    } catch (err) {
      res.status(502).json({
        error: `Could not start the background run: ${(err as Error).message}`,
        code: 'background_start_failed',
      });
      return;
    }
    // The turn can run for minutes, so the route waits only a short grace
    // period. A start that fails inside it is reported to the caller, which is
    // the channel's own assistant; one that fails later is reported to the
    // channel. Either way the run is closed so no chip is left behind.
    let failure: Error | null = null;
    const tracked = run.turn.then(
      () => undefined,
      (err: unknown) => {
        failure = err instanceof Error ? err : new Error(String(err));
      },
    );
    await Promise.race([tracked, new Promise((r) => setTimeout(r, backgroundStartGraceMs))]);
    const early = failure as Error | null;
    if (early) {
      failBackgroundRun(run.sessionId, early.message, { report: false });
      res.status(502).json({
        error: `Could not start the background run: ${early.message}`,
        code: 'background_start_failed',
      });
      return;
    }
    void tracked.then(() => {
      const late = failure as Error | null;
      if (late) failBackgroundRun(run.sessionId, late.message, { report: true });
    });
    res
      .status(201)
      .json({ sessionId: run.sessionId, channelId: channel.id, name: parsed.data.name });
  });

  return router;
}
