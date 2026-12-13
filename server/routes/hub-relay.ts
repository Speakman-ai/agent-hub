/**
 * Hub relay routes, called by a hub channel's assistant (`relay.sh`):
 *
 * POST /api/me/relay/sessions — start a consult session on a project agent.
 * POST /api/me/relay/sessions/:sessionId/messages — follow up on a relayed session.
 *
 * Both run as the hub session's owner. A session reports back to the channel
 * that started it, and only that channel may send it follow-ups.
 * Build sessions are refused here: they start from a forward card the person taps.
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
import { sendHubRelayMessage, startHubRelayConsult } from '../hub-relay.js';

const HubRelayStartRequest = registerComponent(
  'HubRelayStartRequest',
  z
    .object({
      projectId: z.string().min(1),
      agentId: z.string().min(1).optional().openapi({
        description:
          "Project agent to consult. Defaults to the project's first agent that can host a session.",
      }),
      prompt: z.string().trim().min(1).max(50_000).openapi({
        description: 'First message sent to the consult session.',
      }),
      name: z.string().trim().min(1).max(120).optional(),
      mode: z.string().optional().openapi({
        description:
          'Only `consult` is accepted. A build level (`manual`/`review`/`push`/`merge`) is refused with 409 `confirm_required`: it needs the person to tap Start on a forward card.',
      }),
    })
    .openapi({ description: 'Start a read-only consult session for a hub channel.' }),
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
  summary: 'Start a consult session from a hub channel',
  description:
    "Starts a read-only consult session on a project agent as the caller, without a confirm tap. The calling hub channel's session goes in `X-Agent-Hub-Session-Id`; each turn the new session ends is reported back to that channel as a wake turn.",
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
        'A build level was asked for (`confirm_required`): emit a forward card for the person to tap instead.',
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

function callingSessionId(req: Request): string | null {
  return (
    (req as AuthenticatedRequest).authSpawnSessionId?.trim() ||
    req.get('X-Agent-Hub-Session-Id')?.trim() ||
    null
  );
}

export default function createHubRelayRoutes(
  deps: Pick<RouteDeps, 'findProject' | 'findAgent' | 'stmts'>,
): Router {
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

  return router;
}
