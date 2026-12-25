/**
 * QA readiness check (`/api/projects/:projectId/qa/readiness`): start, cancel
 * and read it. The check itself is `qa-readiness.ts`.
 *
 * Access is that of starting a QA run: the project visibility gate mounted on
 * `/api/projects/:projectId`, agents included. Naming a session also needs the
 * caller to own it, because the check reads its worktree.
 */
import { Router, type Request } from 'express';
import {
  ArtifactStoreUnavailableError,
  getArtifactStoreForLocation,
} from '../artifacts/artifact-store.js';
import type { AuthenticatedRequest } from '../auth.js';
import { currentDbHandle } from '../db.js';
import { defaultBranchCommit } from '../finalize/qa-setup.js';
import {
  cancelQaReadinessCheck,
  findQaReadinessScreenshot,
  loadQaReadiness,
  startQaReadinessCheck,
  type QaReadinessDeps,
  type QaReadinessSeams,
} from '../qa-readiness.js';
import { stopWaitingForReadiness, waitForReadiness } from '../qa-readiness-wake.js';
import { isAgentCaller } from './approvals.js';
import { resolveOwnerUserId } from '../session-ownership.js';
import type { ArtifactRow, SessionRow } from '../types.js';
import {
  Refusal,
  callingSessionId,
  loadProjectSession,
  projectHandler,
  sessionCommit,
} from './qa-route-helpers.js';
import { QaReadinessQuerySchema, StartQaReadinessRequestSchema } from './qa-readiness.openapi.js';

const BASE = '/api/projects/:projectId/qa/readiness';

/** The session's own agent is asking, not its person in the app. */
function isAgentOf(req: Request, session: SessionRow): boolean {
  return isAgentCaller(req) && callingSessionId(req) === session.id;
}

export default function createQaReadinessRoutes(
  deps: QaReadinessDeps,
  seams: Partial<QaReadinessSeams> = {},
): Router {
  const router = Router();
  const handle = projectHandler(deps, 'qa-readiness');

  router.get(
    BASE,
    handle(async (req, res, project) => {
      const org = currentDbHandle();
      const query = QaReadinessQuerySchema.safeParse(req.query);
      if (!query.success) throw new Refusal(400, 'invalid_query', 'sessionId must be one id.');
      const { sessionId } = query.data;
      if (!sessionId) return res.json(await loadQaReadiness(org, project));
      const session = loadProjectSession(req, project, sessionId);
      // Its last result stays readable without a worktree.
      const commit = await sessionCommit(session).catch(() => null);
      const state = await loadQaReadiness(org, project, { id: session.id, commit });
      if (!state.running && isAgentOf(req, session)) stopWaitingForReadiness(session.id);
      return res.json(state);
    }),
  );

  router.post(
    BASE,
    handle(async (req, res, project) => {
      const org = currentDbHandle();
      const body = StartQaReadinessRequestSchema.safeParse(req.body ?? {});
      if (!body.success) {
        throw new Refusal(400, 'invalid_body', body.error.issues[0]?.message ?? 'Invalid body');
      }
      const { sessionId } = body.data;
      const session = sessionId ? loadProjectSession(req, project, sessionId) : null;
      const commit = session ? await sessionCommit(session) : await defaultBranchCommit(project);
      if (!commit) {
        throw new Refusal(
          409,
          'no_commit',
          'The default branch of this project could not be read, so there is nothing to check.',
        );
      }
      const started = startQaReadinessCheck(
        deps,
        {
          org,
          project,
          commit,
          sessionId: session?.id ?? null,
          ownerUserId:
            resolveOwnerUserId(req as AuthenticatedRequest) ?? session?.owner_user_id ?? null,
        },
        seams,
      );
      const wakesSession = !!session && isAgentOf(req, session);
      if (wakesSession) waitForReadiness(session.id, started.check.id);
      return res.status(started.joined ? 200 : 202).json({ ...started, wakesSession });
    }),
  );

  router.post(
    `${BASE}/cancel`,
    handle(async (_req, res, project) =>
      res.json({ cancelled: await cancelQaReadinessCheck(currentDbHandle(), project.id) }),
    ),
  );

  router.get(
    `${BASE}/:checkId/screenshots/:artifactId`,
    handle(async (req, res, project) => {
      const org = currentDbHandle();
      const { checkId, artifactId } = req.params as Record<string, string>;
      const id = findQaReadinessScreenshot(org, project.id, checkId, artifactId);
      const row = id ? (org.stmts.getArtifact.get(id) as ArtifactRow | undefined) : undefined;
      // The QA agent uploaded it, so its type is checked before it is served.
      if (!row || !/^image\/(png|jpeg|webp|gif)$/.test(row.content_type)) {
        throw new Refusal(404, 'no_screenshot', 'Screenshot not found.');
      }
      try {
        const image = await getArtifactStoreForLocation(row, deps.config).getBuffer(
          row.storage_key,
        );
        res.setHeader('Content-Type', row.content_type);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(image);
      } catch (err) {
        if (err instanceof ArtifactStoreUnavailableError) {
          throw new Refusal(503, 'store_unavailable', err.message);
        }
        throw err;
      }
    }),
  );

  return router;
}
