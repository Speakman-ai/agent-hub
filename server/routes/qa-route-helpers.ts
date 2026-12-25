/**
 * What the QA readiness and QA setup routes share: refusals with a stable code,
 * and the session whose commit they work on.
 */
import type { Request, Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { currentDbHandle } from '../db.js';
import { worktreeGitRunner } from '../finalize/base-drift.js';
import type { QaSetupCommit } from '../finalize/qa-setup.js';
import { readSessionIdHeader } from '../kanban-caller-session.js';
import { userOwnsSession } from '../session-ownership.js';
import { sessionWorktreeIoFor } from '../session-worktree-io.js';
import type { Project, RouteDeps, SessionRow } from '../types.js';

export class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** More fields for the answer. */
    readonly details: object = {},
  ) {
    super(message);
  }
}

/** Answers for a missing project and for whatever the handler throws. */
export function projectHandler(deps: Pick<RouteDeps, 'findProject'>, label: string) {
  return (fn: (req: Request, res: Response, project: Project) => Promise<unknown>) =>
    async (req: Request, res: Response): Promise<void> => {
      const project = deps.findProject(req.params.projectId as string);
      if (!project) return void res.status(404).json({ error: 'Project not found' });
      try {
        await fn(req, res, project);
      } catch (err) {
        if (err instanceof Refusal) {
          const { status, code, message, details } = err;
          return void res.status(status).json({ ...details, error: message, code });
        }
        console.error(`[${label}] ${req.method} for project=${project.id} failed:`, err);
        if (!res.headersSent) res.status(500).json({ error: 'Internal error' });
      }
    };
}

/** The commit the session's worktree has checked out. Uncommitted edits do not count. */
export async function sessionCommit(session: SessionRow): Promise<QaSetupCommit> {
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

/** The session the caller says it runs in. */
export function callingSessionId(req: Request): string | null {
  return (req as AuthenticatedRequest).authSpawnSessionId?.trim() || readSessionIdHeader(req);
}

/** A live session of this project that the caller owns. */
export function loadProjectSession(req: Request, project: Project, sessionId: string): SessionRow {
  const session = userOwnsSession(req as AuthenticatedRequest, sessionId)
    ? (currentDbHandle().stmts.getSession.get(sessionId) as SessionRow | undefined)
    : undefined;
  if (!session || session.deleted_at || !project.agents.some((a) => a.id === session.agent_id)) {
    throw new Refusal(404, 'no_session', 'Session not found in this project.');
  }
  return session;
}
