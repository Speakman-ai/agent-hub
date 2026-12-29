/**
 * The runs a passed Finalize run waited behind, named for the person asking.
 *
 * The timeline entry holds only run ids, because the runs ahead belong to other
 * sessions and not everyone who reads this one may read those.
 */
import { Router, type Request, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { getDb } from '../db.js';
import { userCanReadSession } from '../session-ownership.js';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import {
  parseFinalizeLandingWaitMetadata,
  type LandingWaitRuns,
} from '../../shared/utils/finalizeTimeline.js';

const LandingWaitResponse = registerComponent(
  'FinalizeLandingWaitRuns',
  z.object({
    runs: z.array(
      z.object({
        name: z.string(),
        session: z
          .object({ id: z.string(), agentId: z.string() })
          .nullable()
          .openapi({ description: 'Null when the session is archived.' }),
      }),
    ),
    hidden: z.number().int().openapi({
      description: 'Runs the caller may not see, or that are no longer on record.',
    }),
  }),
);
const ErrorResponse = z.object({ error: z.string() });

registerPath({
  method: 'get',
  path: '/api/sessions/{sessionId}/finalize/landing-waits/{messageId}',
  tags: ['Finalize'],
  summary: 'Name the runs a passed run waits behind',
  description:
    'Reads a `finalize_landing_wait` timeline message of the session and names the sessions of the runs that were ahead when the wait started, in landing order. Sessions the caller may not read are only counted in `hidden`.',
  request: { params: z.object({ sessionId: z.string(), messageId: z.string() }) },
  responses: {
    200: {
      description: 'The runs ahead.',
      content: { 'application/json': { schema: LandingWaitResponse } },
    },
    404: {
      description: 'Session not found or not readable, or not such a message.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

export default function createFinalizeLandingWaitRoutes(): Router {
  const router = Router();

  router.get(
    '/api/sessions/:sessionId/finalize/landing-waits/:messageId',
    (req: Request, res: Response) => {
      const sessionId = String(req.params.sessionId);
      const db = getDb();
      const message = userCanReadSession(req as AuthenticatedRequest, sessionId)
        ? (db
            .prepare('SELECT metadata FROM messages WHERE id = ? AND session_id = ?')
            .get(String(req.params.messageId), sessionId) as
            | { metadata: string | null }
            | undefined)
        : undefined;
      const wait = parseFinalizeLandingWaitMetadata(message?.metadata);
      if (!wait) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      const sessionOfRun = db.prepare(
        `SELECT s.id, s.name, s.agent_id, s.deleted_at
           FROM finalize_runs f JOIN sessions s ON s.id = f.session_id
          WHERE f.id = ?`,
      );
      const body: LandingWaitRuns = { runs: [], hidden: 0 };
      for (const runId of wait.aheadRunIds) {
        const session = sessionOfRun.get(runId) as
          | { id: string; name: string | null; agent_id: string; deleted_at: string | null }
          | undefined;
        if (!session || !userCanReadSession(req as AuthenticatedRequest, session.id)) {
          body.hidden += 1;
          continue;
        }
        body.runs.push({
          name: session.name || 'Untitled session',
          session: session.deleted_at ? null : { id: session.id, agentId: session.agent_id },
        });
      }
      res.json(body);
    },
  );

  return router;
}
