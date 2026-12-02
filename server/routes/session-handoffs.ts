/**
 * POST /api/projects/:projectId/handoffs: the remote side of Finalize on a
 * desktop session. The desktop app has pushed its branch here; this creates a
 * session owned by the caller that checks that branch out, carries the local
 * transcript, and runs Finalize at the level the user picked locally.
 */
import { Router, type Request, type Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import type { AuthenticatedRequest } from '../auth.js';
import type {
  Agent,
  KanbanBoardRow,
  KanbanCardRow,
  KanbanColumnRow,
  Project,
  RouteDeps,
  SessionRow,
} from '../types.js';
import config from '../config.js';
import { getDb } from '../db.js';
import { canViewProject } from '../project-visibility.js';
import { resolveVisibilityCaller } from '../project-visibility-middleware.js';
import { isAgentHubHosted, bareRepoPath, hostedRepoExists } from '../native-pr/host.js';
import { git, revParse } from '../native-pr/git-read.js';
import { hostedRepoDefaultBranch } from '../git-host/repo-store.js';
import { isSafeBranchName } from '../git-host/repo-read.js';
import { resolveOrgOwnerGithubToken, resolveUserGithubToken } from '../auto-git.js';
import { GithubHandoffError, openGithubHandoffRepo } from '../github-handoff-branch.js';
import { githubRepoOfProject } from '../remote-project-link.js';
import { pickMainDevAgent } from '../routing.js';
import { resolveEffectiveEngineAndModel } from '../effective-model.js';
import { defaultSessionUseWorktreeFlag, getProjectMode } from '../project-mode.js';
import { isWorkflowProject } from '../project-mode-guards.js';
import { setSessionOwner } from '../session-ownership.js';
import { markSessionFinalizeAutomation } from '../session-ship.js';
import { enrichSessionForClient } from '../session-checkpoint-rewind.js';
import { resolveInProgressColumnId } from '../finalize/ensure-kanban-card.js';
import { startFinalizeRunBackground } from '../finalize/trigger-run.js';
import {
  HANDOFF_TRANSCRIPT_MAX_BYTES,
  buildHandoffBanner,
  buildHandoffDigest,
  handoffSetupInFlight,
  importHandoffTranscript,
  startHandoffSetup,
  transcriptBytes,
} from '../session-handoff.js';
import {
  getHandoff,
  getHandoffByPush,
  insertHandoff,
  listUnfinishedHandoffs,
  updateHandoffStatus,
  parseIgnoredCardIds,
  type SessionHandoffRow,
} from '../session-handoffs-store.js';
import { CreateHandoffBodySchema } from './session-handoffs.openapi.js';

/** Agents that never take implementation work, so never run a handoff. */
const NON_DEV_ROLES = new Set(['docs', 'reviewer', 'skill-builder', 'qa']);

export interface SessionHandoffRouteOptions {
  /** Finalize kickoff; tests swap it so no real run starts. */
  startFinalize?: typeof startFinalizeRunBackground;
  /** Resume handoffs a restart left mid-setup. Default true. */
  resumeOnBoot?: boolean;
}

function sessionUrl(row: SessionHandoffRow, agentId: string | null): string | null {
  const base = config.publicUrl?.replace(/\/+$/, '');
  if (!base) return null;
  const params = new URLSearchParams({ project: row.project_id, session: row.session_id });
  if (agentId) params.set('agent', agentId);
  return `${base}/#/chat?${params.toString()}`;
}

/**
 * Restart setup for a handoff that has not reached Finalize and has no setup
 * running in this process: it failed, or a Hub restart dropped it mid-clone
 * (the row still says `provisioning` but nothing is working on it).
 */
export function resumeHandoffSetup(
  deps: RouteDeps,
  row: SessionHandoffRow,
  startFinalize: typeof startFinalizeRunBackground = startFinalizeRunBackground,
): void {
  if (row.status === 'finalize_started' || handoffSetupInFlight(row.id)) return;
  if (row.status === 'failed') updateHandoffStatus(row.id, { status: 'provisioning' });
  void startHandoffSetup(
    deps,
    {
      handoffId: row.id,
      sessionId: row.session_id,
      branch: row.branch,
      headSha: row.head_sha,
      userId: row.created_by,
    },
    startFinalize,
  );
}

/** Resume every handoff a restart left in `provisioning`. Returns their ids. */
export function resumeStrandedHandoffs(
  deps: RouteDeps,
  startFinalize: typeof startFinalizeRunBackground = startFinalizeRunBackground,
): string[] {
  const rows = listUnfinishedHandoffs().filter((r) => !handoffSetupInFlight(r.id));
  for (const row of rows) resumeHandoffSetup(deps, row, startFinalize);
  return rows.map((r) => r.id);
}

/** Where a handed-off branch must already be: the hosted bare repo or GitHub. */
interface BranchOrigin {
  /** Shown in messages: "this Hub's repo" or "GitHub (owner/repo)". */
  where: string;
  defaultBranch: string;
  branchSha(branch: string): Promise<string | null>;
  aheadBy(base: string, sha: string): Promise<number>;
}

async function hostedOrigin(projectId: string): Promise<BranchOrigin> {
  const repoPath = bareRepoPath(projectId);
  return {
    where: "this Hub's repo",
    defaultBranch: (await hostedRepoDefaultBranch(projectId)) || 'main',
    branchSha: (branch) => revParse(repoPath, `refs/heads/${branch}`),
    aheadBy: async (base, sha) =>
      Number((await git(repoPath, ['rev-list', '--count', `refs/heads/${base}..${sha}`])).trim()),
  };
}

/** GitHub read with the caller's own GitHub token first, then an org Owner's with access. */
async function githubOrigin(repo: string, userId: string): Promise<BranchOrigin> {
  const gh = await openGithubHandoffRepo({
    repo,
    tokens: [
      () => resolveUserGithubToken(userId, config),
      () => resolveOrgOwnerGithubToken(config, repo),
    ],
  });
  return {
    where: `GitHub (${repo})`,
    defaultBranch: gh.defaultBranch,
    branchSha: (branch) => gh.branchSha(branch),
    aheadBy: (base, sha) => gh.aheadBy(base, sha),
  };
}

/**
 * The same refusals for every origin: the default branch, a branch that is
 * missing or not at `headSha`, a missing base, and a branch with nothing to
 * finalize.
 */
async function checkPushedBranch(
  origin: BranchOrigin,
  input: { branch: string; headSha: string; baseBranch: string | null },
): Promise<
  | { defaultBranch: string; baseBranch: string }
  | { status: number; error: string; message?: string }
> {
  const { branch, headSha } = input;
  const { defaultBranch, where } = origin;
  if (branch === defaultBranch) {
    return {
      status: 422,
      error: 'default_branch',
      message: `"${branch}" is the default branch. Hand off a feature branch instead.`,
    };
  }
  const branchSha = await origin.branchSha(branch);
  if (!branchSha) {
    return {
      status: 404,
      error: 'branch_not_found',
      message: `Branch "${branch}" is not on ${where}. Push it first.`,
    };
  }
  if (branchSha !== headSha) {
    return {
      status: 409,
      error: 'head_mismatch',
      message: `Branch "${branch}" is at ${branchSha.slice(0, 12)}, not ${headSha.slice(0, 12)}. Push again, then retry.`,
    };
  }
  const baseBranch = input.baseBranch || defaultBranch;
  if (baseBranch === branch) {
    return {
      status: 422,
      error: 'base_is_branch',
      message: 'The base branch is the branch itself.',
    };
  }
  if (!(await origin.branchSha(baseBranch))) {
    return {
      status: 404,
      error: 'base_not_found',
      message: `Base branch "${baseBranch}" is not on ${where}.`,
    };
  }
  const ahead = await origin.aheadBy(baseBranch, branchSha);
  if (!(ahead > 0)) {
    return {
      status: 422,
      error: 'empty_branch',
      message: `Branch "${branch}" has no commits ahead of "${baseBranch}", so there is nothing to finalize.`,
    };
  }
  return { defaultBranch, baseBranch };
}

export default function createSessionHandoffRoutes(
  deps: RouteDeps,
  opts: SessionHandoffRouteOptions = {},
): Router {
  const router = Router();
  const { stmts } = deps;
  const startFinalize = opts.startFinalize ?? startFinalizeRunBackground;

  const toWire = (row: SessionHandoffRow, created: boolean) => {
    const session = stmts.getSession.get(row.session_id) as SessionRow | undefined;
    return {
      handoffId: row.id,
      sessionId: row.session_id,
      finalizeRunId: row.finalize_run_id,
      status: row.status,
      error: row.error,
      sessionUrl: sessionUrl(row, session?.agent_id ?? null),
      ignoredCardIds: parseIgnoredCardIds(row),
      created,
    };
  };

  /** The caller's own user id, or null for the identity-less global key. */
  const callerUserId = (req: Request): string | null => {
    const areq = req as AuthenticatedRequest;
    if (areq.authViaApiKey) return null;
    return areq.authUserId ?? null;
  };

  const refuseAnonymous = (res: Response) =>
    res.status(401).json({
      error: 'Authentication required to hand off a session',
      message:
        'Sign in with a personal API key (ahub_) or a login token. The global API key has no user to own the session.',
    });

  const resumeUnfinishedSetup = (row: SessionHandoffRow) =>
    resumeHandoffSetup(deps, row, startFinalize);

  // Setup lives in memory, so a restart mid-clone strands `provisioning` rows.
  // Pick them up once the server is wired, instead of waiting for a retry.
  if (opts.resumeOnBoot !== false) {
    setImmediate(() => {
      try {
        resumeStrandedHandoffs(deps, startFinalize);
      } catch (err) {
        console.warn(
          `[handoff] boot recovery failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  router.post('/api/projects/:projectId/handoffs', async (req: Request, res: Response) => {
    const userId = callerUserId(req);
    if (!userId) return refuseAnonymous(res);

    const project = deps.findProject(req.params.projectId as string) as Project | null;
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (!canViewProject(project, resolveVisibilityCaller(req))) {
      return res.status(403).json({ error: 'You are not a member of this project' });
    }

    const parsed = CreateHandoffBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid handoff',
        message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      });
    }
    const body = parsed.data;
    if (transcriptBytes(body.transcript) > HANDOFF_TRANSCRIPT_MAX_BYTES) {
      return res.status(413).json({
        error: 'Transcript too large',
        message: `Send at most ${HANDOFF_TRANSCRIPT_MAX_BYTES} bytes of transcript content; trim the oldest messages.`,
      });
    }

    // Idempotency: the same push gets the session it already created, even
    // after Finalize has moved the branch past `headSha`.
    const prior = getHandoffByPush(project.id, body.branch.trim(), body.headSha);
    if (prior) {
      if (prior.created_by !== userId) {
        return res
          .status(409)
          .json({ error: 'handoff_exists', message: 'Another user already handed off this push.' });
      }
      resumeUnfinishedSetup(prior);
      return res.status(200).json(toWire(getHandoff(prior.id) ?? prior, false));
    }

    // A Hub-hosted project ships through its hosted repo even when it also
    // names a GitHub mirror; only a project the Hub does not host uses GitHub.
    const hosted = isAgentHubHosted(project);
    if (hosted && !hostedRepoExists(project.id)) {
      return res
        .status(400)
        .json({ error: 'Project is not hosted on this Hub, so there is no branch to hand off.' });
    }
    const githubRef = hosted ? null : githubRepoOfProject(project);
    if (!hosted && !githubRef) {
      return res.status(400).json({
        error:
          'Project is not hosted on this Hub and names no GitHub repo, so there is no branch to hand off.',
      });
    }
    if (isWorkflowProject(project) || defaultSessionUseWorktreeFlag(project) !== 1) {
      return res.status(400).json({ error: 'Sessions on this project do not use a worktree.' });
    }
    const branch = body.branch.trim();
    if (!isSafeBranchName(branch)) return res.status(400).json({ error: 'Invalid branch name' });
    if (body.baseBranch && !isSafeBranchName(body.baseBranch.trim())) {
      return res.status(400).json({ error: 'Invalid baseBranch' });
    }

    let origin: BranchOrigin;
    try {
      origin = githubRef
        ? await githubOrigin(`${githubRef.owner}/${githubRef.repo}`, userId)
        : await hostedOrigin(project.id);
    } catch (err) {
      if (err instanceof GithubHandoffError) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      throw err;
    }

    const verdict = await checkPushedBranch(origin, {
      branch,
      headSha: body.headSha,
      baseBranch: body.baseBranch?.trim() || null,
    }).catch((err: unknown) =>
      err instanceof GithubHandoffError
        ? { status: err.status, error: err.code, message: err.message }
        : {
            status: 500,
            error: 'git_failed',
            message: err instanceof Error ? err.message : String(err),
          },
    );
    if ('status' in verdict) {
      return res.status(verdict.status).json({ error: verdict.error, message: verdict.message });
    }
    const { defaultBranch, baseBranch } = verdict;

    let agent: Agent | null;
    if (body.agentId) {
      agent = project.agents?.find((a) => a.id === body.agentId) ?? null;
      if (!agent) {
        return res.status(400).json({ error: `Agent "${body.agentId}" is not on this project` });
      }
      if (agent.role && NON_DEV_ROLES.has(agent.role)) {
        return res.status(400).json({ error: `Agent "${agent.id}" cannot run Finalize work` });
      }
    } else {
      agent = pickMainDevAgent(project);
      if (!agent) return res.status(400).json({ error: 'Project has no dev agent' });
    }

    const { engine, model } = resolveEffectiveEngineAndModel(config, {
      agentId: agent.id,
      agentEngine: agent.engine || 'claude-code',
      agentModel: agent.model ?? null,
      ownerUserId: userId,
      projectMode: getProjectMode(project),
    });
    const sourceHost = body.sourceHost?.trim() || null;
    const summary = body.summary?.trim() || buildHandoffDigest(body.transcript);
    const sessionId = uuidv4();
    const handoffId = uuidv4();
    const name = body.title?.trim() || `Handoff: ${branch}`;
    const board = stmts.getKanbanBoard.get(project.id) as KanbanBoardRow | undefined;

    let row: SessionHandoffRow | undefined;
    const linkedCardIds: string[] = [];
    const ignoredCardIds: string[] = [];
    getDb().transaction(() => {
      // A concurrent request for the same push may have committed while this
      // one awaited git; the check and the insert share this transaction.
      const raced = getHandoffByPush(project.id, branch, body.headSha);
      if (raced) {
        row = raced;
        return;
      }
      stmts.createSession.run(sessionId, agent.id, name, engine, model, 1, 0, 1);
      setSessionOwner(sessionId, userId);
      stmts.setSessionWorktreeCheckoutBranch.run(branch, sessionId);
      if (baseBranch !== defaultBranch) {
        stmts.setSessionPrBaseBranch.run(baseBranch, null, null, null, null, sessionId);
      }
      markSessionFinalizeAutomation(stmts, sessionId, body.automation);
      importHandoffTranscript(stmts, {
        sessionId,
        messages: body.transcript,
        banner: buildHandoffBanner({
          sourceHost,
          branch,
          headSha: body.headSha,
          baseBranch,
          summary,
          importedCount: body.transcript.length,
        }),
        sourceHost,
        nowMs: Date.now(),
      });

      const columns = board ? (stmts.getKanbanColumns.all(board.id) as KanbanColumnRow[]) : [];
      const inProgressId = columns.length > 0 ? resolveInProgressColumnId(columns) : null;
      for (const cardId of [...new Set(body.cardIds ?? [])]) {
        const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
        if (!card || !board || card.board_id !== board.id) {
          ignoredCardIds.push(cardId);
          continue;
        }
        stmts.reassignCardToSession.run(sessionId, card.assignee ?? agent.name, card.id);
        const column = columns.find((c) => c.id === card.column_id);
        if (inProgressId && column?.name.trim().toLowerCase() === 'to do') {
          const inColumn = stmts.getKanbanCardsByColumn.all(inProgressId) as KanbanCardRow[];
          const position = inColumn.reduce((max, c) => Math.max(max, c.position + 1), 0);
          stmts.moveKanbanCard.run(inProgressId, position, card.id);
        }
        linkedCardIds.push(card.id);
      }

      insertHandoff({
        id: handoffId,
        projectId: project.id,
        branch,
        headSha: body.headSha,
        baseBranch,
        sessionId,
        sourceHost,
        ignoredCardIds,
        createdBy: userId,
      });
      row = getHandoff(handoffId);
    })();

    if (!row) return res.status(500).json({ error: 'Handoff was not recorded' });
    if (row.id !== handoffId) {
      if (row.created_by !== userId) {
        return res
          .status(409)
          .json({ error: 'handoff_exists', message: 'Another user already handed off this push.' });
      }
      return res.status(200).json(toWire(row, false));
    }

    const session = stmts.getSession.get(sessionId) as SessionRow;
    deps.broadcast({
      type: 'session_created',
      agentId: agent.id,
      session: enrichSessionForClient(session, stmts, project),
    });
    if (linkedCardIds.length > 0) deps.broadcast({ type: 'kanban_update', projectId: project.id });

    void startHandoffSetup(
      deps,
      { handoffId, sessionId, branch, headSha: body.headSha, userId },
      startFinalize,
    );
    return res.status(201).json(toWire(row, true));
  });

  router.get('/api/projects/:projectId/handoffs/:handoffId', (req: Request, res: Response) => {
    const userId = callerUserId(req);
    if (!userId) return refuseAnonymous(res);
    const row = getHandoff(req.params.handoffId as string);
    if (!row || row.project_id !== req.params.projectId || row.created_by !== userId) {
      return res.status(404).json({ error: 'Handoff not found' });
    }
    return res.json(toWire(row, false));
  });

  return router;
}
