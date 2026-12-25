/**
 * QA readiness check (`/api/projects/:projectId/qa/readiness`): start, cancel
 * and read it. The check itself is `qa-readiness.ts`.
 *
 * Access is that of starting a QA run: the project visibility gate mounted on
 * `/api/projects/:projectId`, agents included. Naming a session also needs the
 * caller to own it, because the check reads its worktree.
 */
import { Router, type Request, type Response } from 'express';
import {
  ArtifactStoreUnavailableError,
  getArtifactStoreForLocation,
} from '../artifacts/artifact-store.js';
import type { AuthenticatedRequest } from '../auth.js';
import { currentDbHandle } from '../db.js';
import { worktreeGitRunner } from '../finalize/base-drift.js';
import { defaultBranchCommit, type QaSetupCommit } from '../finalize/qa-setup.js';
import {
  cancelQaReadinessCheck,
  findQaReadinessScreenshot,
  loadQaReadiness,
  startQaReadinessCheck,
  type QaReadinessDeps,
  type QaReadinessSeams,
} from '../qa-readiness.js';
import { resolveOwnerUserId, userOwnsSession } from '../session-ownership.js';
import { sessionWorktreeIoFor } from '../session-worktree-io.js';
import type { ArtifactRow, Project, SessionRow } from '../types.js';
import { QaReadinessQuerySchema, StartQaReadinessRequestSchema } from './qa-readiness.openapi.js';

const BASE = '/api/projects/:projectId/qa/readiness';

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The commit the session's worktree has checked out. Uncommitted edits do not count. */
async function sessionCommit(session: SessionRow): Promise<QaSetupCommit> {
  try {
    if (!session.worktree_path) throw new Error('the session has no worktree');
    const { hostPath: path } = await sessionWorktreeIoFor(session.id, session.worktree_path);
    const git = worktreeGitRunner(path);
    const headSha = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    return { repoPath: path, branch: session.worktree_branch || null, headSha };
  } catch (err) {
    console.warn(`[qa-readiness] no commit in session ${session.id}:`, (err as Error).message);
    throw new Refusal(409, 'no_commit', 'This session has no worktree with a commit to check.');
  }
}

export default function createQaReadinessRoutes(
  deps: QaReadinessDeps,
  seams: Partial<QaReadinessSeams> = {},
): Router {
  const router = Router();

  const handle =
    (fn: (req: Request, res: Response, project: Project) => Promise<unknown>) =>
    async (req: Request, res: Response): Promise<void> => {
      const project = deps.findProject(req.params.projectId as string);
      if (!project) return void res.status(404).json({ error: 'Project not found' });
      try {
        await fn(req, res, project);
      } catch (err) {
        if (err instanceof Refusal) {
          return void res.status(err.status).json({ error: err.message, code: err.code });
        }
        console.error(`[qa-readiness] ${req.method} for project=${project.id} failed:`, err);
        if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
      }
    };

  /** A live session of this project that the caller owns. */
  const loadSession = (req: Request, project: Project, sessionId: string): SessionRow => {
    const session = userOwnsSession(req as AuthenticatedRequest, sessionId)
      ? (currentDbHandle().stmts.getSession.get(sessionId) as SessionRow | undefined)
      : undefined;
    if (!session || session.deleted_at || !project.agents.some((a) => a.id === session.agent_id)) {
      throw new Refusal(404, 'no_session', 'Session not found in this project.');
    }
    return session;
  };

  router.get(
    BASE,
    handle(async (req, res, project) => {
      const org = currentDbHandle();
      const query = QaReadinessQuerySchema.safeParse(req.query);
      if (!query.success) throw new Refusal(400, 'invalid_query', 'sessionId must be one id.');
      const { sessionId } = query.data;
      if (!sessionId) return res.json(await loadQaReadiness(org, project));
      const session = loadSession(req, project, sessionId);
      // Its last result stays readable without a worktree.
      const commit = await sessionCommit(session).catch(() => null);
      return res.json(await loadQaReadiness(org, project, { id: session.id, commit }));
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
      const session = sessionId ? loadSession(req, project, sessionId) : null;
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
      return res.status(started.joined ? 200 : 202).json(started);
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
