/**
 * A stuck-run reap is terminal. The reaper flips a stalled `running` run to
 * `infra_error` while its orchestrator may still be alive and awaiting a step;
 * when that step finally returns, nothing the orchestrator writes afterwards may
 * replace the reap: not `ready_to_push` (auto-push would ship a run the Hub
 * already gave up on and re-triggered), and not `cancelled` or `failed` (the
 * `Finalize run interrupted` reason is what bounds the reap -> re-trigger loop).
 *
 * Real SQLite stmts; the phase runners are fakes, so no CLI or git is touched.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./base-drift.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./base-drift.js')>();
  return { ...actual };
});

import type { FinalizeRunRow, KanbanCardRow, Project } from '../types.js';
import { getDb, getStmts } from '../db.js';
import {
  runFinalize,
  setReadyToPushAutomationHook,
  type OrchestratorDeps,
  type OrchestratorOptions,
} from './orchestrator.js';
import {
  __clearFinalizeRunAbortRegistry,
  createFinalizeRunSignal,
  registerFinalizeRunAbort,
  unregisterFinalizeRunAbort,
} from './run-abort-registry.js';
import { runStuckRunReaper } from './stuck-run-reaper.js';
import type { StepRunResult } from './step-runner.js';

const card = {
  id: 'reap-card',
  board_id: 'board-1',
  title: 'Reap me',
  session_id: null,
} as unknown as KanbanCardRow;
const project = { id: 'reap-proj', name: 'p' } as Project;

const STEPS_OK: StepRunResult = { status: 'success', stepResults: [], activeSecondsBilled: 1 };

let counter = 0;

function makeDeps(runJobPhase: NonNullable<OrchestratorDeps['runJobPhase']>): {
  deps: OrchestratorDeps;
  broadcast: ReturnType<typeof vi.fn>;
} {
  const broadcast = vi.fn();
  const deps: OrchestratorDeps = {
    config: { personalOAuth: null },
    stmts: getStmts(),
    broadcast,
    runReviewer: vi.fn() as never,
    turnEnd: { subscribe: vi.fn(() => () => undefined) },
    pushAndCreatePr: vi.fn() as never,
    spawnSession: vi.fn() as never,
    resolveHeadSha: vi.fn().mockResolvedValue('deadbeefcafebabe'),
    resolveUncommittedChanges: vi.fn().mockResolvedValue({ dirty: false, summary: [] }) as never,
    dispatchAndWaitForTurnEnd: vi.fn().mockResolvedValue({ userMessagePersisted: true }),
    runRebasePhase: vi.fn().mockResolvedValue({
      kind: 'success',
      rebaseKind: 'noop',
      requiredFix: false,
      conflictsDispatchedCount: 0,
      activeSecondsBilled: 1,
    }) as never,
    loadCiConfigFromFile: vi.fn().mockResolvedValue({
      ok: true,
      config: {
        version: 2,
        on: ['finalize'],
        timeoutMinutes: 60,
        jobs: {
          checks: {
            runsOn: 'host',
            failFast: false,
            warmup: false,
            needs: [],
            retries: 0,
            matrixInclude: [{}],
            steps: [{ name: 'test', run: 'npm test' }],
          },
        },
      },
    }) as never,
    runReviewerDispatch: vi.fn().mockResolvedValue({
      kind: 'success',
      verdict: 'approved',
      threadCount: 0,
      activeSecondsBilled: 1,
    }) as never,
    runJobPhase,
    dispatchFixMessage: vi.fn() as never,
    emitRunSummary: vi.fn().mockResolvedValue(null) as never,
    transactional: <T>(fn: () => T) => fn(),
    newId: () => `reap-run-${++counter}`,
    log: vi.fn(),
  };
  return { deps, broadcast };
}

function opts(sessionId: string, extra: Partial<OrchestratorOptions> = {}): OrchestratorOptions {
  return {
    card,
    project,
    branch: 'feature/reap',
    headSha: `sha-${sessionId}`,
    baseBranch: 'main',
    worktreePath: '/tmp/reap-wt',
    sessionId,
    triggerSource: 'agent_block',
    triggeredByUserId: 'user-1',
    authorName: 'Test',
    authorEmail: 'test@example.com',
    mode: 'full',
    ...extra,
  };
}

/**
 * The checks phase strands a queued step (runner capacity never came), the
 * reaper sweeps the run, and only then does the step "complete" and hand back a
 * green result: the background work finishing after the reap.
 */
function stallThenReap(abort: (runId: string) => void): {
  runJobPhase: NonNullable<OrchestratorDeps['runJobPhase']>;
  reaped: string[];
} {
  const reaped: string[] = [];
  const runJobPhase = vi.fn(async (_deps: unknown, o: { runId: string }) => {
    getDb()
      .prepare(
        `INSERT INTO finalize_run_steps (run_id, step_index, name, state) VALUES (?, 0, 'test', 'queued')`,
      )
      .run(o.runId);
    const res = await runStuckRunReaper({
      stmts: getStmts(),
      broadcast: vi.fn(),
      abort,
      isLive: () => false,
      // An hour from now: every progress signal the run has is past the window.
      nowMs: () => Date.now() + 60 * 60_000,
      config: { orphanIdleMs: 60_000, hungIdleMs: 60_000 },
      logger: { warn: () => {}, log: () => {} },
    });
    reaped.push(...res.reaped.map((r) => r.runId));
    return STEPS_OK;
  }) as unknown as NonNullable<OrchestratorDeps['runJobPhase']>;
  return { runJobPhase, reaped };
}

function row(runId: string): FinalizeRunRow {
  return getStmts().getFinalizeRun.get(runId) as FinalizeRunRow;
}

function statusesBroadcastFor(broadcast: ReturnType<typeof vi.fn>, runId: string): string[] {
  return broadcast.mock.calls
    .map((c) => c[0] as { run_id?: string; status?: string })
    .filter((e) => e.run_id === runId && typeof e.status === 'string')
    .map((e) => e.status as string);
}

describe('NoAutoPushOfReapedRun: a reaped Finalize run stays reaped when its step completes', () => {
  const hook = vi.fn();
  beforeEach(() => {
    hook.mockReset();
    setReadyToPushAutomationHook(hook);
  });
  afterEach(() => {
    setReadyToPushAutomationHook(null);
    __clearFinalizeRunAbortRegistry();
  });

  it('registered orchestrator: the reap trips its signal and the reap is not overwritten', async () => {
    const { signal, abort } = createFinalizeRunSignal();
    let runId = '';
    const { runJobPhase, reaped } = stallThenReap(() => abort());
    const { deps, broadcast } = makeDeps(runJobPhase);

    const result = await runFinalize(
      deps,
      opts('reap-sess-live', {
        signal,
        onRunCreated: (id) => {
          runId = id;
          registerFinalizeRunAbort(id, abort);
        },
      }),
    );
    unregisterFinalizeRunAbort(runId);

    expect(reaped).toEqual([runId]);
    expect(result.kind).toBe('cancelled');
    const after = row(runId);
    expect(after.status).toBe('infra_error');
    expect(after.failure_reason).toMatch(/^Finalize run interrupted/);
    expect(hook).not.toHaveBeenCalled();
    // The reaper already announced the terminal; the orchestrator must not
    // follow it with a "cancelled" or "ready_to_push" of its own.
    expect(statusesBroadcastFor(broadcast, runId)).not.toContain('cancelled');
    expect(statusesBroadcastFor(broadcast, runId)).not.toContain('ready_to_push');
  });

  it('orchestrator the abort never reached: the late ready-to-push write is refused', async () => {
    let runId = '';
    const { runJobPhase, reaped } = stallThenReap(() => {});
    const { deps, broadcast } = makeDeps(runJobPhase);

    const result = await runFinalize(
      deps,
      opts('reap-sess-orphan', {
        onRunCreated: (id) => {
          runId = id;
        },
      }),
    );

    expect(reaped).toEqual([runId]);
    expect(result.kind).not.toBe('ready_to_push');
    const after = row(runId);
    expect(after.status).toBe('infra_error');
    expect(after.failure_reason).toMatch(/^Finalize run interrupted/);
    expect(after.validated_head_sha ?? null).toBeNull();
    expect(hook).not.toHaveBeenCalled();
    expect(statusesBroadcastFor(broadcast, runId)).not.toContain('ready_to_push');
  });
});

describe('finalize_runs writes after a reap (SQL guards)', () => {
  function reapedRun(id: string): void {
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha,
           idempotency_key, status, phase, trigger_source, triggered_by_user_id, author_name,
           author_email, started_at, failure_reason, ended_at)
         VALUES (?, 'c', 's', 'p', 'b', 'h', ?, 'infra_error', NULL, 'agent_block', 'u', 'a', 'e',
           1, ?, 2)`,
      )
      .run(id, `key-${id}`, 'Finalize run interrupted (stalled with no live orchestrator)');
  }

  it('markFinalizeRunReadyToPush only advances an in-flight run', () => {
    const s = getStmts();
    reapedRun('sql-reaped');
    expect(s.markFinalizeRunReadyToPush.run('abc', 'sql-reaped').changes).toBe(0);
    expect(row('sql-reaped').status).toBe('infra_error');
  });

  it('failFinalizeRun and updateFinalizeRunPhase leave an interrupted run alone', () => {
    const s = getStmts();
    reapedRun('sql-reaped-2');
    expect(s.failFinalizeRun.run('failed', 'step_failed', 'sql-reaped-2').changes).toBe(0);
    expect(s.updateFinalizeRunPhase.run('tasks', 'running', 'sql-reaped-2').changes).toBe(0);
    const after = row('sql-reaped-2');
    expect(after.status).toBe('infra_error');
    expect(after.failure_reason).toMatch(/^Finalize run interrupted/);
  });

  it('failFinalizeRun still finishes a run another way terminal (reviewer infra_error)', () => {
    const s = getStmts();
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha,
           idempotency_key, status, phase, trigger_source, triggered_by_user_id, author_name,
           author_email, started_at, failure_reason)
         VALUES ('sql-review', 'c', 's', 'p', 'b', 'h', 'key-sql-review', 'infra_error', NULL,
           'agent_block', 'u', 'a', 'e', 1, 'review_stalled')`,
      )
      .run();
    expect(s.failFinalizeRun.run('infra_error', 'review_stalled', 'sql-review').changes).toBe(1);
  });
});
