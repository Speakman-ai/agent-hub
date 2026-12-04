/**
 * A person's reply to one reviewer finding, sent from the Code mode editor.
 * The reply is stored against the finding and comes back in the session's
 * ship state (`GET /api/sessions/:sessionId/finalize-ship-state`).
 */
import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { getDb } from '../db.js';
import { userOwnsSession } from '../session-ownership.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  FINDING_REPLY_BODY_LIMIT,
  FINDING_REPLY_KINDS,
  findFindingRun,
  recordFindingReply,
  replyAuthorName,
} from '../finalize/finding-replies.js';
import { ShipStateFindingReplySchema } from './finalize.openapi.js';

const FindingReplyRequest = registerComponent(
  'FinalizeFindingReplyRequest',
  z
    .object({
      body: z.string().trim().min(1).max(FINDING_REPLY_BODY_LIMIT).openapi({
        description: 'The reply. For a dispute, the reason the finding is wrong.',
      }),
      kind: z.enum(FINDING_REPLY_KINDS).default('reply').openapi({
        description:
          '`dispute` marks the reply as disputing the finding. It is recorded only; the reviewer weighs a dispute when the session agent raises it in its fix turn.',
      }),
    })
    .openapi({ description: 'A reply to one reviewer finding.' }),
);

const FindingReplyResponse = registerComponent(
  'FinalizeFindingReplyResponse',
  z.object({ reply: ShipStateFindingReplySchema }),
);

const FindingReplyError = registerComponent(
  'FinalizeFindingReplyError',
  z.object({ error: z.string(), message: z.string() }),
);

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/finalize-findings/{findingId}/replies',
  tags: ['Finalize'],
  summary: 'Reply to a reviewer finding',
  description:
    "Records a reply from the session owner on one finding of the session's Finalize review. `findingId` is the finding id the ship state reports.",
  request: {
    params: z.object({ sessionId: z.string(), findingId: z.string() }),
    body: { content: json(FindingReplyRequest) },
  },
  responses: {
    201: { description: 'Reply recorded.', content: json(FindingReplyResponse) },
    400: { description: 'Invalid body.', content: json(FindingReplyError) },
    404: {
      description: 'Session not found, not owned by the caller, or it has no such finding.',
      content: json(FindingReplyError),
    },
  },
});

export default function createFinalizeFindingReplyRoutes(): Router {
  const router = Router();

  router.post(
    '/api/sessions/:sessionId/finalize-findings/:findingId/replies',
    (req: Request, res: Response) => {
      const sessionId = req.params.sessionId as string;
      const findingId = req.params.findingId as string;
      const authReq = req as AuthenticatedRequest;
      if (!userOwnsSession(authReq, sessionId)) {
        return res.status(404).json({ error: 'not_found', message: 'Session not found.' });
      }
      const parsed = FindingReplyRequest.safeParse(req.body ?? {});
      if (!parsed.success) {
        const message = parsed.error.issues.some((i) => i.path[0] === 'body')
          ? `The reply must be 1 to ${FINDING_REPLY_BODY_LIMIT} characters.`
          : parsed.error.message;
        return res.status(400).json({ error: 'invalid_body', message });
      }
      const db = getDb();
      const runId = findFindingRun(db, sessionId, findingId);
      if (!runId) {
        return res.status(404).json({
          error: 'finding_not_found',
          message: 'This review finding is no longer on the Hub.',
        });
      }
      const reply = recordFindingReply(db, {
        sessionId,
        runId,
        findingId,
        kind: parsed.data.kind,
        body: parsed.data.body,
        authorUserId: authReq.authUserId ?? null,
        authorName: replyAuthorName(db, authReq.authUserId),
      });
      return res.status(201).json({
        reply: {
          id: reply.id,
          kind: reply.kind,
          body: reply.body,
          author: reply.author,
          createdAt: reply.createdAt,
        },
      });
    },
  );

  return router;
}
