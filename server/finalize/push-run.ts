/**
 * Explicit human-confirmed git push + PR open for Finalize.
 *
 * After rebase, review, and ci.yaml steps pass, the orchestrator parks the
 * run in `ready_to_push`. Performs phase 8 only when the
 * operator clicks **Push to GitHub**.
 */
import { createPrTitleHooks } from './pr-title-hooks.js';
import { settleSessionRetarget } from '../session-retarget.js';
import {
  isSpikeSession,
  SPIKE_SESSION_SHIP_ERROR,
  SPIKE_SESSION_SHIP_MESSAGE,
} from '../epic-spec.js';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { execFile } from 'child_process';
import { access } from 'fs/promises';
import { promisify } from 'util';
import type {
  ActiveTaskRow,
  FinalizeRunRow,
  KanbanCardRow,
  KanbanEpicRow,
  Project,
  RouteDeps,
  SessionRow,
  Stmts,
} from '../types.js';
import { buildOrchestratorDeps } from './orchestrator-deps.js';
import { evaluatePushGate } from './push-gate.js';
import type { PushAndCreatePrFn } from './orchestrator.js';
import { writeFinalizeRunPrUrl } from './provenance.js';
import type { CardLifecycle } from './card-lifecycle.js';
import { NOOP_CARD_LIFECYCLE } from './card-lifecycle.js';
import { createPushAndCreatePr } from './push-and-create-pr.js';
import { PrePushHookError } from './pre-push-hook.js';
import { isTransientLocalError } from '../transient-local-error.js';
import { getSessionCommittableChanges } from './worktree-changes.js';
import { sessionWorktreeIoFor } from '../session-worktree-io.js';
import { resolveDefaultBranchIn } from '../git-default-branch.js';
import { sessionWorkInProgress } from '../session-chat-busy.js';
import {
  acquireSessionWorktreeLock,
  getSessionWorktreeLockOwner,
  releaseSessionWorktreeLock,
} from '../session-worktree-lock.js';
import { sessionHoldingBranch } from '../session-branch-follow.js';
import { acquireFinalizeSource } from './session-source.js';
import type { FinalizeSource } from './session-source.js';
import {
  resolveFinalizeBaseBranchForCard,
  resolveFinalizeGateBase,
} from './resolve-base-branch.js';
import { readFinalizeLoopRound, writeFinalizeRunTerminalTimeline } from './timeline-message.js';
import { stampPushedAutomationLevel } from './pr-merge-intent.js';
import type { ReviewerVerdict } from './reviewer-dispatch.js';
import { resolveNativePrAuthorUserId } from '../native-pr/author-user.js';
import { postFinalizeApprovalReview } from './post-finalize-approval-review.js';
import {
  sessionIsLockedAfterFinalizePush,
  lockSessionAfterFinalizePush,
  POST_FINALIZE_PUSH_LOCK_ERROR,
  POST_FINALIZE_PUSH_LOCK_MESSAGE,
} from './post-push-session-lock.js';
import { stopBackgroundShellsAfterFinalizePush } from './post-push-background-shells.js';
import {
  BASE_BRANCH_MOVED_ERROR,
  BASE_BRANCH_MOVED_MESSAGE,
  inspectBaseDrift,
  type GitRunner,
} from './base-drift.js';
import { resolveBaseDriftPolicy } from './base-drift-policy.js';
import { loadCiConfigFromFile } from './ci-config.js';
import { resolveCiConfig } from './ci-config-source.js';
import { getServerCiConfig } from './ci-config-store.js';
import { DEFAULT_CI_CONFIG_RELATIVE_PATH } from './finalize-keys.js';
import {
  CLEAN_MERGE_UNCHECKED_ERROR,
  cleanMergeJobsDueAtPush,
  cleanMergeUncheckedMessage,
} from './clean-merge.js';
import { currentDbHandle } from '../db.js';
import { qaRunVideoLink } from '../qa-run-video-store.js';
import { qaPrNote, qaRefusesAutomatedPush } from './qa-outcome.js';
import {
  acquirePushLock,
  PUSH_LOCK_BUSY_ERROR,
  PUSH_LOCK_BUSY_MESSAGE,
  type PushLockStmts,
} from './push-lock.js';

const execFileAsync = promisify(execFile);

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Directory holding the commits this run will push.
 *
 * Prefer the path recorded on the run. When that directory is gone, fall back
 * to the session's worktree rather than failing `git rev-parse` with
 * `spawn git ENOENT` (missing cwd).
 */
async function ensurePushSourcePath(args: {
  deps: Pick<RouteDeps, 'stmts'>;
  run: FinalizeRunRow;
  session: SessionRow;
}): Promise<{ ok: true; path: string } | { ok: false; message: string; transient?: boolean }> {
  const { deps, run, session } = args;
  const recorded = runSourcePath(run, session);
  if (recorded && (await pathExists(recorded))) {
    return { ok: true, path: recorded };
  }
  if (!session.worktree_path || !session.worktree_branch) {
    return { ok: false, message: 'Session has no worktree.' };
  }
  try {
    const source = await acquireFinalizeSource({
      runId: run.id,
      sessionId: session.id,
      worktreePath: session.worktree_path,
      branch: session.worktree_branch,
    });
    try {
      deps.stmts.updateFinalizeRunWorktreePath.run(source.path, run.id);
    } catch {
      /* best-effort — in-memory path below is enough for this push */
    }
    run.worktree_path = source.path;
    return { ok: true, path: source.path };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: `Could not restore the finalize source checkout: ${msg}`,
      transient: isTransientLocalError(err),
    };
  }
}

export type FinalizePushRefusal = {
  ok: false;
  httpStatus: number;
  error: string;
  message: string;
  /** This machine failed, not the push; the same push can succeed shortly. */
  transient?: boolean;
  /** With `clean_merge_unchecked`: the jobs that have to pass first. */
  cleanMergeJobs?: string[];
};

export type FinalizePushOutcome = { ok: true; prUrl: string | null } | FinalizePushRefusal;

/** Baseline SHA for the §9 push gate at human push time. */
export function resolvePushGateBaseline(run: FinalizeRunRow, currentHead: string): string {
  if (run.validated_head_sha) return run.validated_head_sha;
  // Legacy rows that reached ready_to_push before validated_head_sha was
  // persisted: trust the orchestrator gate and accept current HEAD.
  if (run.status === 'ready_to_push') return currentHead;
  return run.head_sha;
}

function finalizePhasePassed(run: FinalizeRunRow | undefined): run is FinalizeRunRow {
  if (!run) return false;
  if (run.status === 'ready_to_push' || run.status === 'pushed') return true;
  // Push-step infra failure after gates still carries validated_head_sha.
  return run.status === 'infra_error' && !!run.validated_head_sha;
}

function resolveSessionPushGateSignals(args: {
  stmts: Stmts;
  run: FinalizeRunRow;
  sessionId: string;
  currentHead: string;
}): { baselineSha: string; reviewerVerdict: ReviewerVerdict | null } {
  const { stmts, run, sessionId, currentHead } = args;
  const checksRun = stmts.getLatestChecksRunForSession.get(sessionId) as FinalizeRunRow | undefined;
  const reviewRun = stmts.getLatestReviewRunForSession.get(sessionId) as FinalizeRunRow | undefined;

  if (
    finalizePhasePassed(checksRun) &&
    finalizePhasePassed(reviewRun) &&
    checksRun.validated_head_sha &&
    checksRun.validated_head_sha === reviewRun.validated_head_sha &&
    reviewRun.reviewer_verdict === 'approved'
  ) {
    return { baselineSha: checksRun.validated_head_sha, reviewerVerdict: 'approved' };
  }

  return {
    baselineSha: resolvePushGateBaseline(run, currentHead),
    reviewerVerdict: run.reviewer_verdict ?? 'changes_requested',
  };
}

async function defaultResolveHeadSha(worktreePath: string, ref = 'HEAD'): Promise<string> {
  const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', ref], {
    cwd: worktreePath,
    timeout: 30_000,
    maxBuffer: 1 * 1024 * 1024,
  });
  const sha = stdout.trim();
  if (!sha) throw new Error('empty rev-parse output');
  return sha;
}

/**
 * The branch to push and the commit to push to it, read as one pair: the
 * branch first, then that branch's own tip (`refs/heads/<branch>`), never
 * `HEAD`. The worktree can change between any two reads (an agent turn
 * switching branches, a person in the terminal), and the push sends
 * `<sha>:refs/heads/<branch>`, so a commit read from HEAD and a name read
 * separately could put one branch's commits onto another. Reading the
 * commit from the named branch makes the pair agree whatever moves.
 */
async function resolvePushSource(args: {
  sourcePath: string;
  storedBranch: string;
  label: string;
  resolveCurrentBranch: (worktreePath: string) => Promise<string | null>;
  resolveHeadSha: (worktreePath: string, ref?: string) => Promise<string>;
}): Promise<{ ok: true; branch: string; headSha: string } | FinalizePushRefusal> {
  const branch = await resolvePushBranch(
    args.sourcePath,
    args.storedBranch,
    args.label,
    args.resolveCurrentBranch,
  );
  try {
    const headSha = await args.resolveHeadSha(args.sourcePath, `refs/heads/${branch}`);
    return { ok: true, branch, headSha };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      httpStatus: 400,
      error: 'no_head_sha',
      message: `Could not resolve the tip of '${branch}': ${msg}`,
      transient: isTransientLocalError(err),
    };
  }
}

/**
 * A person's push while an agent turn runs, or while its tail still commits
 * and rebases, is refused: either can change the checkout under the push. The
 * turn-start lock is released once the CLI is spawned, so the session lock
 * alone does not exclude a turn.
 */
function refuseWhileTurnRuns(
  deps: RouteDeps,
  sessionId: string,
  automated: boolean,
): FinalizePushRefusal | null {
  if (automated) return null;
  const activeTask = deps.stmts.getActiveTask?.get(sessionId) as ActiveTaskRow | undefined;
  if (!sessionWorkInProgress(sessionId, deps.activeProcesses ?? new Map(), activeTask)) return null;
  return {
    ok: false,
    httpStatus: 409,
    error: 'session_busy',
    message:
      'The agent is running a turn in this session. Push when it finishes, or stop it first.',
  };
}

/**
 * Resolve the worktree's currently checked-out branch name, or `null` when
 * detached / unresolvable.
 *
 * Why this matters: the push gate validates `git rev-parse HEAD` (the
 * checked-out commit), but a session's stored `worktree_branch` can drift
 * if an agent creates and checks out a NEW branch mid-session (the column
 * is not re-synced on checkout). Pushing the stale stored name then targets
 * a branch that does not contain the validated HEAD — `gh pr create` fails
 * with "No commits between …", which the push wrapper mislabels as
 * `github_push_5xx`. Pushing the actually-checked-out branch keeps the push
 * consistent with what the gate validated. Mirrors `auto-git.ts`, which
 * already resolves the current branch the same way.
 */
async function defaultResolveCurrentBranch(worktreePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: worktreePath,
      timeout: 30_000,
      maxBuffer: 1 * 1024 * 1024,
    });
    const branch = stdout.trim();
    return branch && branch !== 'HEAD' ? branch : null;
  } catch {
    return null;
  }
}

/**
 * Pick the branch to push: the worktree's checked-out branch when resolvable
 * (it holds the validated HEAD), otherwise the session's stored branch. Logs
 * when the two disagree so the stale-branch condition is visible in the logs.
 */
async function resolvePushBranch(
  worktreePath: string,
  storedBranch: string,
  runOrSessionLabel: string,
  resolveCurrentBranch: (worktreePath: string) => Promise<string | null>,
): Promise<string> {
  const current = await resolveCurrentBranch(worktreePath);
  if (current && current !== storedBranch) {
    console.warn(
      `[finalize-push] checked-out branch '${current}' differs from stored worktree_branch ` +
        `'${storedBranch}' for ${runOrSessionLabel}; pushing the checked-out branch ` +
        `(it holds the validated HEAD)`,
    );
  }
  return current ?? storedBranch;
}

/**
 * Refuse a push the session must not make. A session follows whatever branch
 * its worktree has checked out, so an agent that switched to `main`, or to a
 * branch another session owns, would otherwise have Finalize push it. The
 * repository default and the effective PR base are both refused, whichever
 * the target is, and so is a branch another live session in the same
 * repository holds.
 */
async function refuseUnsafePushBranch(args: {
  stmts: RouteDeps['stmts'];
  card: KanbanCardRow;
  session: SessionRow;
  sourcePath: string;
  pushBranch: string;
  resolveDefaultBranch?: (worktreePath: string) => Promise<string | null>;
}): Promise<FinalizePushOutcome | null> {
  const { stmts, session, sourcePath, pushBranch } = args;
  const protectedBranches = new Set<string>();
  try {
    const base = await resolveFinalizeBaseBranchForCard({
      card: args.card,
      session,
      worktreePath: sourcePath,
      getEpic: (epicId) => stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined,
    });
    if (base) protectedBranches.add(base);
  } catch {
    /* the default below still protects */
  }
  try {
    const resolveDefault =
      args.resolveDefaultBranch ??
      (async (cwd: string) => resolveDefaultBranchIn(await sessionWorktreeIoFor(session.id, cwd)));
    const def = await resolveDefault(sourcePath);
    if (def) protectedBranches.add(def);
  } catch {
    /* unresolvable default: the PR base alone protects */
  }
  if (protectedBranches.has(pushBranch)) {
    return {
      ok: false,
      httpStatus: 409,
      error: 'push_base_branch',
      message: `The worktree is on '${pushBranch}', a base branch. Switch to the session's own branch, or create one with 'git switch -c <name>', then push again.`,
    };
  }
  const heldBy = stmts.getSessionIdsByWorktreeBranch
    ? sessionHoldingBranch(stmts, session.id, pushBranch)
    : null;
  if (heldBy) {
    return {
      ok: false,
      httpStatus: 409,
      error: 'push_branch_held',
      message: `The worktree is on '${pushBranch}', which another session (${heldBy.slice(0, 8)}) owns. Switch back to this session's branch, or create one with 'git switch -c <name>', then push again.`,
    };
  }
  return null;
}

/** The directory holding the commits this run validated. */
function runSourcePath(run: FinalizeRunRow, session: SessionRow): string | null {
  return run.worktree_path ?? session.worktree_path ?? null;
}

type SessionMoveCheck = { status: 'shared' } | { status: 'unverified'; reason: string };

/**
 * Can the push gate's head comparison speak for the session?
 *
 * Only when the run's checkout is the session's own worktree. A run whose
 * recorded checkout is some other directory fails closed: its HEAD says
 * nothing about whether the session committed more work since.
 */
function sessionMoveCheck(session: SessionRow, sourcePath: string): SessionMoveCheck {
  if (!session.worktree_path || sourcePath === session.worktree_path) {
    return { status: 'shared' };
  }
  return {
    status: 'unverified',
    reason: 'the run checkout is not the session worktree',
  };
}

/**
 * Follow a pre-push hook's branch rename onto the session.
 *
 * When the run's checkout is not the session's own worktree, the session's
 * worktree is renamed to match first. Either way the
 * session worktree's actual branch is read back and only that is stored, so
 * the stored branch can never name a branch the worktree is not on. Throws
 * (leaving the stored branch untouched) when the worktree cannot be brought
 * onto `to`, e.g. a branch of that name already exists there; the caller
 * refuses the push.
 */
export async function recordRenamedPushBranch(args: {
  stmts: Pick<Stmts, 'updateSessionWorktreeBranch' | 'setSessionWorktreeCheckoutBranch'>;
  session: SessionRow;
  sourcePath: string;
  from: string;
  to: string;
}): Promise<void> {
  const { stmts, session, sourcePath, from, to } = args;
  if (session.worktree_path) {
    const io = await sessionWorktreeIoFor(session.id, session.worktree_path);
    if (session.worktree_path !== sourcePath) {
      const renamed = await io.git(['branch', '-m', from, to]);
      if (renamed.exitCode !== 0) {
        throw new Error(
          `could not rename the session worktree branch ${from} to ${to}: ` +
            (renamed.stderr.trim() || `exit ${renamed.exitCode}`),
        );
      }
    }
    const current = await io.git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const actual = current.exitCode === 0 ? current.stdout.trim() : '';
    if (actual !== to) {
      throw new Error(
        `the session worktree is on ${actual || 'an unreadable branch'}, not ${to}; ` +
          'its stored branch was left unchanged',
      );
    }
  }
  stmts.updateSessionWorktreeBranch.run(to, session.id);
  if (session.worktree_checkout_branch && session.worktree_checkout_branch === from) {
    stmts.setSessionWorktreeCheckoutBranch.run(to, session.id);
  }
}

export interface RunFinalizePushArgs {
  deps: RouteDeps;
  project: Project;
  run: FinalizeRunRow;
  card: KanbanCardRow;
  session: SessionRow;
  /** Resolve a commit in the worktree (`ref` defaults to HEAD; injectable for tests). */
  resolveHeadSha?: (worktreePath: string, ref?: string) => Promise<string>;
  /** Resolve the worktree's checked-out branch (injectable for tests). */
  resolveCurrentBranch?: (worktreePath: string) => Promise<string | null>;
  /** Resolve the repository default branch (injectable for tests). */
  resolveDefaultBranch?: (worktreePath: string) => Promise<string | null>;
  pushAndCreatePr?: PushAndCreatePrFn;
  /** Test seam: production builds the lifecycle from route deps. */
  cardLifecycle?: CardLifecycle;
  /** Operator override — skip ready_to_push and push-gate checks. */
  force?: boolean;
  /** Finalize automation is pushing, not a person. Recorded on the pushed run. */
  automated?: boolean;
  /**
   * A person pushes a passed run that automation would have pushed itself, and
   * the caller runs the same merge step after it. Recorded like an automated
   * push, so a restart does not lose that merge.
   */
  standsInForAutomation?: boolean;
  /** Test seam: git runner for the base-drift check. */
  inspectBaseDriftGit?: GitRunner;
  /**
   * Landing-lock overrides. The automation path passes the wait/poll knobs
   * it wants; tests inject a clock and sleep.
   */
  pushLock?: {
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    waitMs?: number;
    staleMs?: number;
    pollMs?: number;
  };
}

function returnToReadyToPush(stmts: RouteDeps['stmts'], runId: string): boolean {
  try {
    return stmts.returnFinalizeRunToReadyToPush.run(runId).changes === 1;
  } catch {
    return false;
  }
}

async function executePush(args: {
  deps: RouteDeps;
  project: Project;
  run: FinalizeRunRow;
  card: KanbanCardRow;
  session: SessionRow;
  validatedHeadSha: string;
  /** Branch to push — the worktree's checked-out branch (holds validated HEAD). */
  pushBranch: string;
  /** True when the push skipped the review + checks gate (force / push anyway). */
  bypassedGates: boolean;
  automated?: boolean;
  standsInForAutomation?: boolean;
  /**
   * True when the base moved onto ground this branch touches and the push
   * went ahead anyway (forced pushes only). Surfaced in the timeline so the
   * stale base is visible after the fact.
   */
  baseDrifted?: boolean;
  pushAndCreatePr?: PushAndCreatePrFn;
  lifecycle?: CardLifecycle;
}): Promise<FinalizePushOutcome> {
  const { deps, project, run, card, session, validatedHeadSha, pushBranch, bypassedGates } = args;
  const { stmts, broadcast } = deps;
  const pushFn =
    args.pushAndCreatePr ?? buildOrchestratorDeps(deps, card, project.id).pushAndCreatePr;
  const lifecycle =
    args.lifecycle ??
    buildOrchestratorDeps(deps, card, project.id).cardLifecycle ??
    NOOP_CARD_LIFECYCLE;

  const sourcePath = runSourcePath(run, session);
  if (!sourcePath || !session.worktree_branch) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'no_worktree',
      message: 'Session has no worktree.',
    };
  }

  try {
    stmts.updateFinalizeRunPhase.run('push', 'pushing', run.id);
  } catch {
    /* best-effort */
  }
  broadcast({
    type: 'finalize_run_phase_changed',
    run_id: run.id,
    session_id: session.id,
    phase: 'push',
    status: 'pushing',
  });

  let pushResult: { prUrl: string; branch?: string };
  try {
    const baseBranch = await resolveFinalizeBaseBranchForCard({
      card,
      session,
      worktreePath: sourcePath,
      getEpic: (epicId) => stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined,
    });
    // Native-PR author attribution is only required for Agent Hub-hosted PR
    // rows; GitHub PR creation does not need (and does not consume) a Hub
    // author. Resolving it unconditionally would let an auth-enabled but
    // userless/unowned session fail in resolveNativePrAuthorUserId before the
    // GitHub push/PR path even runs. Gate on gitHost so only the native path
    // requires attribution (and keep the triggered-by hint for it).
    const authorUserId =
      project.gitHost === 'agenthub'
        ? resolveNativePrAuthorUserId({
            sessionId: session.id,
            triggeredByUserId: run.triggered_by_user_id,
          })
        : null;
    // Record the commit before it reaches the remote: an automated merge
    // lands a PR head only when the session that pushed it is on record.
    stmts.setFinalizeRunPushedHeadSha?.run(validatedHeadSha, run.id);
    pushResult = await pushFn({
      runId: run.id,
      worktreePath: sourcePath,
      branch: pushBranch,
      baseBranch,
      headSha: validatedHeadSha,
      card,
      project,
      sessionId: session.id,
      authorUserId,
      qaNote: qaPrNote(stmts, run, validatedHeadSha, (to) => {
        // Only a pull request on the Hub itself can do without its address.
        const hubUrl = deps.config?.publicUrl ?? (project.gitHost === 'agenthub' ? '' : null);
        return hubUrl === null ? null : qaRunVideoLink(currentDbHandle(), hubUrl, project.id, to);
      }),
      onBranchRenamed: async (to) => {
        await recordRenamedPushBranch({ stmts, session, sourcePath, from: pushBranch, to });
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // A hook that ran and refused the push is the project's answer, whatever it printed.
    const transient = !(err instanceof PrePushHookError) && isTransientLocalError(err);
    console.error(
      `[finalize-push] github_push_5xx run=${run.id} branch=${pushBranch} project=${project.id}` +
        `${transient ? ' (transient)' : ''}: ${msg}`,
    );
    // The validated result is still good: park the run again so it can be
    // pushed, by automation or a person, without a new Finalize run.
    if (transient && !bypassedGates && returnToReadyToPush(stmts, run.id)) {
      broadcast({
        type: 'finalize_run_phase_changed',
        run_id: run.id,
        session_id: session.id,
        phase: null,
        status: 'ready_to_push',
      });
      return {
        ok: false,
        httpStatus: 503,
        error: 'push_transient_failure',
        message: `Push failed: ${msg}`,
        transient: true,
      };
    }
    try {
      stmts.failFinalizeRun.run('infra_error', 'github_push_5xx', run.id);
    } catch {
      /* best-effort */
    }
    broadcast({
      type: 'finalize_run_phase_changed',
      run_id: run.id,
      session_id: session.id,
      phase: null,
      status: 'infra_error',
      failure_reason: 'github_push_5xx',
    });
    broadcast({
      type: 'finalize_run_completed',
      run_id: run.id,
      session_id: session.id,
      status: 'infra_error',
    });
    return {
      ok: false,
      httpStatus: 502,
      error: 'github_push_5xx',
      message: `Push failed: ${msg}`,
    };
  }

  if (!pushResult.prUrl) {
    console.error(
      `[finalize-push] github_push_5xx run=${run.id} branch=${pushBranch} project=${project.id}: push step returned no PR URL`,
    );
    // The run was claimed (status pushing); end it so Finalize is not left active.
    try {
      stmts.failFinalizeRun.run('infra_error', 'github_push_5xx', run.id);
    } catch {
      /* best-effort */
    }
    broadcast({
      type: 'finalize_run_completed',
      run_id: run.id,
      session_id: session.id,
      status: 'infra_error',
    });
    return {
      ok: false,
      httpStatus: 502,
      error: 'github_push_5xx',
      message: 'Push step returned no PR URL.',
    };
  }

  try {
    writeFinalizeRunPrUrl({ stmts: stmts as Stmts }, { runId: run.id, prUrl: pushResult.prUrl });
    stmts.markFinalizeRunPushed.run(run.id);
    stampPushedAutomationLevel(
      stmts as Stmts,
      run.id,
      session,
      args.automated === true || args.standsInForAutomation === true,
    );
    lockSessionAfterFinalizePush(stmts as Stmts, session.id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[finalize-push] persist_failed run=${run.id} branch=${pushBranch} project=${project.id}: ${msg}`,
    );
    return {
      ok: false,
      httpStatus: 500,
      error: 'persist_failed',
      message: msg,
    };
  }

  // The session is now locked in ask mode and will never ship again — its
  // background shells go with it. Awaited so the "pushed" broadcast below
  // cannot beat a still-armed shell into dispatching a wake turn.
  //
  // Guarded even though the callee documents itself as non-throwing: past this
  // line the push is persisted and the PR is open on GitHub, so *nothing*
  // cosmetic may turn it into a reported failure. This is the layer that makes
  // that true independently of the callee's contract holding.
  await stopBackgroundShellsAfterFinalizePush(deps, session.id).catch((err: unknown) => {
    console.warn(
      `[finalize-push] background-shell teardown threw run=${run.id} session=${session.id}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  });

  broadcast({
    type: 'finalize_run_phase_changed',
    run_id: run.id,
    session_id: session.id,
    phase: 'push',
    status: 'pushed',
  });
  broadcast({
    type: 'finalize_run_completed',
    run_id: run.id,
    session_id: session.id,
    status: 'pushed',
    pr_url: pushResult.prUrl,
  });

  writeFinalizeRunTerminalTimeline(
    { stmts: stmts as Stmts, broadcast },
    {
      sessionId: session.id,
      runId: run.id,
      status: 'pushed',
      round: readFinalizeLoopRound(run),
      bypassedGates,
      baseDrifted: args.baseDrifted ?? false,
      prUrl: pushResult.prUrl,
    },
  );

  try {
    lifecycle.onPushed({
      runId: run.id,
      prUrl: pushResult.prUrl,
      triggerSource: run.trigger_source,
    });
  } catch {
    /* cosmetic */
  }

  // Mirror a passing Finalize review onto the native PR as an `approved`
  // review so a PR that was sitting at `changes_requested` (e.g. a Resolve PR
  // session) reflects that it passed review. Best-effort, never throws.
  postFinalizeApprovalReview({
    deps,
    project,
    run,
    session,
    prUrl: pushResult.prUrl,
    bypassedGates,
  });

  return { ok: true, prUrl: pushResult.prUrl };
}

/**
 * Push an approved finalize run to GitHub and open the PR.
 */
/**
 * Runs inside {@link runFinalizePush} in this process, by run id. Every write
 * of `status = 'pushing'` happens inside it, so a row at `pushing` whose run
 * is not here ended without recording its result (the status write failed,
 * or the Hub restarted).
 */
const pushesInProgress = new Map<string, number>();

export function isFinalizeRunPushInProgress(runId: string): boolean {
  return (pushesInProgress.get(runId) ?? 0) > 0;
}

/**
 * Run a push holding the session worktree lock, the one the branch picker,
 * turn-end branch following, turn start and Finalize take. The push reads
 * HEAD and then the checked-out branch in separate steps; a branch switch
 * or a Finalize rebase or fix turn between them would pair one checkout's
 * commit with another's name, so no push runs without the lock.
 *
 * - Another push of this session is shipping: refused as in flight.
 * - Finalize holds it: a person's push is refused (`finalize_active`);
 *   automation's push waits for the run to settle. Automation pushes are
 *   started fire-and-forget, so Finalize never waits on one, and Finalize
 *   never takes the landing lock an automated push holds while it waits.
 * - Anything else (a branch switch, turn start, branch follow) is short and
 *   is waited for.
 */
async function withSessionPushLock(
  sessionId: string,
  automated: boolean,
  fn: () => Promise<FinalizePushOutcome>,
): Promise<FinalizePushOutcome> {
  const owner = getSessionWorktreeLockOwner(sessionId);
  if (owner === 'push') {
    return {
      ok: false,
      httpStatus: 409,
      error: 'push_in_flight',
      message: 'Another push for this session is in progress.',
    };
  }
  if (owner === 'finalize' && !automated) {
    return {
      ok: false,
      httpStatus: 409,
      error: 'finalize_active',
      message: 'Finalize is running for this session. Push when it finishes, or stop it first.',
    };
  }
  await acquireSessionWorktreeLock(sessionId, 'push');
  try {
    return await fn();
  } finally {
    releaseSessionWorktreeLock(sessionId, 'push');
  }
}

export async function runFinalizePush(args: RunFinalizePushArgs): Promise<FinalizePushOutcome> {
  const id = args.run.id;
  pushesInProgress.set(id, (pushesInProgress.get(id) ?? 0) + 1);
  try {
    return await withSessionPushLock(args.session.id, args.automated === true, () =>
      runFinalizePushInner(args),
    );
  } finally {
    const left = (pushesInProgress.get(id) ?? 1) - 1;
    if (left > 0) pushesInProgress.set(id, left);
    else pushesInProgress.delete(id);
  }
}

async function runFinalizePushInner(args: RunFinalizePushArgs): Promise<FinalizePushOutcome> {
  const { deps, project, run, card, session, force = false } = args;
  const resolveHead = args.resolveHeadSha ?? defaultResolveHeadSha;

  if (isSpikeSession(deps.stmts as Stmts, session, card)) {
    return {
      ok: false,
      httpStatus: 409,
      error: SPIKE_SESSION_SHIP_ERROR,
      message: SPIKE_SESSION_SHIP_MESSAGE,
    };
  }

  if (run.status === 'pushed') {
    return {
      ok: false,
      httpStatus: 409,
      error: 'already_pushed',
      message: 'This run has already been pushed.',
    };
  }

  // A cancelled run is never pushable, including via `force` — Stop is
  // authoritative. This is the backstop for the orchestrator's abort
  // checkpoints: even if a push is dispatched against a stale run object, the
  // cancel must win.
  if (run.status === 'cancelled') {
    return {
      ok: false,
      httpStatus: 409,
      error: 'cancelled',
      message: 'This run was cancelled and cannot be pushed.',
    };
  }

  // Allow a retry after the push step itself failed (auto-push / lease /
  // remote blip). Gates already passed — `validated_head_sha` is the proof —
  // so requiring a full Finalize re-run would only re-burn CI for a ship
  // that already cleared review + checks.
  const pushRetryable =
    run.status === 'infra_error' && run.phase === 'push' && !!run.validated_head_sha;
  if (!force && run.status !== 'ready_to_push' && !pushRetryable) {
    return {
      ok: false,
      httpStatus: 409,
      error: 'not_ready_to_push',
      message: `Run is ${run.status}; only ready_to_push runs can be pushed.`,
    };
  }
  if (!session.worktree_path || !session.worktree_branch) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'no_worktree',
      message: 'Session has no worktree.',
    };
  }

  if (sessionIsLockedAfterFinalizePush(deps.stmts as Stmts, session)) {
    return {
      ok: false,
      httpStatus: 409,
      error: POST_FINALIZE_PUSH_LOCK_ERROR,
      message: POST_FINALIZE_PUSH_LOCK_MESSAGE,
    };
  }

  const gateBase = resolveFinalizeGateBase({
    card,
    session: await settleSessionRetarget({
      session,
      clear: () => (deps.stmts as Stmts).clearSessionPendingRetarget.run(session.id),
    }),
    worktreePath: session.worktree_path,
    getEpic: (epicId) => deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined,
  });
  // `requirePushableHead`: this is the ship gate, so it must judge HEAD, not the
  // working tree. A session that staged its work without committing has a dirty
  // worktree and an empty HEAD; without this the dirty-worktree shortcut passes
  // the gate and pushes a branch identical to base (zero-diff PR, then a
  // zero-diff merge under auto-merge automation).
  const committable = await getSessionCommittableChanges(
    await sessionWorktreeIoFor(session.id, session.worktree_path),
    { base: gateBase, requirePushableHead: true },
  );
  if (!committable.ok) {
    return {
      ok: false,
      httpStatus: 400,
      error: committable.error,
      message: committable.message,
    };
  }

  const ensured = await ensurePushSourcePath({ deps, run, session });
  if (!ensured.ok) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'no_worktree',
      message: ensured.message,
      transient: ensured.transient,
    };
  }
  const sourcePath = ensured.path;

  const busy = refuseWhileTurnRuns(deps, session.id, args.automated === true);
  if (busy) return busy;
  const source = await resolvePushSource({
    sourcePath,
    storedBranch: session.worktree_branch,
    label: `run=${run.id}`,
    resolveCurrentBranch: args.resolveCurrentBranch ?? defaultResolveCurrentBranch,
    resolveHeadSha: resolveHead,
  });
  if (!source.ok) return source;
  const pushBranch = source.branch;
  const currentHead = source.headSha;

  if (!force) {
    const moveCheck = sessionMoveCheck(session, sourcePath);
    switch (moveCheck.status) {
      case 'shared':
        break;
      case 'unverified':
        return {
          ok: false,
          httpStatus: 409,
          error: 'session_head_unverified',
          message:
            `Could not verify the session still matches the materialized checkout ` +
            `(${moveCheck.reason}). Click Finalize Code Changes again.`,
        };
      default: {
        const _exhaustive: never = moveCheck;
        return _exhaustive;
      }
    }
  }

  // Serialize the whole check-through-landing sequence on (project, base).
  // The drift check alone is check-then-act: two runs can both read the same
  // base as clean and both land on it. Holding this lock means the second run
  // only evaluates drift once the first has finished landing, so it sees the
  // base the first one produced. Re-entrant by run id — the automation path
  // takes the same lock around push + auto-merge before calling in here.
  const lockBaseBranch = await resolveFinalizeBaseBranchForCard({
    card,
    session,
    worktreePath: sourcePath,
    getEpic: (epicId) => deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined,
  });
  // Refuse an unsafe branch before the run is claimed: every refusal from
  // here on must leave the run as it found it.
  const branchRefusal = await refuseUnsafePushBranch({
    stmts: deps.stmts,
    card,
    session,
    sourcePath,
    pushBranch,
    resolveDefaultBranch: args.resolveDefaultBranch,
  });
  if (branchRefusal) return branchRefusal;

  const lock = await acquirePushLock({
    stmts: deps.stmts as PushLockStmts,
    projectId: project.id,
    baseBranch: lockBaseBranch,
    holderRunId: run.id,
    ...(args.pushLock ?? {}),
  });
  if (!lock.ok) {
    console.warn(
      `[finalize-push] refused push run=${run.id}: landing lock for ${project.id}/${lockBaseBranch} ` +
        `held by run=${lock.heldBy ?? 'unknown'}`,
    );
    return {
      ok: false,
      httpStatus: 409,
      error: PUSH_LOCK_BUSY_ERROR,
      message: PUSH_LOCK_BUSY_MESSAGE,
    };
  }
  try {
    let validatedHeadSha = currentHead;
    let baseDrifted = false;
    if (!force) {
      const { baselineSha, reviewerVerdict } = resolveSessionPushGateSignals({
        stmts: deps.stmts as Stmts,
        run,
        sessionId: session.id,
        currentHead,
      });
      const gate = evaluatePushGate({
        stepStatus: 'success',
        reviewerVerdict,
        headBeforePhases: baselineSha,
        headAtPushGate: currentHead,
      });
      if (gate.kind === 'refuse') {
        return {
          ok: false,
          httpStatus: 409,
          error: gate.refusalCode,
          message:
            gate.refusalCode === 'head_sha_moved'
              ? 'HEAD changed since checks passed. Click Finalize Code Changes again to re-run review and tests.'
              : gate.detail,
        };
      }
      validatedHeadSha = gate.validatedHeadSha;
    }
    // Every automated push comes through here, so this is where a result that
    // changed since the caller looked, or a new caller, is caught.
    if (args.automated) {
      const withheld = qaRefusesAutomatedPush(
        deps.stmts as Stmts,
        project,
        (deps.stmts.getFinalizeRun.get(run.id) as FinalizeRunRow | undefined) ?? run,
        validatedHeadSha,
      );
      if (withheld) {
        return { ok: false, httpStatus: 409, error: 'qa_withheld', message: withheld };
      }
    }

    // The base can move between parking at ready_to_push and this push — that
    // window is minutes to hours, and two sessions landing in it is exactly
    // how a project ends up with two branches that were each green alone and
    // broken together. A base that still merges cleanly passes; only one that
    // collides with this branch (base-drift.ts) is stale.
    //
    // Evaluated on the forced path too. `force` means "I accept shipping
    // without review and checks", which is a statement about THIS branch;
    // whether the base moved underneath is a fact about the repository that
    // the operator still deserves to see. A forced push is not blocked by it
    // (Push Anyway has to remain an escape hatch), but it is logged and carried into the
    // timeline entry so the push is never silently stale.
    const driftPolicy = resolveBaseDriftPolicy(project.baseDrift);
    const drift = await inspectBaseDrift({
      worktreePath: sourcePath,
      baseBranch: lockBaseBranch,
      validatedBaseSha: run.validated_base_sha ?? null,
      headSha: validatedHeadSha,
      hazardPaths: driftPolicy.hazardPaths,
      git: args.inspectBaseDriftGit,
      onWarn: (message) =>
        console.warn(`[finalize-push] base drift check degraded run=${run.id}: ${message}`),
    });
    // A project whose base-drift policy is `off` has accepted shipping over
    // colliding base movement; treat it like a forced push for this check.
    const driftAccepted = driftPolicy.mode === 'off';
    if (drift.kind === 'stale') {
      if (!force && !driftAccepted) {
        console.warn(`[finalize-push] refused push run=${run.id}: ${drift.detail}`);
        return {
          ok: false,
          httpStatus: 409,
          error: BASE_BRANCH_MOVED_ERROR,
          message: BASE_BRANCH_MOVED_MESSAGE,
        };
      }
      baseDrifted = true;
      console.warn(
        `[finalize-push] ${force ? 'forced push' : 'push (base drift policy off)'} run=${run.id} ` +
          `proceeding over base drift: ${drift.detail}`,
      );
    }

    if (!force && !driftAccepted) {
      const due = await cleanMergeJobsDueAtPush({
        run,
        worktreePath: sourcePath,
        drift,
        loadConfig: async () => {
          const { parseResult } = await resolveCiConfig(
            {
              loadCommitted: loadCiConfigFromFile,
              readServerConfig: (scope) =>
                getServerCiConfig(
                  deps.stmts as Stmts,
                  project.id,
                  scope === 'personal' ? run.triggered_by_user_id : null,
                )?.yaml_text ?? null,
            },
            {
              committedPath: path.join(sourcePath, DEFAULT_CI_CONFIG_RELATIVE_PATH),
              hasUser: Boolean(run.triggered_by_user_id),
            },
          );
          return parseResult;
        },
        onWarn: (message) => console.warn(`[finalize-push] run=${run.id}: ${message}`),
      });
      if (due) {
        console.warn(`[finalize-push] refused push run=${run.id}: ${drift.detail}, not checked`);
        return {
          ok: false,
          httpStatus: 409,
          error: CLEAN_MERGE_UNCHECKED_ERROR,
          message: cleanMergeUncheckedMessage(due, false),
          cleanMergeJobs: due,
        };
      }
    }

    if (run.status === 'ready_to_push' || pushRetryable) {
      const claim = deps.stmts.claimFinalizeRunPush.run(run.id, validatedHeadSha);
      if (claim.changes === 0) {
        const fresh = deps.stmts.getFinalizeRun.get(run.id) as FinalizeRunRow | undefined;
        const status = fresh?.status ?? 'unknown';
        const peer = deps.stmts.getFinalizePushPeerForSessionHead.get(
          run.id,
          session.id,
          validatedHeadSha,
        ) as FinalizeRunRow | undefined;
        if (peer?.status === 'pushed' && peer.pr_url) {
          try {
            writeFinalizeRunPrUrl(
              { stmts: deps.stmts as Stmts },
              { runId: run.id, prUrl: peer.pr_url },
            );
            deps.stmts.markFinalizeRunPushed.run(run.id);
            stampPushedAutomationLevel(
              deps.stmts as Stmts,
              run.id,
              session,
              args.automated === true || args.standsInForAutomation === true,
            );
            lockSessionAfterFinalizePush(deps.stmts as Stmts, session.id);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
              ok: false,
              httpStatus: 500,
              error: 'persist_failed',
              message: msg,
            };
          }
          // Adopting a peer's push locks this session too, so its shells are
          // just as dead as the pushing run's. Guarded for the same reason as the
          // primary push path: the peer's PR already exists.
          await stopBackgroundShellsAfterFinalizePush(deps, session.id).catch((err: unknown) => {
            console.warn(
              `[finalize-push] background-shell teardown threw run=${run.id} session=${session.id}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
          deps.broadcast({
            type: 'finalize_run_phase_changed',
            run_id: run.id,
            session_id: session.id,
            phase: 'push',
            status: 'pushed',
          });
          deps.broadcast({
            type: 'finalize_run_completed',
            run_id: run.id,
            session_id: session.id,
            status: 'pushed',
            pr_url: peer.pr_url,
          });
          try {
            const lifecycle =
              args.cardLifecycle ??
              buildOrchestratorDeps(deps, card, project.id).cardLifecycle ??
              NOOP_CARD_LIFECYCLE;
            lifecycle.onPushed({
              runId: run.id,
              prUrl: peer.pr_url,
              triggerSource: run.trigger_source,
            });
          } catch {
            /* cosmetic */
          }
          return { ok: true, prUrl: peer.pr_url };
        }
        return {
          ok: false,
          httpStatus: 409,
          error:
            status === 'pushed' || peer?.status === 'pushed' ? 'already_pushed' : 'push_in_flight',
          message:
            status === 'pushed' || peer?.status === 'pushed'
              ? 'This validated head has already been pushed.'
              : `Run is already being pushed (${peer?.status ?? status}).`,
        };
      }
    }

    return await executePush({
      deps,
      project,
      run,
      card,
      session,
      validatedHeadSha,
      pushBranch,
      // A forced push skips the review + checks gate; a ready_to_push push
      // (force=false) cleared it. This drives the timeline warning.
      bypassedGates: force,
      automated: args.automated,
      standsInForAutomation: args.standsInForAutomation,
      baseDrifted,
      pushAndCreatePr: args.pushAndCreatePr,
      lifecycle: args.cardLifecycle,
    });
  } finally {
    lock.handle.release();
  }
}

export interface RunSessionPushArgs {
  deps: RouteDeps;
  project: Project;
  session: SessionRow;
  card: KanbanCardRow;
  pushAndCreatePr?: PushAndCreatePrFn;
  /** Resolve the worktree HEAD SHA (injectable for tests). */
  /** Resolve a commit in the worktree (`ref` defaults to HEAD; injectable for tests). */
  resolveHeadSha?: (worktreePath: string, ref?: string) => Promise<string>;
  /** Resolve the worktree's checked-out branch (injectable for tests). */
  resolveCurrentBranch?: (worktreePath: string) => Promise<string | null>;
  /** Resolve the repository default branch (injectable for tests). */
  resolveDefaultBranch?: (worktreePath: string) => Promise<string | null>;
}

/**
 * Push a session worktree to GitHub without an existing finalize run row.
 * Used when the operator clicks Push before running Finalize.
 */
export async function runSessionPushToGithub(
  args: RunSessionPushArgs,
): Promise<FinalizePushOutcome> {
  return withSessionPushLock(args.session.id, false, () => runSessionPushToGithubInner(args));
}

async function runSessionPushToGithubInner(args: RunSessionPushArgs): Promise<FinalizePushOutcome> {
  const { deps, project, session, card } = args;
  const resolveHead = args.resolveHeadSha ?? defaultResolveHeadSha;
  if (isSpikeSession(deps.stmts as Stmts, session, card)) {
    return {
      ok: false,
      httpStatus: 409,
      error: SPIKE_SESSION_SHIP_ERROR,
      message: SPIKE_SESSION_SHIP_MESSAGE,
    };
  }
  if (sessionIsLockedAfterFinalizePush(deps.stmts as Stmts, session)) {
    return {
      ok: false,
      httpStatus: 409,
      error: POST_FINALIZE_PUSH_LOCK_ERROR,
      message: POST_FINALIZE_PUSH_LOCK_MESSAGE,
    };
  }
  if (!session.worktree_path || !session.worktree_branch) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'no_worktree',
      message: 'Session has no worktree.',
    };
  }

  const gateBase = resolveFinalizeGateBase({
    card,
    session: await settleSessionRetarget({
      session,
      clear: () => (deps.stmts as Stmts).clearSessionPendingRetarget.run(session.id),
    }),
    worktreePath: session.worktree_path,
    getEpic: (epicId) => deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined,
  });
  // `requirePushableHead`: this is the ship gate, so it must judge HEAD, not the
  // working tree. A session that staged its work without committing has a dirty
  // worktree and an empty HEAD; without this the dirty-worktree shortcut passes
  // the gate and pushes a branch identical to base (zero-diff PR, then a
  // zero-diff merge under auto-merge automation).
  const committable = await getSessionCommittableChanges(
    await sessionWorktreeIoFor(session.id, session.worktree_path),
    { base: gateBase, requirePushableHead: true },
  );
  if (!committable.ok) {
    return {
      ok: false,
      httpStatus: 400,
      error: committable.error,
      message: committable.message,
    };
  }

  const runId = `session-push-${uuidv4()}`;
  let source: FinalizeSource;
  try {
    source = await acquireFinalizeSource({
      runId,
      sessionId: session.id,
      worktreePath: session.worktree_path,
      branch: session.worktree_branch,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      httpStatus: 500,
      error: 'no_worktree',
      message: `Could not read the session's code to push: ${msg}`,
    };
  }
  const sourcePath = source.path;

  const busy = refuseWhileTurnRuns(deps, session.id, false);
  if (busy) return busy;
  const pushSource = await resolvePushSource({
    sourcePath,
    storedBranch: session.worktree_branch,
    label: `session=${session.id}`,
    resolveCurrentBranch: args.resolveCurrentBranch ?? defaultResolveCurrentBranch,
    resolveHeadSha: resolveHead,
  });
  if (!pushSource.ok) return pushSource;
  const pushBranch = pushSource.branch;
  const currentHead = pushSource.headSha;
  const baseRefusal = await refuseUnsafePushBranch({
    stmts: deps.stmts,
    card,
    session,
    sourcePath,
    pushBranch,
    resolveDefaultBranch: args.resolveDefaultBranch,
  });
  if (baseRefusal) return baseRefusal;

  const pushFn =
    args.pushAndCreatePr ??
    createPushAndCreatePr({ config: deps.config, titleHooks: createPrTitleHooks(deps) });
  try {
    const baseBranch = await resolveFinalizeBaseBranchForCard({
      card,
      session,
      worktreePath: sourcePath,
      getEpic: (epicId) => deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined,
    });
    // See above: native-PR attribution applies only to Agent Hub-hosted rows;
    // GitHub-backed projects must not fail attribution before their push runs.
    const authorUserId =
      project.gitHost === 'agenthub'
        ? resolveNativePrAuthorUserId({ sessionId: session.id })
        : null;
    const pushResult = await pushFn({
      runId,
      worktreePath: sourcePath,
      branch: pushBranch,
      baseBranch,
      headSha: currentHead,
      card,
      project,
      sessionId: session.id,
      authorUserId,
      onBranchRenamed: (to) =>
        recordRenamedPushBranch({
          stmts: deps.stmts,
          session,
          sourcePath,
          from: pushBranch,
          to,
        }),
    });
    if (!pushResult.prUrl) {
      console.error(
        `[finalize-push] github_push_5xx session=${session.id} branch=${pushBranch} project=${project.id}: push step returned no PR URL`,
      );
      return {
        ok: false,
        httpStatus: 502,
        error: 'github_push_5xx',
        message: 'Push step returned no PR URL.',
      };
    }
    // No finalize run existed, so review + checks never ran. Record a terminal
    // timeline message marked bypassedGates so the session surfaces an amber
    // "pushed without tests or review" warning instead of silently succeeding.
    writeFinalizeRunTerminalTimeline(
      { stmts: deps.stmts as Stmts, broadcast: deps.broadcast },
      {
        sessionId: session.id,
        runId,
        status: 'pushed',
        bypassedGates: true,
        prUrl: pushResult.prUrl,
      },
    );
    return { ok: true, prUrl: pushResult.prUrl };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[finalize-push] github_push_5xx session=${session.id} branch=${pushBranch} project=${project.id}: ${msg}`,
    );
    return {
      ok: false,
      httpStatus: 502,
      error: 'github_push_5xx',
      message: `Push failed: ${msg}`,
    };
  }
}
