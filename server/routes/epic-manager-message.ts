/**
 * An epic manager session sends a message into one of its worker sessions.
 */
import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { userOwnsSession } from '../session-ownership.js';
import { readSessionIdHeader, isSingleSessionId } from '../kanban-caller-session.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  EPIC_MANAGER_MESSAGE_LIMIT,
  sendEpicManagerMessage,
} from '../epic-manager-worker-message.js';
import type { RouteDeps } from '../types.js';

const EpicManagerMessageRequest = registerComponent(
  'EpicManagerMessageRequest',
  z
    .object({
      content: z.string().min(1).max(EPIC_MANAGER_MESSAGE_LIMIT).openapi({
        description: 'What the worker should read, as a chat message.',
      }),
    })
    .openapi({ description: 'A message from an epic manager to one of its workers.' }),
);

const EpicManagerMessageResponse = registerComponent(
  'EpicManagerMessageResponse',
  z.object({ ok: z.literal(true), sessionId: z.string(), epicId: z.string() }),
);

const EpicManagerMessageError = registerComponent(
  'EpicManagerMessageError',
  z.object({ error: z.string(), message: z.string() }),
);

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/epic-manager-message',
  tags: ['Sessions'],
  summary: 'Send a message from an epic manager to one of its worker sessions',
  description:
    "Starts a turn in the worker session with the message, or queues it while the worker is busy. The caller must name the epic's manager session in `X-Agent-Hub-Session-Id` and own it. The worker's card must belong to that manager's epic; the epic may be running or paused.",
  request: {
    params: z.object({ sessionId: z.string() }),
    body: { content: json(EpicManagerMessageRequest) },
  },
  responses: {
    200: {
      description: 'Message stored in the worker, as a new turn or queued.',
      content: json(EpicManagerMessageResponse),
    },
    400: {
      description: 'Invalid body, or no single calling session header.',
      content: json(EpicManagerMessageError),
    },
    403: {
      description:
        "The caller does not own the calling session, or it is not the manager of the worker's epic.",
      content: json(EpicManagerMessageError),
    },
    404: { description: 'Worker session not found.', content: json(EpicManagerMessageError) },
    409: {
      description:
        'The worker refused the turn (machine offline or full, queue full, or project admission refused); nothing was sent or queued.',
      content: json(EpicManagerMessageError),
    },
    500: {
      description: 'The worker turn could not start.',
      content: json(EpicManagerMessageError),
    },
  },
});

export default function createEpicManagerMessageRoutes(deps: RouteDeps): Router {
  const router = Router();

  router.post(
    '/api/sessions/:sessionId/epic-manager-message',
    async (req: Request, res: Response) => {
      const parsed = EpicManagerMessageRequest.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
      }
      const header = readSessionIdHeader(req);
      if (!header || !isSingleSessionId(header)) {
        return res.status(400).json({
          error: 'invalid_session_header',
          message: "Send the epic manager's session id in X-Agent-Hub-Session-Id.",
        });
      }
      if (!userOwnsSession(req as AuthenticatedRequest, header)) {
        return res
          .status(403)
          .json({ error: 'not_session_owner', message: 'You do not own the calling session.' });
      }
      const result = await sendEpicManagerMessage(
        {
          stmts: deps.stmts,
          dispatchChat: (msg) =>
            deps.handleChat(null, msg as unknown as Parameters<RouteDeps['handleChat']>[1]),
        },
        {
          workerSessionId: req.params.sessionId as string,
          callerSessionId: header,
          content: parsed.data.content,
        },
      );
      return res.status(result.status).json(result.body);
    },
  );

  return router;
}
