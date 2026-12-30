import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePushGateBaseline, runFinalizePush, runSessionPushToGithub } from './push-run.js';
import { beginTurnTail, endTurnTail } from '../session-turn-tail.js';
import {
  releaseSessionWorktreeLock,
  setSessionWorktreeLockReleasedHook,
  tryAcquireSessionWorktreeLock,
} from '../session-worktree-lock.js';
import { resolveNativePrAuthorUserId } from '../native-pr/author-user.js';
import { getSessionCommittableChanges } from './worktree-changes.js';
import { PrePushHookError } from './pre-push-hook.js';
import type { FinalizeRunRow, KanbanCardRow, Project, SessionRow } from '../types.js';

vi.mock('./worktree-changes.js', () => ({
  getSessionCommittableChanges: vi
    .fn()
    .mockResolvedValue({ ok: true, changes: { hasUnpushed: true } }),
}));

vi.mock('../native-pr/author-user.js', () => ({
  resolveNativePrAuthorUserId: vi.fn(() => 'u1'),
  isKnownHubUserId: vi.fn(() => true),
}));

const baseRun = (): FinalizeRunRow =>
  ({
    id: 'run-1',
    card_id: 'card-1',
    session_id: 'sess-1',
    project_id: 'proj-1',
    branch: 'feature/x',
    head_sha: 'abc123',
    idempotency_key: 'idem',
    status: 'ready_to_push',
    phase: null,
    trigger_source: 'ui_button',
    worktree_path: '/tmp/wt',
    triggered_by_user_id: 'u1',
    author_name: 'Test',
    author_email: 'test@example.com',
    reviewer_verdict: 'approved',
    failure_reason: null,
    failed_step_index: null,
    failed_step_name: null,
    failed_step_exit_code: null,
    retry_of_run_id: null,
    active_seconds_consumed: 0,
    started_at: 1,
    ended_at: null,
    pr_url: null,
    validated_head_sha: null,
  }) as FinalizeRunRow;

const card = { id: 'card-1', pr_base_branch: 'main' } as KanbanCardRow;
const session = {
  id: 'sess-1',
  worktree_path: '/tmp/wt',
  worktree_branch: 'feature/x',
} as SessionRow;
const project = { id: 'proj-1', githubRepo: 'o/r' } as Project;

function makeDeps() {
  const broadcast = vi.fn();
  const addMessage = { run: vi.fn() };
  return {
    deps: {
      stmts: {
        updateFinalizeRunPhase: { run: vi.fn() },
        claimFinalizeRunPush: { run: vi.fn(() => ({ changes: 1 })) },
        failFinalizeRun: { run: vi.fn() },
        markFinalizeRunPushed: { run: vi.fn() },
        updateSessionAskMode: { run: vi.fn() },
        updateSessionFinalizeAutomation: { run: vi.fn() },
        updateFinalizeRunPrUrl: { run: vi.fn() },
        getFinalizeRun: { get: vi.fn(() => ({ ...baseRun(), status: 'pushing' })) },
        getFinalizePushPeerForSessionHead: { get: vi.fn(() => undefined) },
        getLatestFinalizeRunForSession: { get: vi.fn(() => undefined) },
        getPushedFinalizeRunForSession: { get: vi.fn(() => undefined) },
        getLatestChecksRunForSession: { get: vi.fn(() => baseRun()) },
        getLatestReviewRunForSession: { get: vi.fn(() => baseRun()) },
        // Timeline-message writes (terminal block) need these.
        addMessage,
        touchSession: { run: vi.fn() },
        getMessageById: { get: vi.fn(() => undefined) },
        getKanbanEpic: { get: vi.fn(() => undefined) },
      },
      broadcast,
      config: {},
      findAgent: vi.fn(),
    },
    broadcast,
    addMessage,
  };
}

/** Pull the parsed metadata from the last `finalize_run_terminal` timeline write. */
function lastTerminalMetadata(addMessage: { run: { mock: { calls: unknown[][] } } }) {
  const calls = addMessage.run.mock.calls;
  for (let i = calls.length - 1; i >= 0; i--) {
    const meta = JSON.parse(calls[i][7] as string);
    if (meta.kind === 'finalize_run_terminal') return meta;
  }
  return null;
}

describe('runFinalizePush push step failures', () => {
  const eagain = () =>
    new Error('git push failed', {
      cause: Object.assign(new Error('spawn git EAGAIN'), { code: 'EAGAIN' }),
    });

  async function pushFailingWith(err: Error, force = false) {
    const { deps } = makeDeps();
    const giveBack = { run: vi.fn(() => ({ changes: 1 })) };
    const outcome = await runFinalizePush({
      deps: {
        ...deps,
        stmts: { ...deps.stmts, returnFinalizeRunToReadyToPush: giveBack },
      } as never,
      project,
      run: baseRun(),
      card,
      session,
      force,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockRejectedValue(err),
    });
    return { outcome, giveBack, fail: deps.stmts.failFinalizeRun };
  }

  it('parks the run again when this machine failed', async () => {
    const { outcome, giveBack, fail } = await pushFailingWith(eagain());
    expect(outcome).toMatchObject({ ok: false, error: 'push_transient_failure', transient: true });
    expect(giveBack.run).toHaveBeenCalledWith('run-1');
    expect(fail.run).not.toHaveBeenCalled();
  });

  it('ends the run on a permanent failure', async () => {
    const { outcome, giveBack, fail } = await pushFailingWith(new Error('rejected (stale info)'));
    expect(outcome).toMatchObject({ ok: false, error: 'github_push_5xx' });
    expect(giveBack.run).not.toHaveBeenCalled();
    expect(fail.run).toHaveBeenCalledWith('infra_error', 'github_push_5xx', 'run-1');
  });

  it('never parks a push that skipped the gates as passed', async () => {
    const { giveBack, fail } = await pushFailingWith(eagain(), true);
    expect(giveBack.run).not.toHaveBeenCalled();
    expect(fail.run).toHaveBeenCalled();
  });

  it('treats a pre-push hook refusal as permanent whatever it printed', async () => {
    const { giveBack } = await pushFailingWith(new PrePushHookError('Cannot fork', null));
    expect(giveBack.run).not.toHaveBeenCalled();
  });
});

describe('runFinalizePush native-PR attribution gating', () => {
  it('does not resolve native-PR attribution for a GitHub-backed project (passes authorUserId=null)', async () => {
    // Regression: native-PR author attribution applies ONLY to Agent
    // Hub-hosted PR rows. For a GitHub project, resolving it before pushFn
    // could fail an auth-enabled/userless session in resolveNativePrAuthorUserId
    // even though GitHub PR creation needs no Hub author.
    const { deps } = makeDeps();
    const mockResolve = vi.mocked(resolveNativePrAuthorUserId);
    mockResolve.mockClear();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });
    const githubProject = { id: 'proj-1', githubRepo: 'o/r' } as Project; // no gitHost

    const outcome = await runFinalizePush({
      deps: deps as never,
      project: githubProject,
      run: baseRun(),
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    expect(mockResolve).not.toHaveBeenCalled();
    expect(pushAndCreatePr.mock.calls[0]![0]).toMatchObject({ authorUserId: null });
  });

  it('resolves native-PR attribution for an Agent Hub-hosted project', async () => {
    const { deps } = makeDeps();
    const mockResolve = vi.mocked(resolveNativePrAuthorUserId);
    mockResolve.mockClear();
    mockResolve.mockReturnValue('u1');
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: '/projects/proj-1/pulls/1' });
    const hostedProject = { id: 'proj-1', gitHost: 'agenthub' } as Project;

    const outcome = await runFinalizePush({
      deps: deps as never,
      project: hostedProject,
      run: baseRun(),
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    expect(mockResolve).toHaveBeenCalledOnce();
    expect(pushAndCreatePr.mock.calls[0]![0]).toMatchObject({ authorUserId: 'u1' });
  });
});

describe('runFinalizePush force', () => {
  it('allows push when force=true even if status is dispatching', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });
    const run = {
      ...baseRun(),
      status: 'dispatching' as const,
      reviewer_verdict: 'changes_requested' as const,
    };

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run,
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    expect(pushAndCreatePr).toHaveBeenCalledOnce();
  });

  it('refuses a cancelled run even with force=true', async () => {
    // Regression: pressing Stop during Finalize must be authoritative. A
    // cancelled run is never pushable, including via the force bypass, so a
    // stale push dispatch can never ship a run the user stopped.
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn();
    const run = { ...baseRun(), status: 'cancelled' as const };

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run,
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBe('cancelled');
      expect(outcome.httpStatus).toBe(409);
    }
    expect(pushAndCreatePr).not.toHaveBeenCalled();
  });

  it('rejects push without force when not ready_to_push', async () => {
    const { deps } = makeDeps();
    const run = { ...baseRun(), status: 'running' as const };

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run,
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn(),
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBe('not_ready_to_push');
    }
  });

  it('retries push after infra_error on the push phase without force', async () => {
    const { deps } = makeDeps();
    const run = {
      ...baseRun(),
      status: 'infra_error' as const,
      phase: 'push' as const,
      validated_head_sha: 'abc123',
      failure_reason: 'github_push_5xx',
    };
    (deps.stmts.claimFinalizeRunPush.run as ReturnType<typeof vi.fn>).mockReturnValue({
      changes: 1,
    });
    const pushAndCreatePr = vi.fn().mockResolvedValue({
      prUrl: 'https://github.com/o/r/pull/99',
    });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run,
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome).toEqual({ ok: true, prUrl: 'https://github.com/o/r/pull/99' });
    expect(deps.stmts.claimFinalizeRunPush.run).toHaveBeenCalledWith(run.id, 'abc123');
    expect(pushAndCreatePr).toHaveBeenCalled();
  });

  it('claims ready_to_push before GitHub work so duplicate push callers cannot create duplicate PRs', async () => {
    const { deps } = makeDeps();
    let releasePush: () => void = () => {};
    let markStarted: () => void = () => {};
    const firstPushStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const pushAndCreatePr = vi.fn(
      () =>
        new Promise<{ prUrl: string }>((resolvePush) => {
          markStarted();
          releasePush = () => resolvePush({ prUrl: 'https://github.com/o/r/pull/10' });
        }),
    );
    (deps.stmts.claimFinalizeRunPush.run as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce({ changes: 1 })
      .mockReturnValueOnce({ changes: 0 });
    (deps.stmts.getFinalizeRun.get as ReturnType<typeof vi.fn>).mockReturnValue({
      ...baseRun(),
      status: 'pushing',
    });

    const first = runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
      pushAndCreatePr,
    });

    await firstPushStarted;

    const second = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
      pushAndCreatePr,
    });

    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error).toBe('push_in_flight');
    }
    expect(pushAndCreatePr).toHaveBeenCalledOnce();
    releasePush();
    await expect(first).resolves.toMatchObject({
      ok: true,
      prUrl: 'https://github.com/o/r/pull/10',
    });
  });

  it('locks the session in ask mode after a successful Finalize push', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    expect(deps.stmts.updateSessionAskMode.run).toHaveBeenCalledWith(1, 'sess-1');
    expect(deps.stmts.updateSessionFinalizeAutomation.run).toHaveBeenCalledWith('manual', 'sess-1');
  });

  it('refuses a follow-up Finalize push after the session already pushed code', async () => {
    const { deps } = makeDeps();
    (deps.stmts.getPushedFinalizeRunForSession.get as ReturnType<typeof vi.fn>).mockReturnValue({
      ...baseRun(),
      status: 'pushed',
    });
    const pushAndCreatePr = vi.fn();

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.httpStatus).toBe(409);
      expect(outcome.error).toBe('session_finalized_pushed');
    }
    expect(deps.stmts.claimFinalizeRunPush.run).not.toHaveBeenCalled();
    expect(pushAndCreatePr).not.toHaveBeenCalled();
  });

  it('does not push a second finalize run while another push for the session is in flight', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn();
    (deps.stmts.claimFinalizeRunPush.run as ReturnType<typeof vi.fn>).mockReturnValue({
      changes: 0,
    });
    (deps.stmts.getFinalizePushPeerForSessionHead.get as ReturnType<typeof vi.fn>).mockReturnValue({
      ...baseRun(),
      id: 'run-peer',
      status: 'pushing',
      validated_head_sha: 'older-head',
    });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: { ...baseRun(), id: 'run-2', validated_head_sha: 'abc123' },
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBe('push_in_flight');
    }
    expect(deps.stmts.claimFinalizeRunPush.run).toHaveBeenCalledWith('run-2', 'abc123');
    expect(deps.stmts.getFinalizePushPeerForSessionHead.get).toHaveBeenCalledWith(
      'run-2',
      'sess-1',
      'abc123',
    );
    expect(pushAndCreatePr).not.toHaveBeenCalled();
  });

  it('reuses an already pushed peer for the same session and validated head without pushing again', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn();
    const lifecycle = { onPushed: vi.fn() };
    (deps.stmts.claimFinalizeRunPush.run as ReturnType<typeof vi.fn>).mockReturnValue({
      changes: 0,
    });
    (deps.stmts.getFinalizePushPeerForSessionHead.get as ReturnType<typeof vi.fn>).mockReturnValue({
      ...baseRun(),
      id: 'run-peer',
      status: 'pushed',
      pr_url: 'https://github.com/o/r/pull/10',
      validated_head_sha: 'abc123',
    });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: { ...baseRun(), id: 'run-2', validated_head_sha: 'abc123' },
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
      pushAndCreatePr,
      cardLifecycle: lifecycle as never,
    });

    expect(outcome).toEqual({ ok: true, prUrl: 'https://github.com/o/r/pull/10' });
    expect(deps.stmts.updateFinalizeRunPrUrl.run).toHaveBeenCalledWith(
      'https://github.com/o/r/pull/10',
      'run-2',
    );
    expect(deps.stmts.markFinalizeRunPushed.run).toHaveBeenCalledWith('run-2');
    expect(lifecycle.onPushed).toHaveBeenCalledWith({
      runId: 'run-2',
      prUrl: 'https://github.com/o/r/pull/10',
      triggerSource: 'ui_button',
    });
    expect(pushAndCreatePr).not.toHaveBeenCalled();
  });
});

describe('bypassed-gates timeline', () => {
  it('marks a forced finalize push with bypassedGates=true', async () => {
    const { deps, addMessage } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });
    const run = {
      ...baseRun(),
      status: 'dispatching' as const,
      reviewer_verdict: 'changes_requested' as const,
    };

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run,
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    expect(lastTerminalMetadata(addMessage)?.bypassedGates).toBe(true);
  });

  it('marks a gated ready_to_push push with bypassedGates=false', async () => {
    const { deps, addMessage } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/2' });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(), // status: ready_to_push, reviewer approved
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    const meta = lastTerminalMetadata(addMessage);
    expect(meta?.status).toBe('pushed');
    expect(meta?.bypassedGates).toBe(false);
  });

  it('posts an approved native-PR review after a gated push to a hosted PR (regression)', async () => {
    // Regression: a Resolve-PR session that fixes a `changes_requested` PR and
    // passes Finalize review used to leave the PR stuck at CHANGES_REQUESTED —
    // the approval was never mirrored onto the native PR. A gated (non-forced)
    // push to a native PR must now post an `approved` review.
    const { deps } = makeDeps();
    const submitReview = vi.fn((_arg: Record<string, unknown>) => ({ review: {} }));
    (deps.stmts as Record<string, unknown>).listReviewerThreadsForRun = { all: vi.fn(() => []) };
    (deps as Record<string, unknown>).nativePr = { submitReview };
    const hostedProject = {
      id: 'proj-1',
      gitHost: 'agenthub',
      agents: [{ id: 'rev', name: 'Proj Reviewer', role: 'reviewer' }],
    } as unknown as Project;
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: '/projects/proj-1/pulls/7' });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project: hostedProject,
      run: baseRun(), // ready_to_push, reviewer approved
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    expect(submitReview).toHaveBeenCalledTimes(1);
    expect(submitReview.mock.calls[0]![0]).toMatchObject({
      number: 7,
      state: 'approved',
      reviewer: 'Proj Reviewer',
    });
  });

  it('does not post an approved review on a forced (gate-bypassed) push', async () => {
    const { deps } = makeDeps();
    const submitReview = vi.fn((_arg: Record<string, unknown>) => ({ review: {} }));
    (deps.stmts as Record<string, unknown>).listReviewerThreadsForRun = { all: vi.fn(() => []) };
    (deps as Record<string, unknown>).nativePr = { submitReview };
    const hostedProject = {
      id: 'proj-1',
      gitHost: 'agenthub',
      agents: [{ id: 'rev', name: 'Proj Reviewer', role: 'reviewer' }],
    } as unknown as Project;
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: '/projects/proj-1/pulls/8' });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project: hostedProject,
      run: { ...baseRun(), status: 'dispatching' as const },
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    expect(submitReview).not.toHaveBeenCalled();
  });

  it('marks a session push (no finalize run) with bypassedGates=true', async () => {
    const { deps, addMessage } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/3' });

    const outcome = await runSessionPushToGithub({
      deps: deps as never,
      project,
      session,
      card,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    const meta = lastTerminalMetadata(addMessage);
    expect(meta?.status).toBe('pushed');
    expect(meta?.bypassedGates).toBe(true);
  });
});

describe('runFinalizePush branch resolution', () => {
  it('pushes the worktree checked-out branch when it differs from stored worktree_branch', async () => {
    // Regression: the agent switched the worktree onto a new branch
    // mid-session, but session.worktree_branch stayed stale. The push must
    // target the checked-out branch (which holds the validated HEAD), not
    // the stale stored name — otherwise gh pr create fails with
    // "No commits between …" and is mislabeled github_push_5xx.
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session, // worktree_branch: 'feature/x'
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/actual-work'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    expect(pushAndCreatePr).toHaveBeenCalledOnce();
    expect(pushAndCreatePr.mock.calls[0][0]).toMatchObject({ branch: 'feature/actual-work' });
  });

  it('refuses to push when the worktree is on the base branch', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/3' });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card: { ...card, pr_base_branch: 'release/2.0' },
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('release/2.0'),
      pushAndCreatePr,
    });

    expect(outcome).toMatchObject({ ok: false, httpStatus: 409, error: 'push_base_branch' });
    expect(pushAndCreatePr).not.toHaveBeenCalled();
  });

  it('refuses the repository default even when the PR targets another branch', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/4' });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card: { ...card, pr_base_branch: 'release/2.0' },
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('main'),
      resolveDefaultBranch: vi.fn().mockResolvedValue('main'),
      pushAndCreatePr,
    });

    expect(outcome).toMatchObject({ ok: false, httpStatus: 409, error: 'push_base_branch' });
    expect(pushAndCreatePr).not.toHaveBeenCalled();
  });

  it('refuses a checked-out branch another live session holds, on both push paths', async () => {
    const other = { id: 'sess-2', worktree_branch: 'feature/theirs', deleted_at: null };
    const withHolder = () => {
      const made = makeDeps();
      Object.assign(made.deps.stmts, {
        getSessionIdsByWorktreeBranch: {
          all: vi.fn((b: string) => (b === 'feature/theirs' ? [{ id: 'sess-2' }] : [])),
        },
        getSession: {
          get: vi.fn((id: string) => (id === 'sess-2' ? other : { ...session, deleted_at: null })),
        },
      });
      return made.deps;
    };
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/5' });

    const viaRun = await runFinalizePush({
      deps: withHolder() as never,
      project,
      run: baseRun(),
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/theirs'),
      resolveDefaultBranch: vi.fn().mockResolvedValue('main'),
      pushAndCreatePr,
    });
    expect(viaRun).toMatchObject({ ok: false, httpStatus: 409, error: 'push_branch_held' });

    const viaSession = await runSessionPushToGithub({
      deps: withHolder() as never,
      project,
      session,
      card,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/theirs'),
      resolveDefaultBranch: vi.fn().mockResolvedValue('main'),
      pushAndCreatePr,
    });
    expect(viaSession).toMatchObject({ ok: false, httpStatus: 409, error: 'push_branch_held' });
    expect(pushAndCreatePr).not.toHaveBeenCalled();
  });

  it.each([
    ['the repository default', 'main', 'push_base_branch'],
    ['a branch another session holds', 'feature/theirs', 'push_branch_held'],
  ])(
    'a refused push from %s leaves the run unclaimed, and a retry on a safe branch pushes',
    async (_label, branch, error) => {
      const { deps } = makeDeps();
      Object.assign(deps.stmts, {
        getSessionIdsByWorktreeBranch: {
          all: vi.fn((b: string) => (b === 'feature/theirs' ? [{ id: 'sess-2' }] : [])),
        },
        getSession: {
          get: vi.fn((id: string) =>
            id === 'sess-2'
              ? { id, worktree_branch: 'feature/theirs', deleted_at: null }
              : { ...session, deleted_at: null },
          ),
        },
      });
      const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/6' });
      const attempt = (current: string) =>
        runFinalizePush({
          deps: deps as never,
          project,
          run: baseRun(),
          card,
          session,
          force: true,
          resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
          resolveCurrentBranch: vi.fn().mockResolvedValue(current),
          resolveDefaultBranch: vi.fn().mockResolvedValue('main'),
          pushAndCreatePr,
        });

      expect(await attempt(branch)).toMatchObject({ ok: false, httpStatus: 409, error });
      expect(deps.stmts.claimFinalizeRunPush.run).not.toHaveBeenCalled();
      expect(deps.stmts.updateFinalizeRunPhase.run).not.toHaveBeenCalled();
      expect(deps.stmts.failFinalizeRun.run).not.toHaveBeenCalled();

      expect(await attempt('feature/x')).toMatchObject({ ok: true });
      expect(deps.stmts.claimFinalizeRunPush.run).toHaveBeenCalledOnce();
    },
  );

  it('ends a claimed run when the push returns no PR URL', async () => {
    const { deps } = makeDeps();
    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
      resolveDefaultBranch: vi.fn().mockResolvedValue('main'),
      pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: '' }),
    });
    expect(outcome).toMatchObject({ ok: false, error: 'github_push_5xx' });
    expect(deps.stmts.failFinalizeRun.run).toHaveBeenCalledWith(
      'infra_error',
      'github_push_5xx',
      'run-1',
    );
  });

  it('falls back to stored worktree_branch when the worktree is detached (resolver returns null)', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/2' });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session, // worktree_branch: 'feature/x'
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue(null),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    expect(pushAndCreatePr.mock.calls[0][0]).toMatchObject({ branch: 'feature/x' });
  });
});

describe('resolvePushGateBaseline', () => {
  it('prefers validated_head_sha over trigger-time head_sha', () => {
    const run = { ...baseRun(), head_sha: 'trigger-old', validated_head_sha: 'validated-new' };
    expect(resolvePushGateBaseline(run, 'current-head')).toBe('validated-new');
  });

  it('accepts current HEAD for legacy ready_to_push rows without validated_head_sha', () => {
    const run = { ...baseRun(), head_sha: 'trigger-old', validated_head_sha: null };
    expect(resolvePushGateBaseline(run, 'current-head')).toBe('current-head');
  });
});

describe('runFinalizePush validated head', () => {
  it('allows push when trigger head_sha differs but validated_head_sha matches current HEAD', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });
    const run = {
      ...baseRun(),
      head_sha: 'c07d8c1-trigger',
      validated_head_sha: '3675b1b-validated',
    };

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run,
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('3675b1b-validated'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    expect(pushAndCreatePr).toHaveBeenCalledOnce();
  });

  it('rejects push when validated_head_sha no longer matches current HEAD', async () => {
    const { deps } = makeDeps();
    const run = {
      ...baseRun(),
      validated_head_sha: '3675b1b-validated',
    };

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run,
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('deadbeef-new-commit'),
      pushAndCreatePr: vi.fn(),
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBe('head_sha_moved');
    }
  });

  it('allows push when split checks and review runs validated the same current HEAD', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });
    const checksRun = {
      ...baseRun(),
      id: 'run-checks',
      mode: 'checks' as const,
      reviewer_verdict: null,
      validated_head_sha: 'split-head',
    };
    const reviewRun = {
      ...baseRun(),
      id: 'run-review',
      mode: 'review' as const,
      reviewer_verdict: 'approved' as const,
      validated_head_sha: 'split-head',
    };
    (deps.stmts.getLatestChecksRunForSession.get as ReturnType<typeof vi.fn>).mockReturnValue(
      checksRun,
    );
    (deps.stmts.getLatestReviewRunForSession.get as ReturnType<typeof vi.fn>).mockReturnValue(
      reviewRun,
    );

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: checksRun,
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('split-head'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(true);
    expect(pushAndCreatePr).toHaveBeenCalledOnce();
    expect(deps.stmts.claimFinalizeRunPush.run).toHaveBeenCalledWith('run-checks', 'split-head');
  });

  it('rejects split phase push when the reviewer run validated a different HEAD', async () => {
    const { deps } = makeDeps();
    const checksRun = {
      ...baseRun(),
      id: 'run-checks',
      mode: 'checks' as const,
      reviewer_verdict: null,
      validated_head_sha: 'current-head',
    };
    const reviewRun = {
      ...baseRun(),
      id: 'run-review',
      mode: 'review' as const,
      reviewer_verdict: 'approved' as const,
      validated_head_sha: 'old-reviewed-head',
    };
    (deps.stmts.getLatestChecksRunForSession.get as ReturnType<typeof vi.fn>).mockReturnValue(
      checksRun,
    );
    (deps.stmts.getLatestReviewRunForSession.get as ReturnType<typeof vi.fn>).mockReturnValue(
      reviewRun,
    );

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: checksRun,
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('current-head'),
      pushAndCreatePr: vi.fn(),
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBe('reviewer_not_approved');
    }
  });
});

describe('push gate requires a pushable HEAD', () => {
  // Regression: acmetracker session-04ebfae9 / PR #470. The session staged 14
  // files and never committed, so its branch was identical to `master`. The
  // committable gate's dirty-worktree shortcut passed, and Finalize pushed and
  // auto-merged a zero-diff PR. The push seams must ask the gate about HEAD, not
  // about the working tree.
  it('runFinalizePush asks the gate for a pushable HEAD', async () => {
    const { deps } = makeDeps();
    const gate = vi.mocked(getSessionCommittableChanges);
    gate.mockClear();
    gate.mockResolvedValue({ ok: true, changes: { hasUnpushed: true } } as never);

    await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' }),
    });

    expect(gate.mock.calls[0]![1]).toMatchObject({ requirePushableHead: true });
  });

  it('runSessionPushToGithub asks the gate for a pushable HEAD', async () => {
    const { deps } = makeDeps();
    const gate = vi.mocked(getSessionCommittableChanges);
    gate.mockClear();
    gate.mockResolvedValue({ ok: true, changes: { hasUnpushed: true } } as never);

    await runSessionPushToGithub({
      deps: deps as never,
      project,
      session,
      card,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' }),
    } as never);

    expect(gate.mock.calls[0]![1]).toMatchObject({ requirePushableHead: true });
  });

  it('refuses the push and never calls pushFn when HEAD has no commits vs base', async () => {
    const { deps } = makeDeps();
    const gate = vi.mocked(getSessionCommittableChanges);
    gate.mockClear();
    gate.mockResolvedValue({
      ok: false,
      error: 'no_pushable_commits',
      message: 'This branch has no committed changes against its base branch.',
    } as never);
    const pushAndCreatePr = vi.fn();

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toBe('no_pushable_commits');
    expect(pushAndCreatePr).not.toHaveBeenCalled();
    gate.mockResolvedValue({ ok: true, changes: { hasUnpushed: true } } as never);
  });
});

describe('runFinalizePush background-shell teardown', () => {
  function withShellRuntime(snapshotStopped: string[]) {
    const { deps, addMessage, broadcast } = makeDeps();
    const stopSessionSnapshot = vi.fn(async () => snapshotStopped.map((id) => ({ id })));
    const stopBySessionId = vi.fn(async () => 0);
    const forgetSession = vi.fn();
    const wired = {
      ...deps,
      getBackgroundShellRuntime: () => ({ stopSessionSnapshot, stopBySessionId }),
      getBackgroundShellWatcher: () => ({ forgetSession }),
    };
    return {
      deps: wired,
      addMessage,
      broadcast,
      stopSessionSnapshot,
      stopBySessionId,
      forgetSession,
    };
  }

  it('stops the session background shells once the push is persisted', async () => {
    // Regression: shells outlived Finalize. The session is locked in ask mode
    // by lockSessionAfterFinalizePush, but its shells kept running and the
    // watch loop could still wake it after the PR was open.
    const h = withShellRuntime(['sh-1', 'sh-2']);

    const outcome = await runFinalizePush({
      deps: h.deps as never,
      project,
      run: baseRun(),
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' }),
    });

    expect(outcome.ok).toBe(true);
    expect(h.forgetSession).toHaveBeenCalledWith('sess-1');
    expect(h.stopSessionSnapshot).toHaveBeenCalledWith('sess-1');
    expect(h.stopBySessionId).not.toHaveBeenCalled();
    const teardownNotice = h.addMessage.run.mock.calls.find(
      (c: unknown[]) =>
        JSON.parse(c[7] as string).kind === 'background_shell_finalize_push_teardown',
    );
    expect(teardownNotice).toBeTruthy();
    expect(JSON.parse(teardownNotice![7] as string).stoppedCount).toBe(2);
  });

  it('tears the shells down before announcing the push', async () => {
    // The wake loop must be disarmed before the UI learns the run is pushed —
    // otherwise a shell finishing in that window still opens a turn.
    const h = withShellRuntime(['sh-1']);
    const order: string[] = [];
    h.stopSessionSnapshot.mockImplementation(async () => {
      order.push('stopSessionSnapshot');
      return [{ id: 'sh-1' }];
    });
    h.broadcast.mockImplementation((evt: { type?: string; status?: string }) => {
      if (evt.type === 'finalize_run_completed') order.push('completed');
    });

    await runFinalizePush({
      deps: h.deps as never,
      project,
      run: baseRun(),
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' }),
    });

    expect(order).toEqual(['stopSessionSnapshot', 'completed']);
  });

  it('still completes the push when the teardown notice write throws', async () => {
    // End-to-end companion to the module-level guards: the notice is cosmetic
    // and runs last, after the push is persisted, so no failure writing it may
    // turn a completed push into a reported failure. (This one exercises the
    // inner insert guard — the pre-insert path is only reachable via an
    // injected newId, which production does not override.)
    const h = withShellRuntime(['sh-1']);
    h.addMessage.run.mockImplementation((...args: unknown[]) => {
      const meta = JSON.parse(args[7] as string) as { kind?: string };
      if (meta.kind === 'background_shell_finalize_push_teardown') {
        throw new Error('db is locked');
      }
    });

    const outcome = await runFinalizePush({
      deps: h.deps as never,
      project,
      run: baseRun(),
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' }),
    });

    expect(outcome.ok).toBe(true);
    expect(
      h.broadcast.mock.calls.some(
        (c: unknown[]) => (c[0] as { type?: string }).type === 'finalize_run_completed',
      ),
    ).toBe(true);
  });

  it('still completes the push when the shell-runtime getter throws', async () => {
    // The teardown runs after the push is persisted. A throwing dependency
    // lookup must not turn a completed push into a reported failure or swallow
    // its completion broadcasts.
    const { deps, broadcast } = makeDeps();
    const wired = {
      ...deps,
      getBackgroundShellRuntime: () => {
        throw new Error('deps not wired');
      },
    };

    const outcome = await runFinalizePush({
      deps: wired as never,
      project,
      run: baseRun(),
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' }),
    });

    expect(outcome.ok).toBe(true);
    expect(
      broadcast.mock.calls.some(
        (c: unknown[]) => (c[0] as { type?: string }).type === 'finalize_run_completed',
      ),
    ).toBe(true);
  });

  it('pushes fine when no background-shell runtime is wired', async () => {
    const { deps } = makeDeps();

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' }),
    });

    expect(outcome.ok).toBe(true);
  });
});

describe('runFinalizePush base drift', () => {
  /** Git double: base moved from base1 to base2 with the given paths. */
  function driftGit(basePaths: string[], branchPaths: string[]) {
    return vi.fn(async (a: string[]) => {
      if (a[0] === 'rev-parse') return 'base2\n';
      if (a[0] === 'diff' && a[3] === 'base2') return `${basePaths.join('\n')}\n`;
      if (a[0] === 'diff') return `${branchPaths.join('\n')}\n`;
      return '';
    });
  }

  // The outage this guards: two sessions each land a migration numbered off
  // the same parent. Each branch is green alone; together the graph has two
  // leaves and `migrate` refuses to run.
  it('refuses a ready_to_push run when the base moved onto ground the branch touches', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn();

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: { ...baseRun(), validated_head_sha: 'abc123', validated_base_sha: 'base1' },
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
      inspectBaseDriftGit: driftGit(
        ['backend/jobs/migrations/0088_bar.py'],
        ['backend/jobs/migrations/0088_foo.py'],
      ),
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBe('base_branch_moved');
      expect(outcome.httpStatus).toBe(409);
    }
    expect(pushAndCreatePr).not.toHaveBeenCalled();
  });

  describe('on a clean merge the declared jobs have not seen', () => {
    let root: string;
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd,
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim();
    const commit = (dir: string, files: Record<string, string>): string => {
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        writeFileSync(path.join(dir, file), text);
      }
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'change');
      return git(dir, 'rev-parse', 'HEAD');
    };
    beforeEach(() => {
      root = mkdtempSync(path.join(os.tmpdir(), 'push-clean-merge-'));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it.each([
      ['refuses a run that just passed', 0, 0, false, 'clean_merge_unchecked'],
      ['pushes one that just used up its rounds', 2, 0, false, null],
      ['refuses that one after an hour', 2, 60, false, 'clean_merge_unchecked'],
      ['pushes when a person overrides the gates', 0, 0, true, null],
    ])('%s', async (_name, rounds, waitedMinutes, force, refusal) => {
      git(root, 'init', '-q', '-b', 'main', 'origin');
      const origin = path.join(root, 'origin');
      const base = commit(origin, {
        '.agent-hub/ci.yaml':
          'version: 2\non: [finalize]\njobs:\n  lists:\n    runs-on: ubuntu-24.04\n' +
          '    steps: [{ run: npm run lists }]\n',
        '.agent-hub/base-drift.yaml': 'version: 1\nclean_merge_jobs: [lists]\n',
      });
      git(root, 'clone', '-q', 'origin', 'work');
      const work = path.join(root, 'work');
      git(work, 'checkout', '-qb', session.worktree_branch!);
      const head = commit(work, { 'a.ts': 'a' });
      commit(origin, { 'b.ts': 'b' });
      const { deps } = makeDeps();
      const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });

      const outcome = await runFinalizePush({
        deps: deps as never,
        project,
        run: {
          ...baseRun(),
          ...{ worktree_path: work, mode: 'full', reviewer_verdict: 'approved' },
          ...{ validated_head_sha: head, validated_base_sha: base },
          clean_merge_rounds: rounds,
          ended_at: Date.now() - waitedMinutes * 60_000,
        },
        card,
        session: { ...session, worktree_path: work },
        force,
        resolveHeadSha: vi.fn().mockResolvedValue(head),
        pushAndCreatePr,
      });

      expect(outcome.ok ? null : outcome.error).toBe(refusal);
      if (!outcome.ok) expect(outcome.cleanMergeJobs).toEqual(['lists']);
      expect(pushAndCreatePr).toHaveBeenCalledTimes(refusal ? 0 : 1);
    });
  });

  it('pushes over colliding base drift when the project policy is off', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project: { ...project, baseDrift: { mode: 'off' } },
      run: { ...baseRun(), validated_head_sha: 'abc123', validated_base_sha: 'base1' },
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
      inspectBaseDriftGit: driftGit(['backend/jobs/views.py'], ['backend/jobs/views.py']),
    });

    expect(outcome.ok).toBe(true);
    expect(pushAndCreatePr).toHaveBeenCalled();
  });

  it('pushes when the base moved on other files, even in the same folder', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: { ...baseRun(), validated_head_sha: 'abc123', validated_base_sha: 'base1' },
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
      inspectBaseDriftGit: driftGit(['backend/jobs/urls.py'], ['backend/jobs/views.py']),
    });

    expect(outcome.ok).toBe(true);
    expect(pushAndCreatePr).toHaveBeenCalledOnce();
  });

  it('does not consult git when the run predates the base-sha column', async () => {
    const { deps } = makeDeps();
    const git = vi.fn();

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: { ...baseRun(), validated_head_sha: 'abc123' },
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' }),
      inspectBaseDriftGit: git as never,
    });

    expect(outcome.ok).toBe(true);
    expect(git).not.toHaveBeenCalled();
  });

  // Push Anyway has to stay an escape hatch, so drift does not block it.
  // But the comparison still runs, and the stale landing is recorded in the
  // timeline instead of being visible only in server logs.
  it('lets a forced push through but records the drift in the timeline', async () => {
    const { deps, addMessage } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });
    const git = driftGit(['server/db.ts'], ['server/db.ts']);

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: { ...baseRun(), validated_base_sha: 'base1' },
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
      inspectBaseDriftGit: git,
    });

    expect(outcome.ok).toBe(true);
    expect(pushAndCreatePr).toHaveBeenCalledOnce();
    // The comparison ran on the forced path.
    expect(git).toHaveBeenCalled();
    expect(lastTerminalMetadata(addMessage)).toMatchObject({ baseDrifted: true });
  });

  it('marks a forced push with no drift as not drifted', async () => {
    const { deps, addMessage } = makeDeps();

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: { ...baseRun(), validated_base_sha: 'base1' },
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' }),
      inspectBaseDriftGit: driftGit(['docs/readme.md'], ['server/db.ts']),
    });

    expect(outcome.ok).toBe(true);
    expect(lastTerminalMetadata(addMessage)).toMatchObject({ baseDrifted: false });
  });
});

describe('runFinalizePush and required QA', () => {
  const qa = (status: string, headSha = 'abc123') =>
    JSON.stringify({ status, mode: 'required', headSha, reason: 'Two cases failed.' });
  const push = async (qa_outcome: string | null, automated: boolean) => {
    const { deps } = makeDeps();
    const run = { ...baseRun(), validated_head_sha: 'abc123', qa_outcome };
    deps.stmts.getFinalizeRun = { get: vi.fn(() => run) } as never;
    (deps.stmts.claimFinalizeRunPush.run as ReturnType<typeof vi.fn>).mockReturnValue({
      changes: 1,
    });
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });
    const outcome = await runFinalizePush({
      deps: deps as never,
      project: { ...project, finalizeQa: { mode: 'required' } } as Project,
      run,
      card,
      session,
      automated,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });
    return { error: outcome.ok ? null : outcome.error, pushed: pushAndCreatePr.mock.calls.length };
  };

  it.each([
    ['failed', qa('failed')],
    ['missing', null],
    ['for another commit', qa('passed', 'older')],
  ])('refuses automation, never a person, when the result is %s', async (_why, stored) => {
    expect(await push(stored, true)).toEqual({ error: 'qa_withheld', pushed: 0 });
    expect(await push(stored, false)).toEqual({ error: null, pushed: 1 });
  });

  it('lets automation push a pass for this commit', async () => {
    expect(await push(qa('passed'), true)).toEqual({ error: null, pushed: 1 });
  });

  // Checks and review as separate runs: the review run is the one pushed, and
  // its own QA stage was only skipped.
  it.each([
    ['names the failure of the checks run', 'abc123', expect.stringContaining('Two cases failed.')],
    // `null` would remove a note this run knows nothing about.
    ['leaves the note alone when no checks run covers the commit', 'older', undefined],
  ])('a pushed review-only run %s', async (_what, checkedSha, note) => {
    const { deps } = makeDeps();
    const run = {
      ...baseRun(),
      mode: 'review' as const,
      validated_head_sha: 'abc123',
      qa_outcome: qa('skipped'),
    };
    const checks = {
      ...baseRun(),
      id: 'run-checks',
      mode: 'checks' as const,
      validated_head_sha: checkedSha,
      qa_outcome: qa('failed', checkedSha),
    };
    deps.stmts.getFinalizeRun = { get: vi.fn(() => run) } as never;
    deps.stmts.getLatestChecksRunForSession = { get: vi.fn(() => checks) } as never;
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' });
    await runFinalizePush({
      deps: deps as never,
      project: { ...project, finalizeQa: { mode: 'advisory' } } as Project,
      run,
      card,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });
    expect(pushAndCreatePr.mock.calls[0]![0].qaNote).toEqual(note);
  });
});

describe('runFinalizePush landing lock', () => {
  /** Lock statements whose (project, base) key is already held by another run. */
  function heldLockStmts(holder: string) {
    return {
      acquireFinalizePushLock: { run: vi.fn(() => ({ changes: 0 })) },
      getFinalizePushLock: {
        get: vi.fn(() => ({
          project_id: 'proj-1',
          base_branch: 'main',
          holder_run_id: holder,
          acquired_at: 1_000,
        })),
      },
      releaseFinalizePushLock: { run: vi.fn() },
      expireFinalizePushLock: { run: vi.fn() },
    };
  }

  // The reviewer's point: re-resolving the base right before pushing narrows
  // the window but does not close it. Two runs must not both get past the
  // check into the landing.
  it('refuses while another run holds the landing lock, without consulting git', async () => {
    const { deps } = makeDeps();
    Object.assign(deps.stmts, heldLockStmts('run-other'));
    const pushAndCreatePr = vi.fn();
    const git = vi.fn();

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: { ...baseRun(), validated_head_sha: 'abc123', validated_base_sha: 'base1' },
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
      inspectBaseDriftGit: git as never,
      pushLock: { waitMs: 0, now: () => 5_000 },
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBe('base_push_in_progress');
      expect(outcome.httpStatus).toBe(409);
    }
    expect(pushAndCreatePr).not.toHaveBeenCalled();
    // The drift check never ran: the lock gates it, so the second run only
    // evaluates drift after the holder has landed.
    expect(git).not.toHaveBeenCalled();
  });

  it('releases the lock after a successful push so the next run can land', async () => {
    const { deps } = makeDeps();
    const release = vi.fn();
    Object.assign(deps.stmts, {
      acquireFinalizePushLock: { run: vi.fn(() => ({ changes: 1 })) },
      getFinalizePushLock: { get: vi.fn(() => undefined) },
      releaseFinalizePushLock: { run: release },
      expireFinalizePushLock: { run: vi.fn() },
    });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' }),
    });

    expect(outcome.ok).toBe(true);
    expect(release).toHaveBeenCalledWith('proj-1', 'main', 'run-1');
  });

  it('releases the lock when the push throws', async () => {
    const { deps } = makeDeps();
    const release = vi.fn();
    Object.assign(deps.stmts, {
      acquireFinalizePushLock: { run: vi.fn(() => ({ changes: 1 })) },
      getFinalizePushLock: { get: vi.fn(() => undefined) },
      releaseFinalizePushLock: { run: release },
      expireFinalizePushLock: { run: vi.fn() },
    });

    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr: vi.fn().mockRejectedValue(new Error('github exploded')),
    });

    expect(outcome.ok).toBe(false);
    expect(release).toHaveBeenCalledWith('proj-1', 'main', 'run-1');
  });
});

describe('push refuses spike sessions', () => {
  const spikeCard = {
    ...card,
    title: 'Spike: pick a transport',
    card_kind: 'spike',
  } as KanbanCardRow;

  it('runFinalizePush refuses even with force', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn();
    const outcome = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card: spikeCard,
      session,
      force: true,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      pushAndCreatePr,
    });
    expect(outcome).toMatchObject({ ok: false, httpStatus: 409, error: 'spike_session' });
    expect(pushAndCreatePr).not.toHaveBeenCalled();
    expect(deps.stmts.claimFinalizeRunPush.run).not.toHaveBeenCalled();
  });

  it('runSessionPushToGithub refuses a spike-research scoping session', async () => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn();
    const outcome = await runSessionPushToGithub({
      deps: deps as never,
      project,
      session: { ...session, session_mode: 'scoping', linked_spec_item_id: 'spec-1' } as SessionRow,
      card,
      resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
      pushAndCreatePr,
    });
    expect(outcome).toMatchObject({ ok: false, httpStatus: 409, error: 'spike_session' });
    expect(pushAndCreatePr).not.toHaveBeenCalled();
  });
});

describe('push and branch switching share the session worktree lock', () => {
  const sessionArgs = (deps: unknown, overrides: Record<string, unknown> = {}) => ({
    deps: deps as never,
    project,
    session,
    card,
    resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
    resolveDefaultBranch: vi.fn().mockResolvedValue('main'),
    pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/7' }),
    ...overrides,
  });

  it('refuses a branch switch while a Manual push reads HEAD and the branch', async () => {
    const { deps } = makeDeps();
    let releaseHead!: (sha: string) => void;
    const push = runSessionPushToGithub(
      sessionArgs(deps, {
        resolveHeadSha: vi.fn(
          () =>
            new Promise<string>((r) => {
              releaseHead = r;
            }),
        ),
      }),
    );
    await vi.waitFor(() => expect(releaseHead).toBeTypeOf('function'));
    expect(tryAcquireSessionWorktreeLock('sess-1', 'branch-switch')).toBe(false);

    releaseHead('abc123');
    await push;
    expect(tryAcquireSessionWorktreeLock('sess-1', 'branch-switch')).toBe(true);
    releaseSessionWorktreeLock('sess-1', 'branch-switch');
  });

  it('waits for an in-flight branch switch before reading HEAD', async () => {
    const { deps } = makeDeps();
    expect(tryAcquireSessionWorktreeLock('sess-1', 'branch-switch')).toBe(true);
    const resolveHeadSha = vi.fn().mockResolvedValue('abc123');
    const push = runSessionPushToGithub(sessionArgs(deps, { resolveHeadSha }));
    await new Promise((r) => setTimeout(r, 10));
    expect(resolveHeadSha).not.toHaveBeenCalled();

    releaseSessionWorktreeLock('sess-1', 'branch-switch');
    await push;
    expect(resolveHeadSha).toHaveBeenCalledOnce();
  });

  const runArgs = (deps: unknown, overrides: Record<string, unknown> = {}) => ({
    deps: deps as never,
    project,
    run: baseRun(),
    card,
    session,
    resolveHeadSha: vi.fn().mockResolvedValue('abc123'),
    resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
    resolveDefaultBranch: vi.fn().mockResolvedValue('main'),
    pushAndCreatePr: vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/8' }),
    ...overrides,
  });

  it("refuses a person's push while Finalize holds the session lock", async () => {
    const { deps } = makeDeps();
    expect(tryAcquireSessionWorktreeLock('sess-1', 'finalize')).toBe(true);
    try {
      const pushAndCreatePr = vi.fn();
      const viaRun = await runFinalizePush({ ...runArgs(deps, { pushAndCreatePr }), force: true });
      expect(viaRun).toMatchObject({ ok: false, httpStatus: 409, error: 'finalize_active' });
      const viaSession = await runSessionPushToGithub(sessionArgs(deps, { pushAndCreatePr }));
      expect(viaSession).toMatchObject({ ok: false, httpStatus: 409, error: 'finalize_active' });
      expect(pushAndCreatePr).not.toHaveBeenCalled();
    } finally {
      releaseSessionWorktreeLock('sess-1', 'finalize');
    }
  });

  it('makes an automated push wait for Finalize to settle before reading HEAD', async () => {
    const { deps } = makeDeps();
    expect(tryAcquireSessionWorktreeLock('sess-1', 'finalize')).toBe(true);
    const resolveHeadSha = vi.fn().mockResolvedValue('abc123');
    const push = runFinalizePush({ ...runArgs(deps, { resolveHeadSha }), automated: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(resolveHeadSha).not.toHaveBeenCalled();

    releaseSessionWorktreeLock('sess-1', 'finalize');
    expect((await push).ok).toBe(true);
    expect(resolveHeadSha).toHaveBeenCalledOnce();
  });
});

describe('the pushed commit is read from the pushed branch', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  // HEAD still reports branch A's commit, but by the time the branch name is
  // read a running turn has switched the worktree to feature/b.
  const resolveHeadSha = vi.fn(async (_path: string, ref = 'HEAD') =>
    ref === 'refs/heads/feature/b' ? B : A,
  );

  it.each([
    [
      'a Manual session push',
      (deps: unknown, pushAndCreatePr: unknown) =>
        runSessionPushToGithub({
          deps: deps as never,
          project,
          session,
          card,
          resolveHeadSha,
          resolveCurrentBranch: vi.fn().mockResolvedValue('feature/b'),
          resolveDefaultBranch: vi.fn().mockResolvedValue('main'),
          pushAndCreatePr: pushAndCreatePr as never,
        }),
    ],
    [
      'an automated Finalize push',
      (deps: unknown, pushAndCreatePr: unknown) =>
        runFinalizePush({
          deps: deps as never,
          project,
          run: baseRun(),
          card,
          session,
          automated: true,
          force: true,
          resolveHeadSha,
          resolveCurrentBranch: vi.fn().mockResolvedValue('feature/b'),
          resolveDefaultBranch: vi.fn().mockResolvedValue('main'),
          pushAndCreatePr: pushAndCreatePr as never,
        }),
    ],
  ])('%s never pairs another branch commit with the pushed name', async (_label, push) => {
    const { deps } = makeDeps();
    const pushAndCreatePr = vi.fn().mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/9' });
    await push(deps, pushAndCreatePr);
    expect(pushAndCreatePr).toHaveBeenCalledOnce();
    expect(pushAndCreatePr.mock.calls[0][0]).toMatchObject({ branch: 'feature/b', headSha: B });
    expect(resolveHeadSha).not.toHaveBeenCalledWith(expect.anything(), 'HEAD');
    expect(resolveHeadSha.mock.calls.every(([, ref]) => ref === 'refs/heads/feature/b')).toBe(true);
  });

  it("refuses a person's push while an agent turn runs, before reading the source", async () => {
    const { deps } = makeDeps();
    Object.assign(deps, { activeProcesses: new Map([['sess-1', {}]]) });
    const readHead = vi.fn();
    const pushAndCreatePr = vi.fn();
    const outcome = await runSessionPushToGithub({
      deps: deps as never,
      project,
      session,
      card,
      resolveHeadSha: readHead,
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
      pushAndCreatePr,
    });
    expect(outcome).toMatchObject({ ok: false, httpStatus: 409, error: 'session_busy' });
    expect(readHead).not.toHaveBeenCalled();
    expect(pushAndCreatePr).not.toHaveBeenCalled();

    const viaRun = await runFinalizePush({
      deps: deps as never,
      project,
      run: baseRun(),
      card,
      session,
      force: true,
      resolveHeadSha: readHead,
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
      pushAndCreatePr,
    });
    expect(viaRun).toMatchObject({ ok: false, httpStatus: 409, error: 'session_busy' });
  });
});

describe('a message queued during a push', () => {
  afterEach(() => setSessionWorktreeLockReleasedHook(null));

  it('is drained once the push releases the session lock, pushed or refused', async () => {
    const drain = vi.fn();
    setSessionWorktreeLockReleasedHook(drain);
    const { deps } = makeDeps();
    let releaseHead!: (sha: string) => void;
    const push = runSessionPushToGithub({
      deps: deps as never,
      project,
      session,
      card,
      resolveHeadSha: vi.fn(
        () =>
          new Promise<string>((r) => {
            releaseHead = r;
          }),
      ),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
      resolveDefaultBranch: vi.fn().mockResolvedValue('main'),
      pushAndCreatePr: vi.fn().mockRejectedValue(new Error('remote refused')),
    });
    await vi.waitFor(() => expect(releaseHead).toBeTypeOf('function'));
    // A message sent now cannot take the turn-start lock and is queued.
    expect(tryAcquireSessionWorktreeLock('sess-1', 'turn-start')).toBe(false);

    releaseHead('abc123');
    expect((await push).ok).toBe(false);
    await new Promise((r) => setImmediate(r));
    expect(drain).toHaveBeenCalledWith('sess-1');
  });
});

describe('a session Finalize already pushed does not own its branch', () => {
  it('lets another session push the PR branch the pushed session left behind', async () => {
    const { deps } = makeDeps();
    Object.assign(deps.stmts, {
      getSessionIdsByWorktreeBranch: {
        all: vi.fn((b: string) => (b === 'feature/pr' ? [{ id: 'sess-pushed' }] : [])),
      },
      getSession: {
        get: vi.fn((id: string) =>
          id === 'sess-pushed'
            ? { id, worktree_branch: 'feature/pr', deleted_at: null }
            : { ...session, deleted_at: null },
        ),
      },
      getPushedFinalizeRunForSession: {
        get: vi.fn((id: string) => (id === 'sess-pushed' ? { status: 'pushed' } : undefined)),
      },
    });
    const pushAndCreatePr = vi
      .fn()
      .mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/3772' });
    const outcome = await runSessionPushToGithub({
      deps: deps as never,
      project,
      session,
      card,
      resolveHeadSha: vi.fn().mockResolvedValue('c'.repeat(40)),
      resolveCurrentBranch: vi.fn().mockResolvedValue('feature/pr'),
      resolveDefaultBranch: vi.fn().mockResolvedValue('main'),
      pushAndCreatePr,
    });
    expect(outcome.ok).toBe(true);
    expect(pushAndCreatePr.mock.calls[0][0]).toMatchObject({ branch: 'feature/pr' });
  });
});

describe("a person's push during the previous turn's tail", () => {
  it('is refused after branch following released its lock but before the tail ended', async () => {
    const { deps } = makeDeps();
    beginTurnTail('sess-1');
    expect(tryAcquireSessionWorktreeLock('sess-1', 'branch-follow')).toBe(true);
    releaseSessionWorktreeLock('sess-1', 'branch-follow');
    try {
      const readHead = vi.fn();
      const pushAndCreatePr = vi.fn();
      const viaSession = await runSessionPushToGithub({
        deps: deps as never,
        project,
        session,
        card,
        resolveHeadSha: readHead,
        resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
        pushAndCreatePr,
      });
      expect(viaSession).toMatchObject({ ok: false, httpStatus: 409, error: 'session_busy' });
      const viaRun = await runFinalizePush({
        deps: deps as never,
        project,
        run: baseRun(),
        card,
        session,
        force: true,
        resolveHeadSha: readHead,
        resolveCurrentBranch: vi.fn().mockResolvedValue('feature/x'),
        pushAndCreatePr,
      });
      expect(viaRun).toMatchObject({ ok: false, httpStatus: 409, error: 'session_busy' });
      expect(readHead).not.toHaveBeenCalled();
      expect(pushAndCreatePr).not.toHaveBeenCalled();
    } finally {
      endTurnTail('sess-1');
    }
  });
});
