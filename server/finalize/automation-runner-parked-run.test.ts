import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FinalizeRunRow, RouteDeps, SessionRow } from '../types.js';

// A run parked at ready_to_push under Merge Automatically whose push was
// refused (the base moved onto its files) used to stay parked forever: the
// refusal was only logged, the turn-end retry was skipped while a turn ran,
// and nothing else looked at the run again.

const runFinalizePush = vi.fn();
vi.mock('./push-run.js', () => ({
  runFinalizePush: (...a: unknown[]) => runFinalizePush(...a),
  isFinalizeRunPushInProgress: () => false,
}));
const startFinalizeRunBackground = vi.fn();
vi.mock('./trigger-run.js', () => ({
  startFinalizeRunBackground: (...a: unknown[]) => startFinalizeRunBackground(...a),
}));
vi.mock('./ensure-kanban-card.js', () => ({
  ensureKanbanCardForSession: () => ({ card: { id: 'c1', epic_id: null } }),
}));
let level = 'merge';
vi.mock('./automation.js', () => ({
  resolveSessionFinalizeAutomation: () => level,
  shouldAutoStartFinalize: (l: string) => l !== 'manual',
  shouldAutoPushAfterReady: (l: string) => l === 'push' || l === 'merge',
  shouldEnableAutoMergeForAutomation: (l: string) => l === 'merge',
}));
vi.mock('./resolve-base-branch.js', () => ({
  resolveFinalizeBaseBranchForCard: async () => 'main',
  resolveFinalizeGateBase: () => 'main',
}));
let worktreeHead = 'validated';
vi.mock('../session-worktree-io.js', () => ({
  sessionWorktreeIoFor: async () => ({
    git: async () => ({ exitCode: 0, stdout: `${worktreeHead}\n`, stderr: '' }),
  }),
}));
const acquirePushLock = vi.fn();
vi.mock('./push-lock.js', async (importActual) => {
  const actual = await importActual<typeof import('./push-lock.js')>();
  return { ...actual, acquirePushLock: (...a: unknown[]) => acquirePushLock(...a) };
});
vi.mock('./worktree-changes.js', async (importActual) => ({
  ...(await importActual<typeof import('./worktree-changes.js')>()),
  getSessionCommittableChanges: async () => ({ ok: true }),
}));
const noteWorkerEvent = vi.fn();
vi.mock('../epic-manager.js', () => ({ getEpicManager: () => ({ noteWorkerEvent }) }));

const { acquirePushLock: realAcquirePushLock } =
  await vi.importActual<typeof import('./push-lock.js')>('./push-lock.js');
import {
  __resetParkedRunStateForTests,
  autoPushReadyFinalizeRun,
  maybeAutoStartFinalizeForSession,
  parkedRunNeedsPerson,
  pushReadyRunAsPerson,
  setFinalizeAutomationRouteDeps,
  sweepParkedFinalizeRuns,
  TRANSIENT_PUSH_RETRY_DELAYS_MS,
} from './automation-runner.js';
import { PARKED_NOTICE_KIND, PARKED_RESTART_KIND } from './parked-run.js';

/** Arguments for a real landing-lock acquire, on an in-memory row. */
function actualPushLock(projectId: string, baseBranch: string, holderRunId: string) {
  let held: string | null = null;
  return {
    stmts: {
      acquireFinalizePushLock: {
        run: (_p: string, _b: string, holder: string) => {
          if (held) return { changes: 0 };
          held = holder;
          return { changes: 1 };
        },
      },
      getFinalizePushLock: { get: () => (held ? { holder_run_id: held } : undefined) },
      releaseFinalizePushLock: {
        run: () => {
          held = null;
        },
      },
    },
    projectId,
    baseBranch,
    holderRunId,
    timers: { setInterval: () => 0, clearInterval: () => {} },
  } as unknown as Parameters<typeof realAcquirePushLock>[0];
}

const PARKED_AT = Date.parse('2026-12-04T14:13:05Z');
const NOTICE_AFTER = 5 * 60_000;

interface Msg {
  sessionId: string;
  content: string;
  meta: Record<string, unknown>;
}

let run: FinalizeRunRow;
let session: SessionRow;
let messages: Msg[];
let card: { id: string; epic_id: string | null };
const activeProcesses = new Map<string, unknown>();

let lastDeps: RouteDeps;
function currentDeps(): RouteDeps & { stmts: Record<string, unknown> } {
  return lastDeps as RouteDeps & { stmts: Record<string, unknown> };
}

function wire(): void {
  lastDeps = {
    stmts: {
      getSession: { get: () => session },
      getPushedFinalizeRunForSession: { get: () => undefined },
      getFinalizeRun: { get: () => run },
      getLatestFinalizeRunForSession: { get: () => run },
      listParkedFinalizeRuns: { all: () => (run.status === 'ready_to_push' ? [run] : []) },
      countQueuedMessages: { get: () => ({ n: 0 }) },
      getActiveTask: { get: () => undefined },
      getKanbanCardBySession: { get: () => card },
      countSessionSystemMessagesByKind: {
        get: (sessionId: string, kind: string, runId: string | null) => ({
          n: messages.filter(
            (m) =>
              m.sessionId === sessionId &&
              m.meta.kind === kind &&
              (runId === null || m.meta.runId === runId),
          ).length,
        }),
      },
      addMessage: {
        run: (
          _id: string,
          sessionId: string,
          _role: string,
          content: string,
          ...rest: unknown[]
        ) => {
          messages.push({ sessionId, content, meta: JSON.parse(String(rest[3])) });
        },
      },
      touchSession: { run: () => {} },
      getMessageById: { get: () => undefined },
    },
    activeProcesses,
    findAgent: () => ({ project: { id: 'p1' } }),
    broadcast: vi.fn(),
    config: {},
  } as unknown as RouteDeps;
  setFinalizeAutomationRouteDeps(lastDeps);
}

const refused = (error: string) => ({ ok: false, httpStatus: 409, error, message: error });

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
}

beforeEach(() => {
  __resetParkedRunStateForTests();
  level = 'merge';
  run = {
    id: 'run-parked',
    session_id: 's1',
    status: 'ready_to_push',
    flake_recovered_jobs: null,
    ended_at: PARKED_AT,
  } as unknown as FinalizeRunRow;
  session = {
    id: 's1',
    agent_id: 'a1',
    worktree_path: '/wt',
    last_turn_error: null,
    deleted_at: null,
  } as unknown as SessionRow;
  messages = [];
  card = { id: 'c1', epic_id: null };
  activeProcesses.clear();
  runFinalizePush.mockReset();
  startFinalizeRunBackground.mockReset();
  startFinalizeRunBackground.mockResolvedValue({ ok: true, runId: 'run-new', status: 'running' });
  acquirePushLock.mockReset();
  acquirePushLock.mockResolvedValue({
    ok: true,
    handle: { release: () => {}, renew: () => {}, reentrant: false },
  });
  noteWorkerEvent.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  wire();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('parked run whose automatic push is refused as stale', () => {
  it.each(['base_branch_moved', 'head_sha_moved'])(
    'restarts Finalize after a busy turn ends (%s)',
    async (refusal) => {
      // The run parks while a system-started turn is running in the session.
      activeProcesses.set('s1', {});
      runFinalizePush.mockResolvedValue(refused(refusal));

      const first = await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
      // The push itself was not held back by the turn; it ran and was refused.
      expect(runFinalizePush).toHaveBeenCalledTimes(1);
      // A new run would lock the worktree under the running turn: wait.
      expect(first.kind).toBe('deferred');
      expect(startFinalizeRunBackground).not.toHaveBeenCalled();

      // The turn ends.
      activeProcesses.clear();
      await maybeAutoStartFinalizeForSession('s1');
      await settle();

      expect(runFinalizePush).toHaveBeenCalledTimes(2);
      expect(startFinalizeRunBackground).toHaveBeenCalledTimes(1);
      expect(startFinalizeRunBackground.mock.calls[0][1]).toMatchObject({
        triggerSource: 'agent_block',
        triggeredByUserId: 'automation',
        supersedeParked: true,
      });
      const restarts = messages.filter((m) => m.meta.kind === PARKED_RESTART_KIND);
      expect(restarts).toHaveLength(1);
      expect(restarts[0].meta).toMatchObject({
        runId: 'run-parked',
        newRunId: 'run-new',
        refusal,
        restart: 1,
      });
    },
  );

  it('restarts straight away when the session is idle', async () => {
    runFinalizePush.mockResolvedValue(refused('base_branch_moved'));
    const outcome = await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    expect(outcome).toEqual({ kind: 'restarted', runId: 'run-new' });
  });

  it('goes on from the parked results when only a clean merge is unchecked', async () => {
    runFinalizePush.mockResolvedValue(refused('clean_merge_unchecked'));
    const outcome = await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    expect(outcome).toEqual({ kind: 'restarted', runId: 'run-new' });
    expect(startFinalizeRunBackground.mock.calls[0][1]).toMatchObject({
      continueRunId: 'run-parked',
    });
    const note = messages.find((m) => m.meta.kind === PARKED_RESTART_KIND);
    expect(note?.content).toContain('runs only the checks for that');
  });

  it("starts the short checks when a person's push meets an unchecked clean merge", async () => {
    runFinalizePush.mockResolvedValue({
      ...refused('clean_merge_unchecked'),
      cleanMergeJobs: ['consistency'],
    });
    const { outcome } = await pushReadyRunAsPerson({
      deps: {} as never,
      project: { id: 'p1' } as never,
      run,
      card: { id: 'c1' } as never,
      session: { id: 's1', worktree_path: null } as never,
    });
    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining('running only consistency on the combined code'),
    });
    expect(startFinalizeRunBackground.mock.calls[0][1]).toMatchObject({
      triggerSource: 'ui_button',
      continueRunId: 'run-parked',
    });
  });

  it("keeps a person's run theirs when it restarts", async () => {
    // A person's re-run after a dispute may push; an automated one may not.
    run = { ...run, triggered_by_user_id: 'user-7' } as FinalizeRunRow;
    runFinalizePush.mockResolvedValue(refused('base_branch_moved'));
    await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    expect(startFinalizeRunBackground.mock.calls[0][1]).toMatchObject({
      triggeredByUserId: 'user-7',
    });
  });

  it('does not restart on a refusal that a new run would not fix', async () => {
    runFinalizePush.mockResolvedValue(refused('github_push_5xx'));
    const outcome = await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    expect(outcome.kind).toBe('push_failed');
    expect(startFinalizeRunBackground).not.toHaveBeenCalled();
  });

  it('stops restarting at the limit and says so once', async () => {
    for (let i = 1; i <= 3; i++) {
      messages.push({
        sessionId: 's1',
        content: '',
        meta: { kind: PARKED_RESTART_KIND, restart: i },
      });
    }
    runFinalizePush.mockResolvedValue(refused('base_branch_moved'));
    const outcome = await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    expect(outcome.kind).toBe('blocked');
    expect(startFinalizeRunBackground).not.toHaveBeenCalled();

    await sweepParkedFinalizeRuns(PARKED_AT + NOTICE_AFTER);
    await sweepParkedFinalizeRuns(PARKED_AT + 2 * NOTICE_AFTER);
    const notices = messages.filter((m) => m.meta.kind === PARKED_NOTICE_KIND);
    expect(notices).toHaveLength(1);
    expect(notices[0].content).toMatch(/restarted Finalize 3 times/);
  });
});

describe('concurrent triggers during a restart', () => {
  it('does not push again or start a second restart while the first is pending', async () => {
    runFinalizePush.mockResolvedValue(refused('base_branch_moved'));
    let release: (v: unknown) => void = () => {};
    startFinalizeRunBackground.mockReturnValueOnce(
      new Promise((r) => {
        release = r;
      }),
    );

    const first = autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    await settle();
    expect(startFinalizeRunBackground).toHaveBeenCalledTimes(1);

    // Turn end, sweep and lock release all fire while the kickoff is pending.
    const second = await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    await maybeAutoStartFinalizeForSession('s1');
    await sweepParkedFinalizeRuns(PARKED_AT + 3 * 60_000);
    await settle();
    expect(second.kind).toBe('deferred');
    expect(runFinalizePush).toHaveBeenCalledTimes(1);
    expect(startFinalizeRunBackground).toHaveBeenCalledTimes(1);

    release({ ok: true, runId: 'run-new', status: 'running' });
    expect(await first).toEqual({ kind: 'restarted', runId: 'run-new' });
    expect(messages.filter((m) => m.meta.kind === PARKED_RESTART_KIND)).toHaveLength(1);
  });

  it('does not restart a run a newer run already replaced', async () => {
    runFinalizePush.mockResolvedValue(refused('base_branch_moved'));
    setFinalizeAutomationRouteDeps({
      ...currentDeps(),
      stmts: {
        ...currentDeps().stmts,
        getLatestFinalizeRunForSession: { get: () => ({ id: 'run-other' }) },
      },
    } as unknown as RouteDeps);
    const outcome = await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    expect(outcome.kind).toBe('blocked');
    expect(startFinalizeRunBackground).not.toHaveBeenCalled();
    expect(messages.filter((m) => m.meta.kind === PARKED_RESTART_KIND)).toHaveLength(0);
  });
});

describe('ready run at turn end', () => {
  it('pushes even while another turn is running', async () => {
    // The verify-evidence note and the turn around it must not hold a ready push.
    activeProcesses.set('s1', {});
    runFinalizePush.mockResolvedValue({ ok: true });
    await maybeAutoStartFinalizeForSession('s1');
    await settle();
    expect(runFinalizePush).toHaveBeenCalledTimes(1);
    expect(startFinalizeRunBackground).not.toHaveBeenCalled();
  });
});

describe('a run stopped on a review that kept failing', () => {
  it.each(['push', 'merge', 'review'])(
    'is not started again at a turn end until a person chooses (%s)',
    async (l) => {
      level = l;
      run = {
        ...run,
        status: 'failed',
        failure_reason: 'review_not_converging',
      } as FinalizeRunRow;
      const round = { stuck_files: '["a.ts"]', person_choice: null as string | null };
      setFinalizeAutomationRouteDeps({
        ...currentDeps(),
        findAgent: () => ({ project: { id: 'p1' } }),
        stmts: {
          ...currentDeps().stmts,
          getLatestFinalizeReviewRoundForRun: { get: () => round },
        },
      } as unknown as RouteDeps);

      await maybeAutoStartFinalizeForSession('s1');
      expect(startFinalizeRunBackground).not.toHaveBeenCalled();

      round.person_choice = 'keep_fixing';
      await maybeAutoStartFinalizeForSession('s1');
      expect(startFinalizeRunBackground).toHaveBeenCalledTimes(1);
    },
  );
});

describe('landing lock deferral', () => {
  it('retries the push when the holder releases the lock', async () => {
    acquirePushLock.mockResolvedValueOnce({ ok: false, heldBy: 'run-other' });
    runFinalizePush.mockResolvedValue({ ok: true });
    const first = await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    expect(first.kind).toBe('deferred');
    expect(runFinalizePush).not.toHaveBeenCalled();

    // The other run finishes landing and releases its hold.
    const other = await realAcquirePushLock(actualPushLock('p1', 'main', 'run-other'));
    if (!other.ok) throw new Error('test lock not acquired');
    other.handle.release();
    await settle();
    expect(runFinalizePush).toHaveBeenCalledTimes(1);
  });

  it('is retried by the sweep when the release was missed', async () => {
    acquirePushLock.mockResolvedValueOnce({ ok: false, heldBy: 'run-other' });
    runFinalizePush.mockResolvedValue({ ok: true });
    await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    __resetParkedRunStateForTests(); // forget the waiter, as after a missed event

    const results = await sweepParkedFinalizeRuns(PARKED_AT + 3 * 60_000);
    expect(results[0].outcome.kind).toBe('pushed');
    expect(runFinalizePush).toHaveBeenCalledTimes(1);
  });
});

describe('parked-run sweep', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  it('leaves Manual and Build and Review runs parked, with no notice', async () => {
    for (const l of ['manual', 'review']) {
      level = l;
      vi.setSystemTime(PARKED_AT + 60 * 60_000);
      const results = await sweepParkedFinalizeRuns();
      expect(results[0].outcome.kind).toBe('skipped');
    }
    expect(runFinalizePush).not.toHaveBeenCalled();
    expect(messages).toHaveLength(0);
  });

  it('leaves a flake-gated run for a person to push', async () => {
    run = { ...run, flake_recovered_jobs: 'not json' } as FinalizeRunRow;
    vi.setSystemTime(PARKED_AT + 60 * 60_000);
    const results = await sweepParkedFinalizeRuns();
    expect(results[0].outcome).toMatchObject({ kind: 'skipped' });
    expect(runFinalizePush).not.toHaveBeenCalled();
  });

  it('skips a run a newer run replaced', async () => {
    setFinalizeAutomationRouteDeps({
      stmts: {
        listParkedFinalizeRuns: { all: () => [run] },
        getLatestFinalizeRunForSession: { get: () => ({ id: 'run-new' }) },
        getSession: { get: () => session },
      },
    } as unknown as RouteDeps);
    const results = await sweepParkedFinalizeRuns(PARKED_AT + 60 * 60_000);
    expect(results[0].outcome).toEqual({ kind: 'skipped', reason: 'a newer run replaced it' });
  });

  it('posts one parked notice and wakes the epic manager once', async () => {
    card = { id: 'c1', epic_id: 'e1' };
    runFinalizePush.mockResolvedValue(refused('github_push_5xx'));

    vi.setSystemTime(PARKED_AT + 3 * 60_000);
    await sweepParkedFinalizeRuns();
    expect(messages.filter((m) => m.meta.kind === PARKED_NOTICE_KIND)).toHaveLength(0);

    vi.setSystemTime(PARKED_AT + NOTICE_AFTER);
    const results = await sweepParkedFinalizeRuns();
    expect(results[0].noticed).toBe(true);
    vi.setSystemTime(PARKED_AT + 3 * NOTICE_AFTER);
    await sweepParkedFinalizeRuns();
    vi.setSystemTime(PARKED_AT + 10 * NOTICE_AFTER);
    await sweepParkedFinalizeRuns();

    const notices = messages.filter((m) => m.meta.kind === PARKED_NOTICE_KIND);
    expect(notices).toHaveLength(1);
    expect(notices[0].meta).toMatchObject({ runId: 'run-parked' });
    expect(notices[0].content).toMatch(/github_push_5xx/);
    expect(noteWorkerEvent).toHaveBeenCalledTimes(1);
    expect(noteWorkerEvent).toHaveBeenCalledWith(
      'e1',
      expect.objectContaining({ kind: 'finalize_parked', cardId: 'c1', sessionId: 's1' }),
    );
  });

  it('backs off between attempts for a run whose push keeps failing', async () => {
    runFinalizePush.mockResolvedValue(refused('github_push_5xx'));
    await sweepParkedFinalizeRuns(PARKED_AT + 3 * 60_000);
    await sweepParkedFinalizeRuns(PARKED_AT + 3 * 60_000 + 30_000);
    expect(runFinalizePush).toHaveBeenCalledTimes(1);
    await sweepParkedFinalizeRuns(PARKED_AT + 3 * 60_000 + 61_000);
    expect(runFinalizePush).toHaveBeenCalledTimes(2);
  });
});

describe('a push that failed on a transient local error', () => {
  const exhausted = () =>
    new Error(
      'git status --porcelain exited 128: fatal: unable to create threaded lstat: Resource temporarily unavailable',
    );

  it('is retried and goes through without a person', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    runFinalizePush
      .mockRejectedValueOnce(exhausted())
      .mockResolvedValueOnce({
        ...refused('push_transient_failure'),
        message: 'Push failed: Cannot fork',
        transient: true,
      })
      .mockResolvedValue({ ok: true });

    const push = autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(runFinalizePush).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TRANSIENT_PUSH_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0));

    expect(await push).toEqual({ kind: 'pushed' });
    expect(runFinalizePush).toHaveBeenCalledTimes(3);
    expect(messages).toHaveLength(0);
  });

  it('stops when a person pushed the run between attempts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    runFinalizePush.mockRejectedValue(exhausted());
    const push = autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    await vi.advanceTimersByTimeAsync(1_000);
    run = { ...run, status: 'pushed' } as FinalizeRunRow;
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await push).kind).toBe('deferred');
    expect(runFinalizePush).toHaveBeenCalledTimes(1);
  });

  it('stays with the sweep at a short interval through a long outage', async () => {
    runFinalizePush.mockRejectedValue(exhausted());
    const HOUR = 60 * 60_000;
    for (let t = 3 * 60_000; t <= HOUR; t += 60_000) await sweepParkedFinalizeRuns(PARKED_AT + t);

    const notices = messages.filter((m) => m.meta.kind === PARKED_NOTICE_KIND);
    expect(notices).toHaveLength(1);
    expect(notices[0].content).toMatch(/Resource temporarily unavailable/);
    expect(notices[0].content).toMatch(/Automation keeps retrying/);

    // The host recovers: the next few minutes are enough.
    runFinalizePush.mockReset();
    runFinalizePush.mockResolvedValue({ ok: true });
    for (let t = HOUR + 60_000; t <= HOUR + 4 * 60_000; t += 60_000) {
      await sweepParkedFinalizeRuns(PARKED_AT + t);
    }
    expect(runFinalizePush).toHaveBeenCalled();
  });

  it('a permanent error is tried once and parks with the plain message', async () => {
    runFinalizePush.mockRejectedValue(new Error('fatal: not a git repository'));
    const outcome = await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' });
    expect(outcome).toMatchObject({ kind: 'push_failed', transient: false });
    expect(runFinalizePush).toHaveBeenCalledTimes(1);

    await sweepParkedFinalizeRuns(PARKED_AT + NOTICE_AFTER);
    expect(messages.at(-1)!.content).toBe(
      'Finalize: this run has been ready to push for 5 min and automation has not pushed it: ' +
        'the push failed (fatal: not a git repository). Push it, or start Finalize again.',
    );
  });
});

describe('a parked run whose required QA did not pass', () => {
  beforeEach(() => {
    worktreeHead = 'validated';
    run = {
      ...run,
      validated_head_sha: 'validated',
      qa_outcome: JSON.stringify({
        status: 'failed',
        mode: 'required',
        headSha: 'validated',
        reason: '1 of 2 cases failed: Pay.',
      }),
    };
    wire();
  });

  it('waits for a person, and says why once', async () => {
    const later = PARKED_AT + NOTICE_AFTER + 60_000;
    const [swept] = await sweepParkedFinalizeRuns(later);
    expect(swept).toMatchObject({ outcome: { kind: 'blocked' }, noticed: true });
    expect(messages.at(-1)!.content).toContain('QA failed: 1 of 2 cases failed: Pay');
    expect(runFinalizePush).not.toHaveBeenCalled();
    expect(startFinalizeRunBackground).not.toHaveBeenCalled();
  });

  it('starts over once the session committed something new', async () => {
    worktreeHead = 'fixed';
    startFinalizeRunBackground.mockResolvedValue({ ok: true, runId: 'run-new', status: 'queued' });
    expect(await autoPushReadyFinalizeRun({ sessionId: session.id, runId: run.id })).toEqual({
      kind: 'restarted',
      runId: 'run-new',
    });
    expect(runFinalizePush).not.toHaveBeenCalled();
  });
});

describe('parkedRunNeedsPerson', () => {
  const needs = (after = 0) => parkedRunNeedsPerson('s1', 'run-parked', PARKED_AT + after);
  const HOUR = 60 * 60_000;

  it('is null while automation can still push, however long that takes', async () => {
    expect(needs(HOUR)).toBeNull();
    acquirePushLock.mockResolvedValue({ ok: false, heldBy: 'other' });
    await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' }, []);
    expect(needs(HOUR)).toBeNull();
  });

  it('names the flake gate and a level that does not push', () => {
    run.flake_recovered_jobs = '{"status":"blocked","jobs":[]}';
    expect(needs()).toContain('flake gate');
    run.flake_recovered_jobs = null;
    level = 'review';
    expect(needs()).toContain('manual push');
    run.status = 'pushing';
    expect(needs()).toBeNull();
  });

  it('names a used-up restart limit at once, and a push that keeps failing after a while', async () => {
    runFinalizePush.mockResolvedValue(refused('no_worktree'));
    await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' }, []);
    expect(needs(60_000)).toBeNull();
    expect(needs(HOUR)).toContain('no_worktree');

    runFinalizePush.mockResolvedValue(refused('push_in_flight'));
    await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' }, []);
    expect(needs(HOUR)).toBeNull();

    for (let i = 0; i < 20; i++) {
      messages.push({ sessionId: 's1', content: '', meta: { kind: PARKED_RESTART_KIND } });
    }
    runFinalizePush.mockResolvedValue(refused('base_branch_moved'));
    await autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run-parked' }, []);
    expect(needs()).toContain('base');
  });
});
