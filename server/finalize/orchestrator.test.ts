/**
 * Tests for the Finalize Code Changes orchestrator state machine.
 *
 * The orchestrator wires the four phase modules together; here we stub
 * every phase runner so the loop is deterministic. Each test exercises a
 * specific transition the state machine guarantees:
 *
 *   - Happy path: rebase → parse → review → tasks → push gate → push.
 *   - Rebase conflict: phase reports a dispatched conflict that resolves
 *     on the second outer pass (via the shared dispatchAndWaitForTurnEnd
 *     dep) — the orchestrator does not need to handle conflicts itself
 *     because the rebase phase swallows that flow internally.
 *   - Failed step: fix-dispatch fires, turn-end resolves, loop re-enters.
 *   - Reviewer requests changes: same fix-dispatch loop, no failed step.
 *   - Push gate refuses on a new HEAD: resolveHeadSha returns a different
 *     sha; orchestrator re-enters rebase rather than pushing.
 *   - Cancellation mid-run: cancel signal abort during the fix-dispatch
 *     wait resolves the whole run as cancelled.
 *   - Idempotency: a second call with the same (project, branch, head_sha)
 *     returns the existing row without re-running.
 *   - Stalled (live mode): the stall watchdog terminal is propagated.
 */
import { listKeptResults } from './kept-results.js';
import { randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { getStmts } from '../db.js';
import { recordReviewRound } from './review-history.js';
import type { ReviewSweepFile } from './review-convergence.js';
import type { FinalizeReviewRoundRow } from '../types.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Pass-through by default (the harness worktree has no git, so the real
// functions fail open); base-drift policy tests script specific outcomes.
vi.mock('./base-drift.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./base-drift.js')>();
  return {
    ...actual,
    inspectBaseDrift: vi.fn(actual.inspectBaseDrift),
    resolveBaseSha: vi.fn(actual.resolveBaseSha),
    branchChangedPaths: vi.fn(actual.branchChangedPaths),
  };
});

vi.mock('./drift-carry-over.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./drift-carry-over.js')>();
  return { ...actual, judgeCarryOver: vi.fn(actual.judgeCarryOver) };
});

import type { FinalizeRunRow, KanbanCardRow, Project, ReviewerThreadRow } from '../types.js';
import {
  computeIdempotencyKey,
  runFinalize,
  setReadyToPushAutomationHook,
  resolveMaxNoProgressNudges,
  DEFAULT_MAX_NO_PROGRESS_NUDGES,
  __test,
  type OrchestratorDeps,
  type OrchestratorOptions,
  type PushAndCreatePrResult,
} from './orchestrator.js';
import type { CiConfigParseResult } from './ci-config.js';
import { judgeCarryOver } from './drift-carry-over.js';
import { runRebasePhase } from './rebase.js';
import { classifyFailureReason, FINALIZE_INFRA_RETRY_NOT_OPENED_EVENT } from './infra-retry.js';
import { jobInstanceKey } from './base-drift-policy.js';
import { __resetFleetPrewarmForTests, fleetPrewarmDemand } from './runner-fleet-prewarm.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import {
  __resetLandingTurnsForTests,
  releaseLandingTurn,
  takeLandingTurn,
} from './landing-turn.js';
import { composeDispatchBody, type FixDispatchTrigger } from './fix-dispatch.js';
import type { RebasePhaseOutcome } from './rebase.js';
import type { ReviewerDispatchOutcome } from './reviewer-dispatch.js';
import type { StepRunResult } from './step-runner.js';
import type { FixDispatchResult } from './fix-dispatch.js';
import type { CardLifecycle } from './card-lifecycle.js';
import { FINALIZE_SETTLED_STATUSES } from './terminal-statuses.js';
import {
  __clearFinalizeRunAbortRegistry,
  createFinalizeRunSignal,
  isFinalizeRunLive,
  registerFinalizeRunAbort,
  unregisterFinalizeRunAbort,
} from './run-abort-registry.js';

// Fixtures

const fakeCard: KanbanCardRow = {
  id: 'card-1',
  column_id: 'col-1',
  board_id: 'board-1',
  title: 'Finalize me',
  description: '',
  priority: 'medium',
  assignee: 'agent-1',
  labels: '',
  session_id: 'sess-1',
  github_issue_url: null,
  pr_url: null,
  position: 0,
  created_by: 'user-1',
  assign_model: null,
  assign_engine: null,
  epic_id: null,
  pr_base_branch: null,
  documented: 0,
  dispatched_by_autonomous: 0,
  review_status: null,
} as unknown as KanbanCardRow;

const fakeProject: Project = { id: 'proj-1', name: 'p' } as Project;

const baseOpts = (overrides: Partial<OrchestratorOptions> = {}): OrchestratorOptions => ({
  card: fakeCard,
  project: fakeProject,
  branch: 'feature/x',
  headSha: 'deadbeefcafebabe',
  baseBranch: 'main',
  worktreePath: '/tmp/wt',
  sessionId: 'sess-1',
  triggerSource: 'ui_button',
  triggeredByUserId: 'user-1',
  authorName: 'Test',
  authorEmail: 'test@example.com',
  env: undefined,
  ...overrides,
});

// Fake DB

interface FakeRow extends Partial<FinalizeRunRow> {
  id: string;
  idempotency_key: string;
}

/**
 * Mirror of the per-phase pickers (`getLatestChecksRunForSession` /
 * `getLatestReviewRunForSession`): latest row for `sessionId` whose `mode`
 * is in `modes`, ordered by `started_at DESC, id DESC`.
 */
function latestRunForModes(
  rows: Map<string, FakeRow>,
  sessionId: string,
  modes: string[],
): FakeRow | undefined {
  const matches = [...rows.values()].filter(
    (r) => r.session_id === sessionId && r.mode != null && modes.includes(r.mode),
  );
  matches.sort((a, b) => {
    const sa = a.started_at ?? 0;
    const sb = b.started_at ?? 0;
    if (sb !== sa) return sb - sa;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
  return matches[0];
}

function makeStmts(): {
  stmts: OrchestratorDeps['stmts'];
  rows: Map<string, FakeRow>;
  byKey: Map<string, FakeRow>;
  threads: ReviewerThreadRow[];
  /** spy on phase writes */
  phaseCalls: Array<{ phase: string | null; status: string }>;
  /** spy on failFinalizeRun */
  failCalls: Array<{ status: string; reason: string; id: string }>;
} {
  const rows = new Map<string, FakeRow>();
  const byKey = new Map<string, FakeRow>();
  const threads: ReviewerThreadRow[] = [];
  const phaseCalls: Array<{ phase: string | null; status: string }> = [];
  const failCalls: Array<{ status: string; reason: string; id: string }> = [];

  const stmts: OrchestratorDeps['stmts'] = {
    getFinalizeRun: {
      get: vi.fn((id: string) => rows.get(id)),
    } as unknown as OrchestratorDeps['stmts']['getFinalizeRun'],
    getFinalizeRunByIdempotencyKey: {
      get: vi.fn((key: string) => byKey.get(key)),
    } as unknown as OrchestratorDeps['stmts']['getFinalizeRunByIdempotencyKey'],
    insertFinalizeRun: {
      run: vi.fn(
        (
          id: string,
          cardId: string,
          sessionId: string | null,
          projectId: string,
          branch: string,
          headSha: string,
          idempotencyKey: string,
          status: string,
          phase: string | null,
          triggerSource: string,
          worktreePath: string | null,
          triggeredByUserId: string,
          authorName: string,
          authorEmail: string,
          retryOfRunId: string | null,
          startedAt: number,
          mode?: string,
        ) => {
          if (byKey.has(idempotencyKey)) {
            const err = new Error('UNIQUE constraint failed: finalize_runs.idempotency_key');
            (err as unknown as { code: string }).code = 'SQLITE_CONSTRAINT_UNIQUE';
            throw err;
          }
          const row: FakeRow = {
            id,
            card_id: cardId,
            session_id: sessionId,
            project_id: projectId,
            branch,
            head_sha: headSha,
            idempotency_key: idempotencyKey,
            status: status as FinalizeRunRow['status'],
            phase: phase as FinalizeRunRow['phase'],
            trigger_source: triggerSource as FinalizeRunRow['trigger_source'],
            worktree_path: worktreePath,
            triggered_by_user_id: triggeredByUserId,
            author_name: authorName,
            author_email: authorEmail,
            retry_of_run_id: retryOfRunId,
            active_seconds_consumed: 0,
            started_at: startedAt,
            ended_at: null,
            reviewer_verdict: null,
            failure_reason: null,
            failed_step_index: null,
            failed_step_name: null,
            failed_step_exit_code: null,
            pr_url: null,
            loop_round: 0,
            mode: (mode as FinalizeRunRow['mode']) ?? 'full',
          };
          rows.set(id, row);
          byKey.set(idempotencyKey, row);
        },
      ),
    } as unknown as OrchestratorDeps['stmts']['insertFinalizeRun'],
    updateFinalizeRunPhase: {
      run: vi.fn((phase: string | null, status: string, id: string) => {
        phaseCalls.push({ phase, status });
        const row = rows.get(id);
        if (row) {
          row.phase = phase as FinalizeRunRow['phase'];
          row.status = status as FinalizeRunRow['status'];
        }
      }),
    } as unknown as OrchestratorDeps['stmts']['updateFinalizeRunPhase'],
    updateFinalizeRunActiveSeconds: {
      run: vi.fn((seconds: number, id: string) => {
        const row = rows.get(id);
        if (row) row.active_seconds_consumed = (row.active_seconds_consumed ?? 0) + seconds;
      }),
    } as unknown as OrchestratorDeps['stmts']['updateFinalizeRunActiveSeconds'],
    updateFinalizeRunSessionId: {
      run: vi.fn((sessionId: string | null, id: string) => {
        const row = rows.get(id);
        if (row) row.session_id = sessionId;
      }),
    } as unknown as OrchestratorDeps['stmts']['updateFinalizeRunSessionId'],
    updateFinalizeRunWorktreePath: {
      run: vi.fn((path: string | null, id: string) => {
        const row = rows.get(id);
        if (row) row.worktree_path = path;
      }),
    } as unknown as OrchestratorDeps['stmts']['updateFinalizeRunWorktreePath'],
    updateFinalizeRunCleanMergeRounds: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['updateFinalizeRunCleanMergeRounds'],
    updateFinalizeRunValidatedBaseSha: {
      run: vi.fn(() => {}),
    } as unknown as OrchestratorDeps['stmts']['updateFinalizeRunValidatedBaseSha'],
    updateFinalizeRunLoopRound: {
      run: vi.fn((round: number, id: string) => {
        const row = rows.get(id);
        if (row) row.loop_round = round;
      }),
    } as unknown as OrchestratorDeps['stmts']['updateFinalizeRunLoopRound'],
    updateFinalizeRunReviewerVerdict: {
      run: vi.fn((verdict: string | null, id: string) => {
        const row = rows.get(id);
        if (row) row.reviewer_verdict = verdict as FinalizeRunRow['reviewer_verdict'];
      }),
    } as unknown as OrchestratorDeps['stmts']['updateFinalizeRunReviewerVerdict'],
    updateFinalizeRunReviewerDiffOnly: {
      run: vi.fn((reason: string | null, id: string) => {
        const row = rows.get(id);
        if (row) row.reviewer_diff_only = reason;
      }),
    } as unknown as NonNullable<OrchestratorDeps['stmts']['updateFinalizeRunReviewerDiffOnly']>,
    failFinalizeRun: {
      run: vi.fn((status: string, reason: string, id: string) => {
        failCalls.push({ status, reason, id });
        const row = rows.get(id);
        if (row) {
          row.status = status as FinalizeRunRow['status'];
          row.failure_reason = reason;
          row.ended_at = Date.now();
        }
      }),
    } as unknown as OrchestratorDeps['stmts']['failFinalizeRun'],
    markFinalizeRunPushed: {
      run: vi.fn((id: string) => {
        const row = rows.get(id);
        if (row) {
          row.status = 'pushed';
          row.phase = 'push';
          row.ended_at = Date.now();
        }
      }),
    } as unknown as OrchestratorDeps['stmts']['markFinalizeRunPushed'],
    markFinalizeRunReadyToPush: {
      // Mirror the compare-and-set UPDATE (only an in-flight row advances):
      // refuse to resurrect a settled row and report `changes` like
      // better-sqlite3 so the orchestrator's changes-check is exercised.
      run: vi.fn((validatedHeadSha: string, id: string) => {
        const row = rows.get(id);
        if (!row || (FINALIZE_SETTLED_STATUSES as readonly string[]).includes(row.status ?? '')) {
          return { changes: 0, lastInsertRowid: 0 };
        }
        row.status = 'ready_to_push';
        row.phase = null;
        row.validated_head_sha = validatedHeadSha;
        row.ended_at = Date.now();
        return { changes: 1, lastInsertRowid: 0 };
      }),
    } as unknown as OrchestratorDeps['stmts']['markFinalizeRunReadyToPush'],
    getLatestChecksRunForSession: {
      get: vi.fn((sessionId: string) => latestRunForModes(rows, sessionId, ['checks', 'full'])),
    } as unknown as OrchestratorDeps['stmts']['getLatestChecksRunForSession'],
    getLatestReviewRunForSession: {
      get: vi.fn((sessionId: string) => latestRunForModes(rows, sessionId, ['review', 'full'])),
    } as unknown as OrchestratorDeps['stmts']['getLatestReviewRunForSession'],
    updateFinalizeRunPrUrl: {
      run: vi.fn((prUrl: string, id: string) => {
        const row = rows.get(id);
        if (row) row.pr_url = prUrl;
      }),
    } as unknown as OrchestratorDeps['stmts']['updateFinalizeRunPrUrl'],
    insertReviewerThread: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['insertReviewerThread'],
    deleteReviewerThreadsForRun: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['deleteReviewerThreadsForRun'],
    addMessage: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['addMessage'],
    touchSession: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['touchSession'],
    getMessageById: {
      get: vi.fn(() => undefined),
    } as unknown as OrchestratorDeps['stmts']['getMessageById'],
    getMessages: {
      all: vi.fn(() => []),
    } as unknown as OrchestratorDeps['stmts']['getMessages'],
    upsertFinalizeRunStep: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['upsertFinalizeRunStep'],
    beginFinalizeRunStepAttempt: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['beginFinalizeRunStepAttempt'],
    finishFinalizeRunStepIfAttempt: {
      // Terminal writes must report changes>0 or announceStepEnd treats them
      // as stale (out-of-order) and drops the broadcast.
      run: vi.fn(() => ({ changes: 1 })),
    } as unknown as OrchestratorDeps['stmts']['finishFinalizeRunStepIfAttempt'],
    attachFinalizeRunStepLog: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['attachFinalizeRunStepLog'],
    listFinalizeRunStepsForRun: {
      all: vi.fn(() => []),
    } as unknown as OrchestratorDeps['stmts']['listFinalizeRunStepsForRun'],
    markFinalizeRunStepSkippedIfPending: {
      run: vi.fn(() => ({ changes: 0 })),
    } as unknown as OrchestratorDeps['stmts']['markFinalizeRunStepSkippedIfPending'],
    backfillFinalizeRunFailedStep: {
      run: vi.fn(() => ({ changes: 0 })),
    } as unknown as OrchestratorDeps['stmts']['backfillFinalizeRunFailedStep'],
    upsertFinalizeRunJob: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['upsertFinalizeRunJob'],
    updateMessageContentAndMetadata: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['updateMessageContentAndMetadata'],
    listFinalizeRunJobsForRun: {
      all: vi.fn(() => []),
    } as unknown as OrchestratorDeps['stmts']['listFinalizeRunJobsForRun'],
    upsertFinalizeRunJobAttempt: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['upsertFinalizeRunJobAttempt'],
    // A green run records one `passed` attempt row per job instance. The flake
    // gate fails CLOSED on missing history, so the default must model a real
    // green round rather than an empty table.
    listFinalizeRunJobAttemptsForRun: {
      all: vi.fn(() => [
        {
          job_id: 'checks',
          matrix_key: '',
          round: 0,
          state: 'passed',
          head_sha: 'deadbeefcafebabe',
        },
      ]),
    } as unknown as OrchestratorDeps['stmts']['listFinalizeRunJobAttemptsForRun'],
    setFinalizeRunFlakeRecoveredJobs: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['setFinalizeRunFlakeRecoveredJobs'],
    upsertFinalizeTestHistory: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['upsertFinalizeTestHistory'],
    listFinalizeQuarantineForProject: {
      all: vi.fn(() => []),
    } as unknown as OrchestratorDeps['stmts']['listFinalizeQuarantineForProject'],
    listReviewerThreadsForRun: {
      all: vi.fn(() => threads),
    } as unknown as OrchestratorDeps['stmts']['listReviewerThreadsForRun'],
    upsertFinalizeOutcome: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['upsertFinalizeOutcome'],
    insertFinalizeMetric: {
      run: vi.fn(),
    } as unknown as OrchestratorDeps['stmts']['insertFinalizeMetric'],
    // No server-stored CI config in these tests — the committed loader
    // (injected per-test) is authoritative, so this read returns nothing.
    getFinalizeServerCi: {
      get: vi.fn(() => undefined),
    } as unknown as OrchestratorDeps['stmts']['getFinalizeServerCi'],
  };

  return { stmts, rows, byKey, threads, phaseCalls, failCalls };
}

// Fake phase runners

function fakeRunRebase(
  outcome: RebasePhaseOutcome,
): NonNullable<OrchestratorDeps['runRebasePhase']> {
  return vi.fn().mockResolvedValue(outcome) as never;
}

function fakeRunCi(
  result: CiConfigParseResult,
): NonNullable<OrchestratorDeps['loadCiConfigFromFile']> {
  return vi.fn().mockResolvedValue(result) as never;
}

function fakeRunReview(
  outcome: ReviewerDispatchOutcome,
): NonNullable<OrchestratorDeps['runReviewerDispatch']> {
  return vi.fn().mockResolvedValue(outcome) as never;
}

function fakeRunSteps(outcome: StepRunResult): NonNullable<OrchestratorDeps['runJobPhase']> {
  return vi.fn().mockResolvedValue(outcome) as never;
}

function fakeDispatchFix(
  outcome: FixDispatchResult,
): NonNullable<OrchestratorDeps['dispatchFixMessage']> {
  return vi.fn().mockResolvedValue(outcome) as never;
}

// Default success outcomes for "everything green"

const REBASE_OK: RebasePhaseOutcome = {
  kind: 'success',
  rebaseKind: 'noop',
  requiredFix: false,
  conflictsDispatchedCount: 0,
  activeSecondsBilled: 5,
};

const CI_OK = {
  ok: true as const,
  config: {
    version: 2 as const,
    on: ['finalize'] as ['finalize'],
    timeoutMinutes: 60 as const,
    jobs: {
      checks: {
        runsOn: 'host',
        failFast: false,
        warmup: false,
        needs: [] as string[],
        retries: 0,
        matrixInclude: [{}],
        steps: [{ name: 'test', run: 'npm test' }],
      },
    },
  },
};

const REVIEW_OK: ReviewerDispatchOutcome = {
  kind: 'success',
  verdict: 'approved',
  threadCount: 0,
  activeSecondsBilled: 30,
};

const STEPS_OK: StepRunResult = {
  status: 'success',
  stepResults: [],
  activeSecondsBilled: 1,
};

const FIX_TURN_ENDED: FixDispatchResult = {
  outcome: 'turn_ended',
  messageId: 'msg-1',
  activeSecondsBilled: 1,
};

// Deps factory

function makeDeps(overrides: Partial<OrchestratorDeps> = {}): {
  deps: OrchestratorDeps;
  broadcast: ReturnType<typeof vi.fn>;
  stmts: ReturnType<typeof makeStmts>;
  pushed: ReturnType<typeof vi.fn>;
  resolveHead: ReturnType<typeof vi.fn>;
  resolveUncommitted: ReturnType<typeof vi.fn>;
  dispatchAndWaitForTurnEnd: ReturnType<typeof vi.fn>;
  emitRunSummary: ReturnType<typeof vi.fn>;
} {
  const stmts = makeStmts();
  const broadcast = vi.fn();
  const pushed = vi
    .fn()
    .mockResolvedValue({ prUrl: 'https://github.com/o/r/pull/1' } satisfies PushAndCreatePrResult);
  const resolveHead = vi.fn().mockResolvedValue('deadbeefcafebabe');
  // Default clean stub so the §6 no-progress guard never shells out to a real
  // `git status` — keeps the harness git-free. Tests that exercise the guard
  // inject their own resolver.
  const resolveUncommitted = vi.fn().mockResolvedValue({ dirty: false, summary: [] });
  const dispatchAndWaitForTurnEnd = vi.fn().mockResolvedValue({ userMessagePersisted: true });
  // Stubbed by default so these tests never shell out to git or reach an LLM.
  const emitRunSummary = vi.fn().mockResolvedValue(null);
  let counter = 0;

  const deps: OrchestratorDeps = {
    config: { personalOAuth: null },
    stmts: stmts.stmts,
    broadcast,
    runReviewer: vi.fn() as never,
    turnEnd: { subscribe: vi.fn(() => () => undefined) },
    pushAndCreatePr: pushed,
    spawnSession: vi
      .fn()
      .mockResolvedValue({ sessionId: 'spawned-sess', worktreePath: '/tmp/spawn-wt' }),
    resolveHeadSha: resolveHead,
    resolveUncommittedChanges: resolveUncommitted as never,
    dispatchAndWaitForTurnEnd,
    runRebasePhase: fakeRunRebase(REBASE_OK),
    loadCiConfigFromFile: fakeRunCi(CI_OK),
    runReviewerDispatch: fakeRunReview(REVIEW_OK),
    runJobPhase: fakeRunSteps(STEPS_OK),
    dispatchFixMessage: fakeDispatchFix(FIX_TURN_ENDED),
    emitRunSummary: emitRunSummary as unknown as OrchestratorDeps['emitRunSummary'],
    transactional: <T>(fn: () => T) => fn(),
    now: () => 1_700_000_000_000,
    newId: () => `run-${++counter}`,
    log: vi.fn(),
    ...overrides,
  };

  return {
    deps,
    broadcast,
    stmts,
    pushed,
    resolveHead,
    resolveUncommitted,
    dispatchAndWaitForTurnEnd,
    emitRunSummary,
  };
}

beforeEach(() => {
  vi.useRealTimers();
  // The §10/§14 retry tests in this file were written against the historical
  // single-auto-retry contract. The generation cap now defaults to 2 (generic
  // infra) so a run survives a double reclaim; pin it back to 1 here for
  // deterministic single-retry mechanics. The raised-cap behavior has its own
  // dedicated coverage (see "double-reclaim survival" below + infra-retry.test).
  process.env.FINALIZE_MAX_INFRA_RETRY_GENERATIONS = '1';
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.FINALIZE_MAX_INFRA_RETRY_GENERATIONS;
  delete process.env.FINALIZE_MAX_RECLAIM_RETRY_GENERATIONS;
});

// Tests

describe('computeIdempotencyKey', () => {
  it('produces a stable 64-char hex digest', () => {
    const a = computeIdempotencyKey({ projectId: 'p', branch: 'feature/x', headSha: 'aaa' });
    const b = computeIdempotencyKey({ projectId: 'p', branch: 'feature/x', headSha: 'aaa' });
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
  });

  it('differs when any input differs', () => {
    const base = { projectId: 'p', branch: 'feature/x', headSha: 'aaa' };
    expect(computeIdempotencyKey(base)).not.toBe(
      computeIdempotencyKey({ ...base, headSha: 'bbb' }),
    );
    expect(computeIdempotencyKey(base)).not.toBe(
      computeIdempotencyKey({ ...base, branch: 'feature/y' }),
    );
    expect(computeIdempotencyKey(base)).not.toBe(
      computeIdempotencyKey({ ...base, projectId: 'q' }),
    );
  });

  it('separates split-mode runs on the same head sha', () => {
    const base = { projectId: 'p', branch: 'feature/x', headSha: 'aaa' } as const;
    const full = computeIdempotencyKey({ ...base, mode: 'full' });
    const checks = computeIdempotencyKey({ ...base, mode: 'checks' });
    const review = computeIdempotencyKey({ ...base, mode: 'review' });
    expect(new Set([full, checks, review]).size).toBe(3);
    // Omitting `mode` resolves to the historical `'full'` key.
    expect(computeIdempotencyKey(base)).toBe(full);
  });
});

describe('runFinalize — split modes', () => {
  afterEach(() => {
    setReadyToPushAutomationHook(null);
  });

  it('checks mode runs the tasks phase, skips the reviewer, and parks at ready_to_push', async () => {
    const review = fakeRunReview(REVIEW_OK);
    const steps = fakeRunSteps(STEPS_OK);
    const { deps, stmts } = makeDeps({
      runReviewerDispatch: review,
      runJobPhase: steps,
    });

    const result = await runFinalize(deps, baseOpts({ mode: 'checks' }));

    expect(result.kind).toBe('ready_to_push');
    expect(review).not.toHaveBeenCalled();
    expect(steps).toHaveBeenCalledTimes(1);
    expect(stmts.stmts.markFinalizeRunReadyToPush.run).toHaveBeenCalledTimes(1);
  });

  it('review mode runs the reviewer, skips the tasks phase, and parks at ready_to_push', async () => {
    const review = fakeRunReview(REVIEW_OK);
    const steps = fakeRunSteps(STEPS_OK);
    const { deps, stmts } = makeDeps({
      runReviewerDispatch: review,
      runJobPhase: steps,
    });

    const result = await runFinalize(deps, baseOpts({ mode: 'review' }));

    expect(result.kind).toBe('ready_to_push');
    expect(review).toHaveBeenCalledTimes(1);
    expect(steps).not.toHaveBeenCalled();
    expect(stmts.stmts.markFinalizeRunReadyToPush.run).toHaveBeenCalledTimes(1);
  });

  it('fails closed (terminates) when a NON-clean flake gate cannot be persisted', async () => {
    const { deps, stmts } = makeDeps({
      runReviewerDispatch: fakeRunReview(REVIEW_OK),
      runJobPhase: fakeRunSteps(STEPS_OK),
    });
    // History query throws → classifyRunFlakeRecovery yields a `blocked` gate…
    (stmts.stmts.listFinalizeRunJobAttemptsForRun as unknown as { all: () => unknown }).all =
      () => {
        throw new Error('attempts query down');
      };
    // …and persisting that blocked verdict also throws → it can't be durably
    // recorded, so the run must NOT park as auto-pushable.
    (stmts.stmts.setFinalizeRunFlakeRecoveredJobs as unknown as { run: () => unknown }).run =
      () => {
        throw new Error('gate write down');
      };

    const result = await runFinalize(deps, baseOpts({ mode: 'checks' }));

    // Terminate instead of ready_to_push: a later automation pass would
    // otherwise read the NULL column as clean and auto-push the unverified run.
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') expect(result.status).toBe('infra_error');
    expect(stmts.stmts.markFinalizeRunReadyToPush.run).not.toHaveBeenCalled();
  });

  it('still parks (automation withheld) when a NON-clean gate IS persisted', async () => {
    const { deps, stmts } = makeDeps({
      runReviewerDispatch: fakeRunReview(REVIEW_OK),
      runJobPhase: fakeRunSteps(STEPS_OK),
    });
    // Blocked gate (history query throws) but the verdict persists fine.
    (stmts.stmts.listFinalizeRunJobAttemptsForRun as unknown as { all: () => unknown }).all =
      () => {
        throw new Error('attempts query down');
      };

    const result = await runFinalize(deps, baseOpts({ mode: 'checks' }));

    expect(result.kind).toBe('ready_to_push');
    expect(stmts.stmts.markFinalizeRunReadyToPush.run).toHaveBeenCalledTimes(1);
    // The blocked verdict was durably written so the automation-runner can
    // re-check it and withhold auto-push.
    expect(stmts.stmts.setFinalizeRunFlakeRecoveredJobs.run).toHaveBeenCalled();
  });

  // Shared fixture: a green v2 run whose only flake signal is one shard that
  // passed on a same-commit `retries:` rerun (an intra-phase config-retry
  // recovery). The cross-round attempt history is CLEAN (one passed row), so
  // whether auto-push is withheld hinges entirely on the intra-phase fold.
  const makeIntraPhaseRetryDeps = () => {
    const ciV2 = {
      ok: true as const,
      config: {
        version: 2 as const,
        on: ['finalize'] as ['finalize'],
        timeoutMinutes: 45,
        jobs: {
          server: {
            runsOn: 'ubuntu-24.04',
            failFast: false,
            warmup: false,
            needs: [],
            retries: 2,
            matrixInclude: [{}],
            steps: [{ name: 't', run: 'npm test' }],
          },
        },
      },
    };
    const made = makeDeps({
      loadCiConfigFromFile: vi.fn().mockResolvedValue(ciV2) as never,
      runJobPhase: vi.fn().mockResolvedValue({
        status: 'success',
        stepResults: [],
        activeSecondsBilled: 5,
        flakeRecoveredInstances: [{ jobId: 'server', matrixKey: '', failureCount: 1 }],
      }) as never,
    });
    (made.stmts.stmts.listFinalizeRunJobAttemptsForRun as unknown as { all: () => unknown }).all =
      () => [
        {
          job_id: 'server',
          matrix_key: '',
          round: 1,
          state: 'passed',
          exit_code: 0,
          head_sha: 'sha',
        },
      ];
    return made;
  };

  const lastFlakeGateWrite = (stmts: ReturnType<typeof makeDeps>['stmts']): string | null => {
    const calls = (
      stmts.stmts.setFinalizeRunFlakeRecoveredJobs.run as unknown as {
        mock: { calls: unknown[][] };
      }
    ).mock.calls;
    return calls.length > 0 ? (calls[calls.length - 1][0] as string | null) : null;
  };

  it('does NOT withhold auto-push for a same-commit config-retry recovery by default', async () => {
    // "Just because it had to retry doesn't mean it shouldn't push." Configuring
    // `retries:` on a job is the operator's explicit acceptance that a
    // rerun-to-green is a valid merge signal for it (GHA/Playwright/Jest parity).
    // So by default an intra-phase config-retry recovery must land clean and
    // auto-push, NOT be withheld.
    const { deps, stmts } = makeIntraPhaseRetryDeps();

    const result = await runFinalize(deps, baseOpts({ mode: 'checks' }));

    expect(result.kind).toBe('ready_to_push');
    // A clean gate serializes to NULL — no flake verdict was written.
    expect(lastFlakeGateWrite(stmts)).toBeNull();
  });

  it('withholds auto-push for a same-commit config-retry recovery when FINALIZE_RETRY_RECOVERY_BLOCKS_PUSH is set', async () => {
    // Opt-in strict mode: an operator who wants a human in the loop on every
    // rerun-to-green sets the env flag, and the intra-phase recovery is folded
    // into the gate exactly like a cross-round laundered flake.
    const { deps, stmts } = makeIntraPhaseRetryDeps();

    const result = await runFinalize(
      deps,
      baseOpts({
        mode: 'checks',
        env: { ...process.env, FINALIZE_RETRY_RECOVERY_BLOCKS_PUSH: '1' },
      }),
    );

    // Run parks (a human may still push); it must NOT terminate.
    expect(result.kind).toBe('ready_to_push');
    // The gate persisted a NON-null flake_recovered verdict → auto-push withheld.
    const serialized = lastFlakeGateWrite(stmts);
    expect(serialized).not.toBeNull();
    const gate = JSON.parse(serialized as string) as {
      status: string;
      jobs: Array<{ jobId: string }>;
    };
    expect(gate.status).toBe('flake_recovered');
    expect(gate.jobs.map((j) => j.jobId)).toContain('server');
  });

  it('re-dispatches a fix turn that was killed instead of failing the run', async () => {
    // Regression: one fix turn killed mid-flight (wall timeout, errored CLI
    // exit) used to end the run as `dispatch_failure`. The failure is now fed
    // back to the session and the fix dispatched again.
    const steps = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'failure',
        stepResults: [],
        failedStep: {
          index: 0,
          name: 'unit-tests',
          run: 'npm test',
          exitCode: 1,
          outputTail: ['boom'],
        },
        activeSecondsBilled: 5,
      })
      .mockResolvedValue(STEPS_OK);
    const dispatch = vi
      .fn()
      .mockResolvedValueOnce({
        outcome: 'spawn_failed',
        terminationReason: 'chat_wall_timeout',
        messageId: 'msg-fix-1',
        activeSecondsBilled: 1,
      })
      .mockResolvedValue(FIX_TURN_ENDED);
    const { deps, stmts } = makeDeps({
      runJobPhase: steps as never,
      dispatchFixMessage: dispatch as never,
      maxFixRedispatches: 2,
    });

    const result = await runFinalize(deps, baseOpts());

    expect(dispatch).toHaveBeenCalledTimes(2);
    const retryOpts = dispatch.mock.calls[1][1] as { bodyOverride?: string };
    expect(retryOpts.bodyOverride).toContain('your previous fix turn did not finish');
    expect(retryOpts.bodyOverride).toContain('unit-tests');
    expect(stmts.failCalls.some((c) => c.reason === 'dispatch_failure')).toBe(false);
    expect(result.kind).toBe('ready_to_push');
  });

  it('fails as dispatch_failure when the human stopped the fix turn', async () => {
    const dispatch = fakeDispatchFix({
      outcome: 'spawn_failed',
      terminationReason: 'user_cancel',
      messageId: 'msg-fix',
      activeSecondsBilled: 1,
    });
    const { deps, stmts } = makeDeps({
      runJobPhase: fakeRunSteps({
        status: 'failure',
        stepResults: [],
        failedStep: { index: 0, name: 'unit-tests', run: 'npm test', exitCode: 1, outputTail: [] },
        activeSecondsBilled: 5,
      }),
      dispatchFixMessage: dispatch,
      maxFixRedispatches: 2,
    });

    const result = await runFinalize(deps, baseOpts());

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('failed');
    expect(stmts.failCalls.some((c) => c.reason === 'dispatch_failure')).toBe(true);
  });

  it('checks mode still dispatches a fix when the tasks phase fails', async () => {
    const failingSteps = fakeRunSteps({
      status: 'failure',
      stepResults: [],
      failedStep: {
        index: 0,
        name: 'unit-tests',
        run: 'npm test',
        exitCode: 1,
        outputTail: ['boom'],
      },
      activeSecondsBilled: 5,
    });
    // Re-enter after the fix turn ends with green steps so the run lands.
    const review = fakeRunReview(REVIEW_OK);
    const dispatch = fakeDispatchFix(FIX_TURN_ENDED);
    const { deps } = makeDeps({
      runReviewerDispatch: review,
      runJobPhase: failingSteps,
      dispatchFixMessage: dispatch,
    });

    // Stop after the first failing pass to keep the test bounded.
    const result = await runFinalize(deps, baseOpts({ mode: 'checks' }));
    void result;
    expect(review).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalled();
  });

  it('does NOT fire the ready-to-push automation hook for a partial run', async () => {
    const hook = vi.fn();
    setReadyToPushAutomationHook(hook);
    const { deps } = makeDeps();

    const result = await runFinalize(deps, baseOpts({ mode: 'checks' }));
    expect(result.kind).toBe('ready_to_push');
    expect(hook).not.toHaveBeenCalled();
  });

  it('DOES fire the ready-to-push automation hook for a full run', async () => {
    const hook = vi.fn();
    setReadyToPushAutomationHook(hook);
    const { deps } = makeDeps();

    const result = await runFinalize(deps, baseOpts({ mode: 'full' }));
    expect(result.kind).toBe('ready_to_push');
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('suppresses the "ready to push" timeline for a checks-only run with no review sibling', async () => {
    const { deps, stmts } = makeDeps();

    const result = await runFinalize(deps, baseOpts({ mode: 'checks' }));
    expect(result.kind).toBe('ready_to_push');
    // The row still parks at ready_to_push internally...
    expect(stmts.stmts.markFinalizeRunReadyToPush.run).toHaveBeenCalledTimes(1);
    // ...but it must NOT announce "Ready to push to GitHub" — the reviewer
    // phase has not passed yet.
    const timelineKinds = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => JSON.parse(call[7] as string).kind,
    );
    expect(timelineKinds).not.toContain('finalize_ready_to_push');
  });

  it('announces ready-to-push once a review sibling passed the same head', async () => {
    const hook = vi.fn();
    setReadyToPushAutomationHook(hook);
    const { deps, stmts } = makeDeps();
    // Seed a passing review-only run validated against the same head the
    // checks run will validate (resolveHead → 'deadbeefcafebabe').
    stmts.rows.set('review-sibling', {
      id: 'review-sibling',
      idempotency_key: 'idem-review',
      session_id: 'sess-1',
      mode: 'review',
      status: 'ready_to_push',
      validated_head_sha: 'deadbeefcafebabe',
      started_at: 1,
    });

    const result = await runFinalize(deps, baseOpts({ mode: 'checks' }));
    expect(result.kind).toBe('ready_to_push');
    const timelineKinds = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => JSON.parse(call[7] as string).kind,
    );
    expect(timelineKinds).toContain('finalize_ready_to_push');
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('does NOT promote when the review sibling validated a different head', async () => {
    const { deps, stmts } = makeDeps();
    // Sibling review passed, but against an older commit — the branch moved
    // since, so checks-now + review-then is not a coherent full validation.
    stmts.rows.set('stale-review', {
      id: 'stale-review',
      idempotency_key: 'idem-stale',
      session_id: 'sess-1',
      mode: 'review',
      status: 'ready_to_push',
      validated_head_sha: 'an-older-commit-sha',
      started_at: 1,
    });

    const result = await runFinalize(deps, baseOpts({ mode: 'checks' }));
    expect(result.kind).toBe('ready_to_push');
    const timelineKinds = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => JSON.parse(call[7] as string).kind,
    );
    expect(timelineKinds).not.toContain('finalize_ready_to_push');
  });

  it('emits the end-of-run summary when a run parks fully validated', async () => {
    const { deps, emitRunSummary } = makeDeps({
      config: { personalOAuth: null, openaiApiKey: 'sk-test' },
    });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('ready_to_push');
    expect(emitRunSummary).toHaveBeenCalledTimes(1);
    const args = emitRunSummary.mock.calls[0]?.[1];
    expect(args).toMatchObject({
      sessionId: 'sess-1',
      worktreePath: '/tmp/wt',
      baseBranch: 'main',
      headSha: 'deadbeefcafebabe',
      config: { openaiApiKey: 'sk-test' },
    });
    expect(args.card).toBe(fakeCard);
  });

  it.each([
    ['files late findings', vi.fn().mockResolvedValue([{ id: 'c9' }]), [{ id: 'c9' }]],
    ['survives a filing failure', vi.fn().mockRejectedValue(new Error('board gone')), []],
  ])('%s before the summary', async (_name, fileLateFindingFollowUps, followUpCards) => {
    const { deps, emitRunSummary } = makeDeps({ fileLateFindingFollowUps });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('ready_to_push');
    expect(fileLateFindingFollowUps).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewRunId: result.runId,
        sessionId: 'sess-1',
        cardId: fakeCard.id,
        worktreePath: '/tmp/wt',
        headSha: 'deadbeefcafebabe',
      }),
    );
    expect(emitRunSummary.mock.calls[0]?.[1].followUpCards).toEqual(followUpCards);
  });

  it('does not emit a summary for a single-phase run awaiting its sibling', async () => {
    const { deps, emitRunSummary } = makeDeps();

    const result = await runFinalize(deps, baseOpts({ mode: 'checks' }));

    expect(result.kind).toBe('ready_to_push');
    expect(emitRunSummary).not.toHaveBeenCalled();
  });

  it('parks ready_to_push even when the summary writer throws', async () => {
    const { deps } = makeDeps({
      emitRunSummary: vi.fn().mockRejectedValue(new Error('summary blew up')) as never,
    });

    // The summary is a convenience; it must never take the run down with it.
    await expect(runFinalize(deps, baseOpts())).resolves.toMatchObject({
      kind: 'ready_to_push',
    });
  });

  it('cancels instead of parking ready_to_push when Stop is pressed during CI', async () => {
    // Regression: a Stop pressed while the CI/runner phase is in flight must
    // end the run `cancelled`, never `ready_to_push`, and must not fire the
    // auto-push hook. Previously the runner ran to completion and the
    // orchestrator clobbered the cancelled row back to ready_to_push, so
    // auto-push shipped a run the user had explicitly stopped.
    const hook = vi.fn();
    setReadyToPushAutomationHook(hook);
    const { signal, abort } = createFinalizeRunSignal();
    // The runner does not yet honor the signal, so it completes normally — but
    // by the time it returns the user has pressed Stop (the cancel endpoint
    // tripped the in-process signal).
    const steps = vi.fn().mockImplementation(async () => {
      abort();
      return STEPS_OK;
    }) as unknown as NonNullable<OrchestratorDeps['runJobPhase']>;
    const { deps, stmts } = makeDeps({ runJobPhase: steps });

    const result = await runFinalize(deps, baseOpts({ mode: 'full', signal }));

    expect(steps).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('cancelled');
    expect(stmts.stmts.markFinalizeRunReadyToPush.run).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
  });

  it('passes the run cancel signal through to runJobPhase options', async () => {
    // Regression for the ticket's "signal plumbed to runJobPhase" criterion:
    // the job runner can only kill an in-flight step if runFinalize forwards its
    // CancelSignal into the checks phase. Inspect the options runFinalize hands
    // to runJobPhase directly — removing `signal` from the production call at
    // orchestrator.ts (`runJobs({ ..., signal })`) must fail this test.
    const { signal } = createFinalizeRunSignal();
    const steps = vi.fn().mockResolvedValue(STEPS_OK) as unknown as NonNullable<
      OrchestratorDeps['runJobPhase']
    >;
    const { deps } = makeDeps({ runJobPhase: steps });

    await runFinalize(deps, baseOpts({ mode: 'full', signal }));

    expect(steps).toHaveBeenCalledTimes(1);
    const passedOpts = (steps as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as {
      signal?: unknown;
    };
    expect(passedOpts.signal).toBe(signal);
  });

  it('ends cancelled even when the killed CI phase returns timeout/infra after Stop', async () => {
    // Regression: the job runner now kills the in-flight step on Stop, so the
    // checks phase can return a non-success outcome (a killed step's fast
    // non-zero exit may surface as `timeout` or `infra_error`). Those statuses
    // have their OWN early returns in the orchestrator; the post-CI abort check
    // must run FIRST so an aborted run terminates `cancelled` and never a
    // timeout/infra terminal that could be retried or misreported.
    for (const killed of ['timeout', 'infra_error'] as const) {
      const { signal, abort } = createFinalizeRunSignal();
      const steps = vi.fn().mockImplementation(async () => {
        abort(); // Stop landed while the phase was in flight
        return {
          status: killed,
          stepResults: [],
          activeSecondsBilled: 1,
          ...(killed === 'infra_error' ? { infraErrorDetail: 'killed on cancel' } : {}),
        };
      }) as unknown as NonNullable<OrchestratorDeps['runJobPhase']>;
      const { deps } = makeDeps({ runJobPhase: steps });

      const result = await runFinalize(deps, baseOpts({ mode: 'full', signal }));

      expect(result.kind).toBe('cancelled');
    }
  });

  it('refuses to resurrect a row cancelled in the mark window (guarded UPDATE)', async () => {
    // Defense in depth: even if Stop lands in the race window AFTER the
    // post-CI abort check but BEFORE markFinalizeRunReadyToPush, the guarded
    // UPDATE (`status != 'cancelled'`) reports changes === 0 and the
    // orchestrator bails to the cancelled terminal instead of pushing.
    const hook = vi.fn();
    setReadyToPushAutomationHook(hook);
    const { deps, stmts } = makeDeps();
    // No signal is tripped here, so only the guarded write can catch it: the
    // mock flips the run's own row to `cancelled` as the CI phase returns,
    // standing in for a concurrent cancel-endpoint write.
    (deps as { runJobPhase?: unknown }).runJobPhase = vi
      .fn()
      .mockImplementation(async (_deps: unknown, o: { runId: string }) => {
        const row = stmts.rows.get(o.runId);
        if (row) row.status = 'cancelled';
        return STEPS_OK;
      });

    const result = await runFinalize(deps, baseOpts({ mode: 'full' }));

    expect(result.kind).toBe('cancelled');
    expect(stmts.stmts.markFinalizeRunReadyToPush.run).toHaveBeenCalledTimes(1);
    expect(hook).not.toHaveBeenCalled();
  });
});

describe('runFinalize — happy path', () => {
  it('reports the run id via onRunCreated before the first phase runs', async () => {
    const { deps, stmts } = makeDeps();
    const seenAtRebase: string[] = [];
    const onRunCreated = vi.fn();
    deps.runRebasePhase = (async () => {
      seenAtRebase.push(...onRunCreated.mock.calls.map((c) => c[0] as string));
      return REBASE_OK;
    }) as NonNullable<OrchestratorDeps['runRebasePhase']>;

    const result = await runFinalize(deps, { ...baseOpts(), onRunCreated });

    expect(onRunCreated).toHaveBeenCalledOnce();
    expect(onRunCreated).toHaveBeenCalledWith(result.runId);
    expect(stmts.rows.has(result.runId)).toBe(true);
    expect(seenAtRebase).toEqual([result.runId]);
  });

  it('runs rebase → parse → review → tasks and parks at ready_to_push', async () => {
    const { deps, broadcast, stmts, pushed } = makeDeps();

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('ready_to_push');
    if (result.kind === 'ready_to_push') {
      expect(result.runId).toBeTruthy();
    }

    // Insert happened exactly once.
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(1);

    // Push step is deferred — operator confirms via POST .../push.
    expect(pushed).not.toHaveBeenCalled();
    expect(stmts.stmts.markFinalizeRunReadyToPush.run).toHaveBeenCalledTimes(1);
    expect(stmts.stmts.markFinalizeRunPushed.run).not.toHaveBeenCalled();

    // Terminal ready_to_push events broadcast.
    const types = broadcast.mock.calls.map((c) => (c[0] as { type: string }).type);
    expect(types).toContain('finalize_run_created');
    expect(types).toContain('finalize_run_phase_changed');
    expect(types).toContain('finalize_run_completed');

    const timelineMetaKinds = (
      stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>
    ).mock.calls.map((call) => JSON.parse(call[7] as string).kind);
    expect(timelineMetaKinds).toContain('finalize_run_started');
    expect(timelineMetaKinds).toContain('finalize_rebase_result');
    expect(timelineMetaKinds).toContain('finalize_ready_to_push');
  });

  it('waits for background shells before rebase so leftover pytest cannot race CI', async () => {
    const waitForBackgroundShells = vi.fn(async () => 'ready' as const);
    const { deps } = makeDeps({ waitForBackgroundShells });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    expect(waitForBackgroundShells).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      signal: undefined,
    });
    const waitOrder = waitForBackgroundShells.mock.invocationCallOrder[0];
    const rebaseOrder = (deps.runRebasePhase as ReturnType<typeof vi.fn>).mock
      .invocationCallOrder[0];
    expect(waitOrder).toBeLessThan(rebaseOrder);
  });
});

describe('runFinalize — rebase failure', () => {
  it('terminates with rebase_aborted when the rebase phase fails', async () => {
    const { deps } = makeDeps({
      runRebasePhase: fakeRunRebase({
        kind: 'failed',
        failureReason: 'rebase_aborted',
        detail: 'session never resolved the conflict',
        activeSecondsBilled: 30,
      }),
    });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('rebase_aborted');
      expect(result.status).toBe('failed');
    }
  });

  it('terminates with failed/rebase_aborted when rebase reports skipped', async () => {
    const { deps } = makeDeps({
      runRebasePhase: fakeRunRebase({
        kind: 'success',
        rebaseKind: 'skipped',
        requiredFix: false,
        conflictsDispatchedCount: 0,
        activeSecondsBilled: 5,
      }),
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('rebase_aborted');
    }
  });
});

describe('runFinalize — ci.yaml invalid', () => {
  it('terminates with ci_config_invalid when the parser rejects the config', async () => {
    const { deps } = makeDeps({
      loadCiConfigFromFile: fakeRunCi({
        ok: false,
        error: { code: 'yaml_parse_error', message: 'broken YAML' },
      }),
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('ci_config_invalid');
      expect(result.detail).toContain('yaml_parse_error');
    }
  });

  it('hands a broken committed ci.yaml to the session, then fails if no commit lands', async () => {
    const steps = fakeRunSteps(STEPS_OK);
    const { deps } = makeDeps({
      loadCiConfigFromFile: fakeRunCi({
        ok: false,
        error: { code: 'unknown_job_key', message: 'unknown key "shard-by"', path: 'jobs.test' },
      }),
      runJobPhase: steps,
    });
    const result = await runFinalize(deps, baseOpts());

    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(1);
    const dispatchArgs = (deps.dispatchFixMessage as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0][1];
    expect(dispatchArgs.trigger.ciConfigInvalid).toEqual({
      file: '.agent-hub/ci.yaml',
      code: 'unknown_job_key',
      message: 'unknown key "shard-by"',
      path: 'jobs.test',
    });
    expect(steps).not.toHaveBeenCalled();
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('ci_config_invalid');
    }
  });

  it('re-runs the pipeline after the session commits a ci.yaml fix', async () => {
    const loadCi = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'yaml_parse_error', message: 'bad indent' },
      })
      .mockResolvedValue(CI_OK);
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('sha-broken')
      .mockResolvedValue('sha-fixed');
    const steps = fakeRunSteps(STEPS_OK);
    const { deps } = makeDeps({
      loadCiConfigFromFile: loadCi as never,
      resolveHeadSha: resolveHead,
      runJobPhase: steps,
    });
    const result = await runFinalize(deps, baseOpts());

    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(1);
    expect(deps.runRebasePhase).toHaveBeenCalledTimes(2);
    expect(steps).toHaveBeenCalledTimes(1);
    expect(result.kind).toBe('ready_to_push');
  });
});

describe('runFinalize — server-stored CI config fallback', () => {
  // A loader that reports the committed file is ABSENT (the fallback trigger).
  const fakeAbsentCommitted = () =>
    vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'ci_config_absent', message: 'file not found' },
    }) as never;

  it('runs checks-free and parks at ready_to_push when no config exists anywhere', async () => {
    const steps = fakeRunSteps(STEPS_OK);
    const review = fakeRunReview(REVIEW_OK);
    const { deps, stmts } = makeDeps({
      loadCiConfigFromFile: fakeAbsentCommitted(),
      runJobPhase: steps,
      runReviewerDispatch: review,
    });
    // Default getFinalizeServerCi mock returns undefined → nothing stored.
    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('ready_to_push');
    expect(deps.runRebasePhase).toHaveBeenCalledTimes(1);
    expect(deps.pushAndCreatePr).not.toHaveBeenCalled();
    expect(steps).not.toHaveBeenCalled();
    expect(review).toHaveBeenCalledTimes(1);
    expect(stmts.stmts.markFinalizeRunReadyToPush.run).toHaveBeenCalledTimes(1);
  });

  it('writes a finalize_ci_absent timeline message so the skip is not silent', async () => {
    const { deps, stmts } = makeDeps({ loadCiConfigFromFile: fakeAbsentCommitted() });

    await runFinalize(deps, baseOpts());

    const kinds = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => {
        try {
          return JSON.parse(String(call[7]))?.kind;
        } catch {
          return null;
        }
      },
    );
    expect(kinds).toContain('finalize_ci_absent');
  });

  // "Run Tests" has no reviewer phase to fall back on, so degrading would
  // leave a run that executed nothing at all and still reported green.
  it('still fails checks mode with ci_config_missing — there is no phase left to run', async () => {
    const { deps } = makeDeps({ loadCiConfigFromFile: fakeAbsentCommitted() });
    const result = await runFinalize(deps, baseOpts({ mode: 'checks' }));
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('ci_config_missing');
    }
  });

  // Only genuine ABSENCE degrades. A committed-but-broken config is an
  // explicit statement of intent and must keep failing the gate.
  it('still fails with ci_config_invalid when a committed config is present but broken', async () => {
    const brokenCommitted = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: 'yaml_parse_error', message: 'bad indent' },
    }) as never;
    const steps = fakeRunSteps(STEPS_OK);
    const { deps } = makeDeps({ loadCiConfigFromFile: brokenCommitted, runJobPhase: steps });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('ci_config_invalid');
    }
    expect(steps).not.toHaveBeenCalled();
  });

  it('falls back to a project-scoped server config when the committed file is absent', async () => {
    const { deps } = makeDeps({ loadCiConfigFromFile: fakeAbsentCommitted() });
    // Project-scoped row (owner_user_id === null); personal read returns nothing.
    (deps.stmts.getFinalizeServerCi.get as ReturnType<typeof vi.fn>).mockImplementation(
      (_projectId: string, ownerUserId: string | null) =>
        ownerUserId === null
          ? {
              id: 'srv-1',
              project_id: 'proj',
              owner_user_id: null,
              yaml_text:
                'version: 2\non: [finalize]\njobs:\n  build:\n    runs-on: host\n    steps:\n      - run: echo hi\n',
              updated_by: null,
              updated_at: 0,
            }
          : undefined,
    );
    const result = await runFinalize(deps, baseOpts());
    // The server config parsed and drove the run — the config-resolution stage
    // did NOT terminate the run. (Whatever happens downstream, it is not a
    // config-source failure.)
    if (result.kind === 'failed') {
      expect(result.failureReason).not.toBe('ci_config_missing');
      expect(result.failureReason).not.toBe('ci_config_invalid');
    }
  });
});

describe('runFinalize — failed step triggers fix dispatch', () => {
  it('dispatches fix message on step failure, then re-enters rebase on turn-end', async () => {
    const failedSteps: StepRunResult = {
      status: 'failure',
      stepResults: [],
      activeSecondsBilled: 5,
      failedStep: {
        index: 1,
        name: 'Test',
        run: 'npm test',
        exitCode: 1,
        outputTail: ['1 failing test'],
      },
    };
    // First call to runSteps fails, second succeeds.
    const runSteps = vi
      .fn<(...args: unknown[]) => Promise<StepRunResult>>()
      .mockResolvedValueOnce(failedSteps)
      .mockResolvedValueOnce(STEPS_OK);

    // The fix dispatch lands a real commit, so the post-rebase HEAD
    // advances on iteration 2 (otherwise the no-progress guard fires).
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('sha-pre-fix') // iter 1 baseline
      .mockResolvedValueOnce('sha-post-fix') // iter 2 baseline (fix landed)
      .mockResolvedValueOnce('sha-post-fix'); // iter 2 push gate (stable)

    const { deps } = makeDeps({
      runJobPhase: runSteps as never,
      resolveHeadSha: resolveHead,
    });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('ready_to_push');
    expect(runSteps).toHaveBeenCalledTimes(2);
    // The dispatch fn should have fired once with the failed step in the trigger.
    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(1);
    const dispatchArgs = (deps.dispatchFixMessage as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0][1];
    expect(dispatchArgs.trigger.failedStep).toBeDefined();
    expect(dispatchArgs.trigger.failedStep.name).toBe('Test');
    expect(dispatchArgs.trigger.failedStep.exitCode).toBe(1);
    // The rebase phase should have run twice (once per outer pass).
    expect(deps.runRebasePhase).toHaveBeenCalledTimes(2);
  });
});

describe('runFinalize — reviewer requests changes triggers fix dispatch', () => {
  it('loops the dispatch when reviewer verdict is changes_requested then approved', async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValueOnce({
        kind: 'success',
        verdict: 'changes_requested',
        threadCount: 1,
        activeSecondsBilled: 30,
      })
      .mockResolvedValueOnce(REVIEW_OK);

    const runSteps = vi
      .fn<(...args: unknown[]) => Promise<StepRunResult>>()
      .mockResolvedValue(STEPS_OK);

    // The fix dispatch for the changes_requested verdict lands a real
    // commit, advancing the post-rebase HEAD on iteration 2 (otherwise
    // the no-progress guard fires before the second review runs).
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('sha-pre-fix') // iter 1 baseline
      .mockResolvedValueOnce('sha-post-fix') // iter 2 baseline (fix landed)
      .mockResolvedValueOnce('sha-post-fix'); // iter 2 push gate (stable)

    const { deps } = makeDeps({
      runReviewerDispatch: runReview as never,
      runJobPhase: runSteps as never,
      resolveHeadSha: resolveHead,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    expect(runReview).toHaveBeenCalledTimes(2);
    expect(runSteps).toHaveBeenCalledTimes(1);
    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(1);
    const dispatchArgs = (deps.dispatchFixMessage as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0][1];
    expect(dispatchArgs.trigger.reviewerVerdict).toBe('changes_requested');
  });
});

describe('runFinalize — non-convergence escalation', () => {
  const CHANGES: ReviewerDispatchOutcome = {
    kind: 'success',
    verdict: 'changes_requested',
    threadCount: 1,
    activeSecondsBilled: 30,
  };

  it('does NOT early-halt by default: keeps dispatching root-cause-escalated fixes past round 3 until the reviewer approves', async () => {
    // Default: the review_not_converging early-halt is disabled. Four
    // consecutive changes_requested rounds each dispatch a fix (the old K=3
    // halt would have stopped after 2 dispatches); the fifth round approves
    // and the run converges to ready_to_push.
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(REVIEW_OK);
    // Unique HEAD per changes round (so the §6 no-progress guard never fires),
    // stable on the approved round's push-gate re-read.
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('sha-1') // r1 baseline
      .mockResolvedValueOnce('sha-2') // r2 baseline (fix1 landed)
      .mockResolvedValueOnce('sha-3') // r3 baseline (fix2 landed)
      .mockResolvedValueOnce('sha-4') // r4 baseline (fix3 landed)
      .mockResolvedValueOnce('sha-5') // r5 baseline (fix4 landed)
      .mockResolvedValue('sha-5'); // r5 push gate (stable)

    const { deps, stmts } = makeDeps({
      runReviewerDispatch: runReview as never,
      runJobPhase: fakeRunSteps(STEPS_OK),
      resolveHeadSha: resolveHead,
    });
    // Every review round flags the SAME file → a recurring cluster, so the
    // root-cause escalation keeps re-attaching each post-round-2 dispatch.
    (deps.stmts.listReviewerThreadsForRun as unknown as { all: ReturnType<typeof vi.fn> }).all =
      vi.fn(() => [
        {
          id: 't1',
          run_id: 'r1',
          file_path: 'client/src/App.tsx',
          line_start: 4120,
          line_end: 4147,
          body: 'in-flight GET can overwrite a newer hub session',
          author: 'reviewer-agent',
          created_at: 1,
        },
      ]);

    const result = await runFinalize(deps, baseOpts());

    // Converged instead of halting: 5 reviews, 4 fixes dispatched (rounds 1-4).
    expect(result.kind).toBe('ready_to_push');
    expect(runReview).toHaveBeenCalledTimes(5);
    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(4);
    // No non-convergence notice — the early-halt never fired.
    const timelineKinds = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => JSON.parse(call[7] as string).kind,
    );
    expect(timelineKinds).not.toContain('finalize_review_not_converging');
    // The 3rd and 4th dispatches (past the old K=3 halt) carried the
    // root-cause escalation directive, not just per-line notes.
    const calls = (deps.dispatchFixMessage as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[2][1].trigger.rootCauseEscalation).toBeTruthy();
    expect(calls[3][1].trigger.rootCauseEscalation?.clusters).toEqual(['client/src/App.tsx']);
  });

  /**
   * A run whose reviewer raises a new finding in `files[n]` on round n+1, with
   * the review history kept in the real tables. Past the list it approves.
   */
  async function simulateRun(files: string[]) {
    const real = getStmts();
    const historyRunId = `sim-${randomUUID()}`;
    const reviewArgs: Array<{ sweep?: ReviewSweepFile[]; sessionId?: string | null }> = [];
    let headN = 0;
    let round = 0;
    const runReview = vi.fn(async (_deps: unknown, opts: (typeof reviewArgs)[number]) => {
      reviewArgs.push(opts);
      const file = files[round];
      round += 1;
      recordReviewRound(real, {
        runId: historyRunId,
        projectId: 'p',
        cardId: null,
        sessionId: opts.sessionId ?? null,
        verdict: file ? 'changes_requested' : 'approved',
        loopRound: round,
        headSha: `sha-${round}`,
        sweepFiles: opts.sweep?.map((s) => s.file),
        findings: file
          ? [
              {
                file_path: file,
                line_start: round * 100,
                line_end: round * 100,
                body: `**[6/10]** Input form number ${round} is not handled.`,
              },
            ]
          : [],
      });
      return file ? CHANGES : REVIEW_OK;
    });
    const { deps, stmts, broadcast } = makeDeps({
      runReviewerDispatch: runReview as never,
      // Every fix lands a commit, and the last one stays put for the push gate.
      resolveHeadSha: vi.fn(async () => `sha-${Math.min((headN += 1), files.length + 1)}`),
    });
    const forRun = (all: (id: string) => unknown) => ({ all: () => all(historyRunId) }) as never;
    Object.assign(deps.stmts, {
      listFinalizeReviewRoundsForRun: forRun((id) => real.listFinalizeReviewRoundsForRun.all(id)),
      listFinalizeReviewFindingsForRun: forRun((id) =>
        real.listFinalizeReviewFindingsForRun.all(id),
      ),
      setFinalizeReviewRoundStuckFiles: real.setFinalizeReviewRoundStuckFiles,
    });
    const result = await runFinalize(deps, baseOpts());
    const notices = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => ({ content: call[3] as string, meta: JSON.parse(call[7] as string) }))
      .filter((m) => m.meta.kind === 'finalize_review_not_converging');
    const rounds = real.listFinalizeReviewRoundsForRun.all(
      historyRunId,
    ) as FinalizeReviewRoundRow[];
    return { result, reviewArgs, notices, rounds, deps, broadcast };
  }

  it('sweeps a file flagged 3 rounds in a row, then stops for a person when it is flagged again', async () => {
    const file = 'server/finalize/qa-setup-files.ts';
    const run = await simulateRun([file, file, file, file, file, file, file]);

    // Rounds 1-3 are ordinary, round 4 sweeps, round 5 still blocks and stops.
    expect(run.reviewArgs.map((a) => a.sweep?.map((s) => s.file) ?? null)).toEqual([
      null,
      null,
      null,
      [file],
      null,
    ]);
    expect(run.reviewArgs[3]!.sweep![0]).toMatchObject({ rounds: [1, 2, 3] });
    expect(run.reviewArgs[3]!.sweep![0]!.findings).toHaveLength(3);
    // What the sweep listed got its fix turn; the stopped round did not.
    expect(run.deps.dispatchFixMessage).toHaveBeenCalledTimes(4);
    expect(run.result).toMatchObject({
      kind: 'failed',
      status: 'failed',
      failureReason: 'review_not_converging',
    });

    expect(run.notices).toHaveLength(1);
    expect(run.notices[0]!.content).toContain('Input form number 5 is not handled.');
    expect(run.notices[0]!.content).toContain('Ship with follow-up cards');
    expect(run.notices[0]!.content).toContain('Keep fixing');
    expect(run.notices[0]!.meta.decision).toMatchObject({ files: [file], findingCount: 1 });
    expect(JSON.parse(run.rounds.at(-1)!.stuck_files!)).toEqual([file]);
    expect(run.rounds.map((r) => r.sweep_files ?? null)).toEqual([
      null,
      null,
      null,
      JSON.stringify([file]),
      null,
    ]);
  });

  it('neither sweeps nor stops when the flagged file changes between rounds', async () => {
    const run = await simulateRun(['a.ts', 'b.ts', 'a.ts', 'b.ts', 'a.ts', 'b.ts']);
    expect(run.reviewArgs).toHaveLength(7);
    expect(run.reviewArgs.every((a) => a.sweep === undefined)).toBe(true);
    expect(run.notices).toEqual([]);
    expect(run.result.kind).toBe('ready_to_push');
  });

  it('carries on when the round after the sweep approves', async () => {
    const run = await simulateRun(['a.ts', 'a.ts', 'a.ts', 'a.ts']);
    expect(run.reviewArgs[3]!.sweep?.[0]?.file).toBe('a.ts');
    expect(run.notices).toEqual([]);
    expect(run.result.kind).toBe('ready_to_push');
  });

  it('restores the early-halt when FINALIZE_MAX_NONCONVERGENCE_ROUNDS is set (escape hatch)', async () => {
    const prev = process.env.FINALIZE_MAX_NONCONVERGENCE_ROUNDS;
    process.env.FINALIZE_MAX_NONCONVERGENCE_ROUNDS = '3';
    try {
      const runReview = vi
        .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
        .mockResolvedValue(CHANGES);
      let headN = 0;
      const resolveHead = vi
        .fn<(...args: unknown[]) => Promise<string>>()
        .mockImplementation(async () => `sha-${headN++}`);

      const { deps, stmts } = makeDeps({
        runReviewerDispatch: runReview as never,
        resolveHeadSha: resolveHead,
      });

      const result = await runFinalize(deps, baseOpts());

      expect(result.kind).toBe('failed');
      if (result.kind !== 'failed') throw new Error('unreachable');
      expect(result.failureReason).toBe('review_not_converging');
      // Reviewer ran 3 rounds; only 2 fixes were dispatched (round 3 halted).
      expect(runReview).toHaveBeenCalledTimes(3);
      expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(2);
      const timelineKinds = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls.map(
        (call) => JSON.parse(call[7] as string).kind,
      );
      expect(timelineKinds).toContain('finalize_review_not_converging');
    } finally {
      if (prev === undefined) delete process.env.FINALIZE_MAX_NONCONVERGENCE_ROUNDS;
      else process.env.FINALIZE_MAX_NONCONVERGENCE_ROUNDS = prev;
    }
  });

  it('does NOT escalate when the loop converges (changes_requested rounds below K then approved)', async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(REVIEW_OK);
    // Each changes_requested iteration reads HEAD once (baseline); the approved
    // iteration reads it twice (baseline + a stable push-gate re-read). Fixes
    // land commits so the baseline advances each round (no-progress guard).
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('sha-1') // iter1 baseline
      .mockResolvedValueOnce('sha-2') // iter2 baseline (fix1 landed)
      .mockResolvedValueOnce('sha-3') // iter3 baseline (fix2 landed)
      .mockResolvedValue('sha-3'); // iter3 push gate (stable)

    const { deps } = makeDeps({
      runReviewerDispatch: runReview as never,
      runJobPhase: fakeRunSteps(STEPS_OK),
      resolveHeadSha: resolveHead,
    });

    const result = await runFinalize(deps, baseOpts());

    // 2 changes_requested (< K=3) then approved → converges, no escalation.
    expect(result.kind).toBe('ready_to_push');
    expect(runReview).toHaveBeenCalledTimes(3);
    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(2);
  });
});

describe('runFinalize — reviewer infra stall (review_stalled)', () => {
  it('maps a review_stalled reviewer outcome to infra_error and posts a finalize_review_stalled notice', async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValue({
        kind: 'failed',
        failureReason: 'review_stalled',
        detail: 'the reviewer engine (and every fallback) is out of usage/quota (usage-exhausted)',
        activeSecondsBilled: 0,
      });

    const { deps, stmts } = makeDeps({ runReviewerDispatch: runReview as never });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('failed');
    if (result.kind !== 'failed') throw new Error('unreachable');
    // Distinct terminal state: infra_error, NOT failed — it is not a code problem.
    expect(result.status).toBe('infra_error');
    expect(result.failureReason).toBe('review_stalled');
    // A review-stall notice was written to the session timeline.
    const timelineKinds = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => JSON.parse(call[7] as string).kind,
    );
    expect(timelineKinds).toContain('finalize_review_stalled');
  });
});

describe('runFinalize: reviewer model unavailable', () => {
  it('is infrastructure: opens a retry run, then posts the infra notice with the reason', async () => {
    const detail =
      "the reviewer's model was unavailable: gpt-6-astra on codex-cli was at capacity after 4 attempts";
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValue({
        kind: 'failed',
        failureReason: 'reviewer_model_unavailable',
        detail,
        activeSecondsBilled: 0,
      });
    const { deps, stmts } = makeDeps({ runReviewerDispatch: runReview as never });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('failed');
    if (result.kind !== 'failed') throw new Error('unreachable');
    expect(result.status).toBe('infra_error');
    expect(result.failureReason).toBe('reviewer_model_unavailable');
    // Automation retried the run as a new generation.
    expect(runReview.mock.calls.length).toBeGreaterThanOrEqual(2);
    const rows = Array.from(stmts.rows.values());
    expect(rows.some((r) => r.retry_of_run_id)).toBe(true);
    // Not reported as the change failing review.
    const inserts = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls;
    const kinds = inserts.map((c) => {
      try {
        return (JSON.parse(c[7] as string) as { kind?: string }).kind;
      } catch {
        return undefined;
      }
    });
    expect(kinds).toContain('finalize_infra_terminal');
    expect(kinds).not.toContain('finalize_review_stalled');
    const terminal = inserts.find(
      (c) =>
        (JSON.parse((c[7] as string) || '{}') as { kind?: string }).kind ===
        'finalize_infra_terminal',
    )!;
    expect(terminal[3] as string).toContain('gpt-6-astra on codex-cli');
  });
});

describe('runFinalize — root-cause escalation in fix dispatch', () => {
  const CHANGES: ReviewerDispatchOutcome = {
    kind: 'success',
    verdict: 'changes_requested',
    threadCount: 1,
    activeSecondsBilled: 30,
  };

  it('attaches rootCauseEscalation once the same cluster recurs (round 2 dispatch), not on round 1', async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(REVIEW_OK);
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('sha-1')
      .mockResolvedValueOnce('sha-2')
      .mockResolvedValueOnce('sha-3')
      .mockResolvedValue('sha-3');

    const { deps } = makeDeps({
      runReviewerDispatch: runReview as never,
      runJobPhase: fakeRunSteps(STEPS_OK),
      resolveHeadSha: resolveHead,
    });
    // Every review round flags the SAME file → a recurring cluster.
    (deps.stmts.listReviewerThreadsForRun as unknown as { all: ReturnType<typeof vi.fn> }).all =
      vi.fn(() => [
        {
          id: 't1',
          run_id: 'r1',
          file_path: 'server/dxf.ts',
          line_start: 100,
          line_end: 100,
          body: 'persist-generation race',
          author: 'reviewer-agent',
          created_at: 1,
        },
      ]);

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(2);

    const calls = (deps.dispatchFixMessage as unknown as ReturnType<typeof vi.fn>).mock.calls;
    // Round 1: only one round of history → no escalation yet.
    expect(calls[0][1].trigger.rootCauseEscalation).toBeFalsy();
    // Round 2: cluster recurred across 2 rounds → escalation attached with
    // the prior round's findings.
    const esc = calls[1][1].trigger.rootCauseEscalation;
    expect(esc).toBeTruthy();
    expect(esc.clusters).toEqual(['server/dxf.ts']);
    expect(esc.rounds).toBe(2);
    expect(esc.priorFindings.join('\n')).toContain('round 1');
  });
});

describe('runFinalize — step phase status mapping', () => {
  it('maps timeout to timed_out outcome', async () => {
    const { deps } = makeDeps({
      runJobPhase: fakeRunSteps({
        status: 'timeout',
        stepResults: [],
        activeSecondsBilled: 5,
        failedStep: {
          index: 1,
          name: 'Long',
          run: 'sleep 999',
          exitCode: -1,
          outputTail: [],
        },
      }),
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('timed_out');
      expect(result.failureReason).toBe('timeout');
    }
  });

  // Regression (card 3214afda, observed on run 0e803638 2026-07-08): the v2
  // job path defers the run-level terminal write to the orchestrator
  // (job-runner passes `deferRunTerminal: true` so a failing shard never
  // stamps the row while sibling shards run). A v2 `timeout` outcome must
  // therefore cause the ORCHESTRATOR itself to stamp the finalize_runs row
  // terminal. Before the fix, `outcomeFromFailed` assumed the sub-phase had
  // already written it (true only for v1), so nobody wrote it: broadcasts
  // fired once but the durable row stayed status='running' forever and the
  // run sat parked with a failed step and nothing in flight.
  it('writes the run-terminal row itself when a v2 job phase times out (deferred terminal write)', async () => {
    const ciV2 = {
      ok: true as const,
      config: {
        version: 2 as const,
        on: ['finalize'] as ['finalize'],
        timeoutMinutes: 45,
        jobs: {},
      },
    };
    const { deps, stmts } = makeDeps({
      loadCiConfigFromFile: vi.fn().mockResolvedValue(ciV2) as never,
      runJobPhase: vi.fn().mockResolvedValue({
        status: 'timeout',
        stepResults: [],
        activeSecondsBilled: 5,
        failedStep: {
          index: 17,
          name: 'test / suite=electron / Tests (electron)',
          run: 'npm run test:electron',
          exitCode: -1,
          outputTail: [],
        },
      }) as never,
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('timed_out');
      expect(result.failureReason).toBe('timeout');
    }
    // The orchestrator (not the sub-phase) owns the terminal write on the
    // deferred v2 path — the durable row must not be left 'running'.
    expect(stmts.failCalls).toContainEqual(
      expect.objectContaining({ status: 'timed_out', reason: 'timeout' }),
    );
    const row = [...stmts.rows.values()][0];
    expect(row.status).toBe('timed_out');
    expect(row.failure_reason).toBe('timeout');
    expect(row.ended_at).not.toBeNull();
  });

  // Companion invariant: when the sub-phase DID write the terminal row (the
  // v1 step-runner's own `terminate()` path), `outcomeFromFailed` must skip
  // its defensive write — no double `failFinalizeRun` / `ended_at` update.
  it('does not double-write the terminal row when the v1 step phase already wrote it', async () => {
    const { deps, stmts } = makeDeps();
    deps.runJobPhase = vi.fn().mockImplementation(async () => {
      // Simulate the real v1 step-runner: it stamps the run row terminal
      // itself before returning the timeout-shaped outcome.
      const row = [...stmts.rows.values()][0];
      row.status = 'timed_out';
      row.failure_reason = 'timeout';
      row.ended_at = 1_700_000_000_123;
      return {
        status: 'timeout',
        stepResults: [],
        activeSecondsBilled: 5,
      };
    }) as never;
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('timed_out');
    }
    // The sub-phase owned the write; the orchestrator must not re-write.
    expect(stmts.failCalls).toHaveLength(0);
    expect([...stmts.rows.values()][0].ended_at).toBe(1_700_000_000_123);
  });

  // Regression: a CI step that ran past the per-run `timeout_minutes`
  // wall-clock cap (step execution bills only a flat tick to active time, so
  // the §13 active-time budget is nowhere near exhausted) was surfaced to the
  // session with the active-time-budget header — "active-time budget
  // exhausted. Budget: 3600s. Consumed: 96s." — which made a hung-step
  // timeout look like the run had used up its 60-min budget. The step-phase
  // timeout must post the pipeline-step header instead, carrying the CI
  // timeout_minutes, NOT the active-budget framing.
  it.each([0, 1])('posts timeout diagnostics when a timed-out child exits %i', async (exitCode) => {
    const { deps, stmts } = makeDeps({
      runJobPhase: fakeRunSteps({
        status: 'timeout',
        stepResults: [],
        activeSecondsBilled: 5,
        failedStep: {
          index: 1,
          name: 'backend / Backend tests',
          run: 'npm run test:backend',
          exitCode,
          timeout: { limitMs: 120000, elapsedMs: 120500 },
          outputTail: ['FAIL backend', 'timed out'],
        },
      }),
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') expect(result.status).toBe('timed_out');

    const inserts = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls;
    const timeoutInsert = inserts.find((c) => {
      const metadataRaw = c[7] as string | null;
      let metadata: Record<string, unknown> | null = null;
      try {
        metadata = metadataRaw ? (JSON.parse(metadataRaw) as Record<string, unknown>) : null;
      } catch {
        metadata = null;
      }
      return metadata?.kind === 'finalize_timeout_dispatch';
    });
    expect(timeoutInsert).toBeDefined();
    const body = timeoutInsert![3] as string;
    expect(body).toContain('CI execution reached a time limit');
    // CI_OK pins timeout_minutes: 60 — the message must cite the pipeline cap.
    expect(body).toContain('Configured pipeline budget: 60min.');
    expect(body).toContain(`Last attempted step: "backend / Backend tests" (exit ${exitCode}).`);
    expect(body).toContain('Step time limit: 120s. Elapsed step time: 120.5s.');
    expect(body.includes('Exit code 0 does not mark this step as passed')).toBe(exitCode === 0);
    // The misleading active-time-budget framing must NOT appear.
    expect(body).not.toContain('active-time budget exhausted');
    expect(body).not.toContain('(active time). Consumed:');
    const metadata = JSON.parse(timeoutInsert![7] as string) as Record<string, unknown>;
    expect(metadata.timeoutClass).toBe('pipeline_step');
    expect(metadata.timeoutMinutes).toBe(60);
    expect(metadata.lastStepTimeout).toEqual({ limitMs: 120000, elapsedMs: 120500 });
  });

  describe('when the disk of the Hub is full', () => {
    it('waits before QA and the checks, then runs them', async () => {
      const order: string[] = [];
      const { deps } = makeDeps({
        waitForDiskSpace: async ({ worktreePath }) => {
          order.push(`wait ${worktreePath}`);
          return { outcome: 'ready' };
        },
        runJobPhase: vi.fn(async () => {
          order.push('checks');
          return STEPS_OK;
        }) as never,
      });
      const result = await runFinalize(deps, baseOpts({ worktreePath: '/wt' }));
      expect(result.kind).toBe('ready_to_push');
      expect(order).toEqual(['wait /wt', 'checks']);
    });

    it('does not wait for a review alone, which bundles nothing', async () => {
      const waitForDiskSpace = vi.fn();
      const { deps } = makeDeps({ waitForDiskSpace });
      await runFinalize(deps, baseOpts({ mode: 'review' }));
      expect(waitForDiskSpace).not.toHaveBeenCalled();
    });

    it('ends the run for good when the wait runs out', async () => {
      const { deps, stmts } = makeDeps({
        waitForDiskSpace: async () => ({ outcome: 'timed_out', detail: 'disk is full' }),
      });
      const result = await runFinalize(deps, baseOpts());
      expect(result).toMatchObject({
        kind: 'failed',
        status: 'infra_error',
        failureReason: 'disk_full_timeout',
        detail: 'disk is full',
      });
      expect(deps.runJobPhase).not.toHaveBeenCalled();
      expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(1);
      const said = vi.mocked(stmts.stmts.addMessage.run).mock.calls.map((c) => String(c[3]));
      expect(said.some((text) => text.includes("The Hub's disk stayed full"))).toBe(true);
    });

    it('cancels when the run is stopped during the wait', async () => {
      const { deps } = makeDeps({ waitForDiskSpace: async () => ({ outcome: 'aborted' }) });
      expect((await runFinalize(deps, baseOpts())).kind).toBe('cancelled');
    });

    it('retries through the wait when a write failed for it', async () => {
      const waitForDiskSpace = vi.fn(async () => ({ outcome: 'ready' as const }));
      const { deps, stmts } = makeDeps({
        waitForDiskSpace,
        runJobPhase: vi
          .fn()
          .mockResolvedValueOnce({
            status: 'infra_error',
            stepResults: [],
            activeSecondsBilled: 0,
            failureReason: 'disk_full',
            infraErrorDetail: 'no space left on device',
          })
          .mockResolvedValue(STEPS_OK) as never,
      });
      const result = await runFinalize(deps, baseOpts());
      expect(result.kind).toBe('ready_to_push');
      expect(waitForDiskSpace).toHaveBeenCalledTimes(2);
      expect(stmts.failCalls.map((c) => c.reason)).toEqual(['disk_full']);
    });
  });

  it('maps infra_error to infra_error outcome', async () => {
    const { deps, stmts } = makeDeps({
      runJobPhase: fakeRunSteps({
        status: 'infra_error',
        stepResults: [],
        activeSecondsBilled: 5,
        infraErrorDetail: 'docker daemon down',
      }),
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('infra_error');
    }
    expect(stmts.failCalls.some((c) => c.status === 'infra_error')).toBe(true);
  });

  // Regression for the recurring "appears to be running but has failed" report:
  // when a run reaches a terminal failure, the orchestrator must reconcile the
  // step rows — backfill which step failed AND sweep any sibling shard left
  // non-terminal — so the checks/Runners panel doesn't show steps running forever.
  it('reconciles step rows on terminal failure: backfills failed-step summary and sweeps stranded shards', async () => {
    const { deps, stmts, broadcast } = makeDeps({
      // A genuine step failure (exit 1) drives the run terminal via the step phase.
      runJobPhase: fakeRunSteps({
        status: 'failure',
        stepResults: [],
        activeSecondsBilled: 5,
        failedStep: {
          index: 8,
          name: 'server 1/3',
          run: 'npm test',
          exitCode: 1,
          outputTail: ['FAIL'],
        },
      }),
      // No fix progress, so the loop reaches a real terminal instead of retrying.
      dispatchFixMessage: fakeDispatchFix({
        outcome: 'spawn_failed',
        messageId: 'msg-fix',
        activeSecondsBilled: 1,
      }),
    });

    // Persisted step rows at terminal time: shard 1 failed, shard 2 passed, and
    // two siblings (shards 3 + client) were still in flight — the exact shape
    // that strands rows in `queued`/`running` forever.
    (stmts.stmts.listFinalizeRunStepsForRun.all as ReturnType<typeof vi.fn>).mockReturnValue([
      {
        run_id: 'run-1',
        step_index: 8,
        name: 'server 1/3',
        state: 'failed',
        exit_code: 1,
        job_id: 'test',
        matrix_key: 's1',
      },
      {
        run_id: 'run-1',
        step_index: 9,
        name: 'server 2/3',
        state: 'passed',
        exit_code: 0,
        job_id: 'test',
        matrix_key: 's2',
      },
      {
        run_id: 'run-1',
        step_index: 10,
        name: 'server 3/3',
        state: 'queued',
        exit_code: null,
        job_id: 'test',
        matrix_key: 's3',
      },
      {
        run_id: 'run-1',
        step_index: 11,
        name: 'client',
        state: 'running',
        exit_code: null,
        job_id: 'test',
        matrix_key: 'client',
      },
    ]);
    (
      stmts.stmts.markFinalizeRunStepSkippedIfPending.run as ReturnType<typeof vi.fn>
    ).mockReturnValue({
      changes: 1,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');

    // Failed-step summary backfilled from the FIRST failed step (idx 8).
    const backfill = stmts.stmts.backfillFinalizeRunFailedStep.run as ReturnType<typeof vi.fn>;
    expect(backfill).toHaveBeenCalledWith(8, 'server 1/3', 1, 'run-1');

    // Both stranded siblings swept; passed/failed rows never touched.
    const skip = stmts.stmts.markFinalizeRunStepSkippedIfPending.run as ReturnType<typeof vi.fn>;
    const sweptIndexes = skip.mock.calls.map((c) => c[1]);
    expect(sweptIndexes).toEqual([10, 11]);

    // A terminal `skipped` step event is broadcast for each swept row.
    const skipEvents = broadcast.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.type === 'finalize_run_step_state' && e.state === 'skipped');
    expect(skipEvents.map((e) => e.step_index)).toEqual([10, 11]);
    expect(skipEvents[0]).toMatchObject({ run_id: 'run-1', state: 'skipped' });
  });
});

describe('runFinalize — push gate refuses on new HEAD', () => {
  it('re-enters rebase when HEAD moved between post-rebase snapshot and push', async () => {
    // Each loop iteration calls resolveHead TWICE:
    //   1. Post-rebase snapshot (`headValidatedAgainst`).
    //   2. Push-gate read (`currentHead`).
    // The gate refuses when the two differ within a single iteration —
    // someone landed a commit during review/steps.
    //
    // Iteration 1: snapshot=A, push-gate=B → refuse, re-enter.
    // Iteration 2: snapshot=B, push-gate=B → push.
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('iter1-snapshot') // iter 1 baseline
      .mockResolvedValueOnce('iter1-drifted') // iter 1 gate (drifted)
      .mockResolvedValueOnce('iter2-snapshot') // iter 2 baseline
      .mockResolvedValueOnce('iter2-snapshot'); // iter 2 gate (stable)

    const { deps, stmts } = makeDeps({
      resolveHeadSha: resolveHead,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    // Rebase ran twice — once for the initial pass, once after gate refusal.
    expect(deps.runRebasePhase).toHaveBeenCalledTimes(2);
    expect(deps.pushAndCreatePr).not.toHaveBeenCalled();
    expect(resolveHead).toHaveBeenCalledTimes(4);

    // Regression: the push-gate re-loop must tell the user WHY a fresh round
    // appeared. Round 1's rebase carries no reason; round 2's rebase (the one
    // triggered by the silent gate refusal) is annotated `head_sha_moved` in
    // both the rendered content and the metadata payload.
    const rebaseMsgs = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => ({
        content: call[3] as string,
        meta: JSON.parse(call[7] as string) as Record<string, unknown>,
      }))
      .filter((m) => m.meta.kind === 'finalize_rebase_result');
    expect(rebaseMsgs).toHaveLength(2);
    expect(rebaseMsgs[0].meta.reloopReason).toBeNull();
    expect(rebaseMsgs[1].meta.reloopReason).toBe('head_sha_moved');
    expect(rebaseMsgs[1].content).toContain('re-validating after a new commit landed');
  });

  it('does NOT refuse when HEAD is the post-rebase sha (even if ≠ trigger sha)', async () => {
    // The previous-implementation bug: comparing against `opts.headSha`
    // (the trigger-time sha) refuses forever after any rebase that
    // rewrites commit shas — including the very first pass when the
    // upstream actually moved. This test pins the fix: the gate
    // compares against the per-iteration baseline, so a single-iteration
    // run with shifted-from-trigger sha pushes cleanly.
    const postRebaseSha = 'totally-different-from-trigger-sha';
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValue(postRebaseSha);

    const { deps } = makeDeps({
      resolveHeadSha: resolveHead,
    });

    const result = await runFinalize(
      deps,
      baseOpts({ headSha: 'original-trigger-sha-that-no-longer-exists' }),
    );
    expect(result.kind).toBe('ready_to_push');
    expect(deps.runRebasePhase).toHaveBeenCalledTimes(1);
    expect(deps.pushAndCreatePr).not.toHaveBeenCalled();
  });

  it('pushes after fix dispatch produces new commits', async () => {
    // Realistic scenario: step fails → fix dispatch → session commits
    // → iteration 2 snapshot reflects the new sha → push goes through
    // with the post-fix sha (not the trigger-time sha).
    //
    // iter 1: snapshot=A (post-rebase pre-fix), step fails → dispatch
    //         (no gate read — dispatch path skips the push gate).
    // iter 2: snapshot=B (post-rebase post-fix-commit, different sha),
    //         step succeeds, gate=B → push.
    const failedSteps: StepRunResult = {
      status: 'failure',
      stepResults: [],
      activeSecondsBilled: 5,
      failedStep: {
        index: 1,
        name: 'Test',
        run: 'npm test',
        exitCode: 1,
        outputTail: ['1 failing test'],
      },
    };
    const runSteps = vi
      .fn<(...args: unknown[]) => Promise<StepRunResult>>()
      .mockResolvedValueOnce(failedSteps)
      .mockResolvedValueOnce(STEPS_OK);
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('sha-pre-fix') // iter 1 baseline (after rebase, before fix)
      .mockResolvedValueOnce('sha-post-fix') // iter 2 baseline (after fix landed)
      .mockResolvedValueOnce('sha-post-fix'); // iter 2 gate (stable through review+steps)

    const { deps } = makeDeps({
      runJobPhase: runSteps as never,
      resolveHeadSha: resolveHead,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    expect(deps.runRebasePhase).toHaveBeenCalledTimes(2);
    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(1);
    expect(deps.pushAndCreatePr).not.toHaveBeenCalled();
  });
});

describe('runFinalize — cancellation', () => {
  it('honors a pre-aborted signal before kicking off the loop', async () => {
    let aborted = true;
    const signal = {
      get aborted() {
        return aborted;
      },
      onAbort(_listener: () => void): () => void {
        return () => undefined;
      },
    };
    const { deps, stmts } = makeDeps();
    const result = await runFinalize(deps, baseOpts({ signal }));
    expect(result.kind).toBe('cancelled');
    // The orchestrator wrote `cancelled` to the row.
    expect(stmts.failCalls.some((c) => c.status === 'cancelled')).toBe(true);
    void aborted; // suppress unused-let warning
  });

  it('cancels when waitForBackgroundShells reports aborted', async () => {
    const waitForBackgroundShells = vi.fn(async () => 'aborted' as const);
    const { deps } = makeDeps({ waitForBackgroundShells });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('cancelled');
    expect(waitForBackgroundShells).toHaveBeenCalledTimes(1);
    expect(deps.runRebasePhase).not.toHaveBeenCalled();
  });

  it('propagates cancelled when fix-dispatch returns cancelled', async () => {
    const failedSteps: StepRunResult = {
      status: 'failure',
      stepResults: [],
      activeSecondsBilled: 5,
      failedStep: {
        index: 1,
        name: 'Test',
        run: 'npm test',
        exitCode: 1,
        outputTail: ['failed'],
      },
    };
    const { deps } = makeDeps({
      runJobPhase: fakeRunSteps(failedSteps),
      dispatchFixMessage: fakeDispatchFix({
        outcome: 'cancelled',
        messageId: 'msg-x',
        activeSecondsBilled: 1,
      }),
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('cancelled');
  });
});

describe('runFinalize — stall watchdog', () => {
  it('propagates stalled outcome when the watchdog trips', async () => {
    const failedSteps: StepRunResult = {
      status: 'failure',
      stepResults: [],
      activeSecondsBilled: 5,
      failedStep: {
        index: 1,
        name: 'Test',
        run: 'npm test',
        exitCode: 1,
        outputTail: ['failed'],
      },
    };
    const { deps } = makeDeps({
      runJobPhase: fakeRunSteps(failedSteps),
      dispatchFixMessage: fakeDispatchFix({
        outcome: 'stalled_no_response',
        messageId: 'msg-y',
        activeSecondsBilled: 1,
      }),
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('stalled');
  });
});

describe('runFinalize — idempotency', () => {
  it('returns reused when a row for the same (project, branch, head_sha) already exists', async () => {
    const { deps, stmts } = makeDeps();
    const first = await runFinalize(deps, baseOpts());
    expect(first.kind).toBe('ready_to_push');

    // Second invocation with the same triple — the orchestrator should
    // find the existing row by idempotency key and return `reused`.
    const second = await runFinalize(deps, baseOpts());
    expect(second.kind).toBe('reused');
    if (second.kind === 'reused') {
      expect(second.runId).toBe((first as { runId: string }).runId);
      expect(second.status).toBe('ready_to_push');
    }
    // Only one row inserted.
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(1);
  });

  it('opens a fresh row when head_sha differs', async () => {
    const { deps, stmts } = makeDeps();
    await runFinalize(deps, baseOpts({ headSha: 'sha-A' }));
    await runFinalize(deps, baseOpts({ headSha: 'sha-B' }));
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(2);
  });

  it('two simultaneous triggers with same head_sha yield exactly one row', async () => {
    const { deps, stmts } = makeDeps();
    // Drive both runs concurrently. The DB enforces UNIQUE on
    // idempotency_key; the orchestrator's pre-insert idempotency lookup
    // also short-circuits when a row already exists. Either path keeps
    // the row count at exactly one.
    const [a, b] = await Promise.all([
      runFinalize(deps, baseOpts()),
      runFinalize(deps, baseOpts()),
    ]);
    // Exactly one row in the registry — same idempotency key, one INSERT
    // attempt actually persists.
    expect(stmts.byKey.size).toBe(1);
    expect(stmts.rows.size).toBe(1);
    // One ran to terminal, one surfaced as reused.
    const kinds = [a.kind, b.kind].sort();
    expect(kinds).toContain('reused');
    expect(kinds).toContain('ready_to_push');
  });

  it('a UNIQUE collision races at insert time and is surfaced as reused', async () => {
    const { deps, stmts } = makeDeps();
    // Seed an existing row OUT-OF-BAND (simulating a competing process
    // that won the race between the lookup and the insert in the same
    // tick). We do this by patching the lookup to return undefined the
    // first time (so the orchestrator decides to insert) but seeding the
    // byKey map so the INSERT throws UNIQUE.
    const key = computeIdempotencyKey({
      projectId: fakeProject.id,
      branch: 'feature/x',
      headSha: 'racy',
    });
    stmts.byKey.set(key, {
      id: 'existing-run',
      idempotency_key: key,
      status: 'rebasing',
    } as never);
    // First call to getFinalizeRunByIdempotencyKey returns undefined
    // (race), second returns the seeded row (post-collision lookup).
    const get = stmts.stmts.getFinalizeRunByIdempotencyKey.get as unknown as ReturnType<
      typeof vi.fn
    >;
    get.mockImplementationOnce(() => undefined);
    get.mockImplementationOnce(() => stmts.byKey.get(key));

    const result = await runFinalize(deps, baseOpts({ headSha: 'racy' }));
    expect(result.kind).toBe('reused');
    if (result.kind === 'reused') {
      expect(result.runId).toBe('existing-run');
    }
  });
});

describe('runFinalize — budget enforcement', () => {
  it('terminates with timed_out when the active-time budget is exhausted', async () => {
    const { deps } = makeDeps({
      runRebasePhase: vi
        .fn()
        .mockImplementation(async (depArg: { stmts: OrchestratorDeps['stmts'] }) => {
          // Burn the budget on the first rebase pass via the stmts side-effect.
          depArg.stmts.updateFinalizeRunActiveSeconds.run(99999, 'run-1');
          return REBASE_OK;
        }) as never,
      // Force the loop to iterate at least once by failing a step.
      runJobPhase: fakeRunSteps({
        status: 'failure',
        stepResults: [],
        activeSecondsBilled: 5,
        failedStep: {
          index: 1,
          name: 'Test',
          run: 'npm test',
          exitCode: 1,
          outputTail: ['failed'],
        },
      }),
      // Fix dispatch resolves so the loop re-enters; the budget check at
      // the top will catch the overspend.
      dispatchFixMessage: fakeDispatchFix(FIX_TURN_ENDED),
      budgetSeconds: 60,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('timed_out');
      expect(result.failureReason).toBe('timeout');
    }
  });
});

describe('runFinalize — spawns session when card has none', () => {
  it('calls spawnSession and updates session_id + worktree_path on the row', async () => {
    const cardNoSession = { ...fakeCard, session_id: null } as KanbanCardRow;
    const { deps, stmts } = makeDeps();
    const result = await runFinalize(
      deps,
      baseOpts({ card: cardNoSession, sessionId: null, worktreePath: null }),
    );
    expect(result.kind).toBe('ready_to_push');
    expect(deps.spawnSession).toHaveBeenCalledTimes(1);
    expect(stmts.stmts.updateFinalizeRunSessionId.run).toHaveBeenCalled();
    expect(stmts.stmts.updateFinalizeRunWorktreePath.run).toHaveBeenCalled();
  });

  it('fails with worktree_create_failed when spawnSession returns null', async () => {
    const cardNoSession = { ...fakeCard, session_id: null } as KanbanCardRow;
    const { deps } = makeDeps({
      spawnSession: vi.fn().mockResolvedValue(null),
    });
    const result = await runFinalize(
      deps,
      baseOpts({ card: cardNoSession, sessionId: null, worktreePath: null }),
    );
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('worktree_create_failed');
    }
  });
});

describe('runFinalize — error containment', () => {
  it('surfaces a thrown rebase phase as infra_error', async () => {
    const { deps } = makeDeps({
      runRebasePhase: vi.fn().mockRejectedValue(new Error('boom')) as never,
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('infra_error');
    }
  });

  it('surfaces a thrown reviewer dispatch as review_failed', async () => {
    const { deps } = makeDeps({
      runReviewerDispatch: vi.fn().mockRejectedValue(new Error('llm timeout')) as never,
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('review_failed');
    }
  });

  it('does not invoke push during orchestrator — push is a separate human step', async () => {
    const { deps, pushed } = makeDeps({
      pushAndCreatePr: vi.fn().mockRejectedValue(new Error('502 from github')),
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    expect(pushed).not.toHaveBeenCalled();
  });
});

// Broadcast-contract tests for outcomeFromFailed paths
//
// The orchestrator promises every terminal path emits a
// `finalize_run_completed` event so subscribers can rely on one signal
// for "this run is over". `terminate()` always does this; this section
// proves `outcomeFromFailed()` (which sub-phase modules already wrote
// the row's status before returning) also does so.

describe('runFinalize — terminal broadcasts on outcomeFromFailed paths', () => {
  it('emits finalize_run_completed on rebase phase failure', async () => {
    const { deps, broadcast } = makeDeps({
      runRebasePhase: fakeRunRebase({
        kind: 'failed',
        failureReason: 'rebase_aborted',
        detail: 'unresolved conflict',
        activeSecondsBilled: 30,
      }),
    });
    await runFinalize(deps, baseOpts());
    const completedEvents = broadcast.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.type === 'finalize_run_completed');
    expect(completedEvents).toHaveLength(1);
    expect(completedEvents[0].status).toBe('failed');
    expect(completedEvents[0].failure_reason).toBe('rebase_aborted');
  });

  it('emits finalize_run_completed on reviewer dispatch failure', async () => {
    const { deps, broadcast } = makeDeps({
      runReviewerDispatch: fakeRunReview({
        kind: 'failed',
        failureReason: 'review_failed',
        detail: 'agent crashed',
        activeSecondsBilled: 0,
      }),
    });
    await runFinalize(deps, baseOpts());
    const completedEvents = broadcast.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.type === 'finalize_run_completed');
    expect(completedEvents).toHaveLength(1);
    expect(completedEvents[0].failure_reason).toBe('review_failed');
  });

  it('emits finalize_run_completed when step phase reports timeout', async () => {
    const { deps, broadcast } = makeDeps({
      runJobPhase: fakeRunSteps({
        status: 'timeout',
        stepResults: [],
        activeSecondsBilled: 5,
        failedStep: {
          index: 1,
          name: 'Long',
          run: 'sleep',
          exitCode: -1,
          outputTail: [],
        },
      }),
    });
    await runFinalize(deps, baseOpts());
    const completedEvents = broadcast.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.type === 'finalize_run_completed');
    expect(completedEvents).toHaveLength(1);
    expect(completedEvents[0].status).toBe('timed_out');
  });
});

// MAX_FIX_DISPATCH_LOOPS backstop

describe('runFinalize — MAX_FIX_DISPATCH_LOOPS', () => {
  // These tests isolate the same-SHA rerun / backstop mechanics. Disable the §6
  // no-progress nudge so a stuck HEAD reaches the rerun/terminate paths directly
  // (the nudge has its own dedicated suite below).
  beforeEach(() => {
    process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES = '0';
  });
  afterEach(() => {
    delete process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES;
  });

  it('terminates with distinct max_fix_iterations reason (not review_failed)', async () => {
    // A pathological session that never commits anything in response to
    // fix dispatches will spin the loop forever. The backstop catches
    // this BEFORE the active-time budget can; it must surface with a
    // dedicated code so dashboards can tell it apart from a reviewer
    // crash.
    const failedSteps: StepRunResult = {
      status: 'failure',
      stepResults: [],
      activeSecondsBilled: 1,
      failedStep: {
        index: 1,
        name: 'Test',
        run: 'npm test',
        exitCode: 1,
        outputTail: ['still failing'],
      },
    };
    // The fixer commits SOMETHING every round (HEAD advances) but never
    // actually goes green — this exercises the MAX_FIX_DISPATCH_LOOPS
    // backstop rather than the no-progress guard, which only fires when
    // HEAD does NOT advance between rounds.
    let headCounter = 0;
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockImplementation(() => Promise.resolve(`sha-round-${++headCounter}`));

    const { deps } = makeDeps({
      // Always fail steps so the loop dispatches a fix forever.
      runJobPhase: fakeRunSteps(failedSteps),
      resolveHeadSha: resolveHead,
      // Generous budget so the backstop fires before the budget guard.
      budgetSeconds: 999_999_999,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('max_fix_iterations');
      expect(result.failureReason).not.toBe('review_failed');
    }
  });

  it('asks the session to investigate every 10 rounds, then keeps running', async () => {
    let headCounter = 0;
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockImplementation(() => Promise.resolve(`sha-round-${++headCounter}`));
    const { deps } = makeDeps({
      runJobPhase: fakeRunSteps({
        status: 'failure',
        stepResults: [],
        activeSecondsBilled: 1,
        failedStep: { index: 1, name: 'Test', run: 'npm test', exitCode: 1, outputTail: ['x'] },
      }),
      resolveHeadSha: resolveHead,
      budgetSeconds: 999_999_999,
    });

    await runFinalize(deps, baseOpts());

    const calls = (deps.dispatchFixMessage as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const flagged = calls
      .map((c, i) => (c[1].trigger.longRunInvestigation ? i + 1 : null))
      .filter((r) => r !== null);
    expect(flagged).toEqual([10, 20, 30, 40, 50]);
    expect(calls[9][1].trigger.longRunInvestigation).toEqual({ rounds: 10 });
    // The run carried on past the checkpoint instead of stopping there.
    expect(calls.length).toBeGreaterThan(10);
  });

  it('FINALIZE_INVESTIGATE_EVERY_ROUNDS=0 disables the investigation checkpoint', async () => {
    process.env.FINALIZE_INVESTIGATE_EVERY_ROUNDS = '0';
    try {
      let headCounter = 0;
      const { deps } = makeDeps({
        runJobPhase: fakeRunSteps({
          status: 'failure',
          stepResults: [],
          activeSecondsBilled: 1,
          failedStep: { index: 1, name: 'Test', run: 'npm test', exitCode: 1, outputTail: ['x'] },
        }),
        resolveHeadSha: vi
          .fn<(...args: unknown[]) => Promise<string>>()
          .mockImplementation(() => Promise.resolve(`sha-round-${++headCounter}`)),
        budgetSeconds: 999_999_999,
      });
      await runFinalize(deps, baseOpts());
      const calls = (deps.dispatchFixMessage as unknown as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls.some((c) => c[1].trigger.longRunInvestigation)).toBe(false);
    } finally {
      delete process.env.FINALIZE_INVESTIGATE_EVERY_ROUNDS;
    }
  });

  const FROZEN_FAILED_STEPS: StepRunResult = {
    status: 'failure',
    stepResults: [],
    activeSecondsBilled: 1,
    failedStep: {
      index: 1,
      name: 'Test',
      run: 'npm test',
      exitCode: 1,
      outputTail: ['still failing'],
    },
  };

  it('allows one same-SHA rerun then terminates fix_no_progress (default budget)', async () => {
    // The exact production trap (session b8dc59b7): the fixer's commits land on
    // a DIFFERENT branch than the one finalize tracks, so the post-rebase HEAD
    // never moves. A transient/flaky failure that left HEAD unchanged now gets
    // ONE bounded same-SHA rerun (DEFAULT_MAX_SAME_SHA_RERUNS=1) before the
    // guard terminates — it must NOT spin to MAX_FIX_DISPATCH_LOOPS.
    const runSteps = fakeRunSteps(FROZEN_FAILED_STEPS);
    // resolveHead returns the SAME sha every call → HEAD never advances.
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValue('frozen-sha');

    const { deps } = makeDeps({
      runJobPhase: runSteps,
      resolveHeadSha: resolveHead,
      budgetSeconds: 999_999_999,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('fix_no_progress');
      expect(result.failureReason).not.toBe('max_fix_iterations');
      expect(result.detail).toContain(baseOpts().branch);
      expect(result.detail).toContain('same-SHA rerun');
    }
    // Round 1: steps run + fix. Round 2: HEAD unchanged → 1 same-SHA rerun
    // (steps run again) + fix. Round 3: budget spent → guard terminates before
    // steps re-run. So 2 step runs, 2 fix dispatches, 3 rebases — bounded.
    expect(runSteps).toHaveBeenCalledTimes(2);
    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(2);
    expect(deps.runRebasePhase).toHaveBeenCalledTimes(3);
  });

  describe('a fix turn that dies on an engine error', () => {
    const SPEND_LIMIT =
      'API Error: 400 You have reached your specified API usage limits. You will regain access on 2027-02-01 at 00:00 UTC.';
    const died = (outOfService: boolean): FixDispatchResult => ({
      outcome: 'spawn_failed',
      messageId: 'm-1',
      activeSecondsBilled: 0,
      engineError: { text: SPEND_LIMIT, engine: 'claude-code', outOfService },
    });

    it('stops with that error, without another round on the same commit', async () => {
      const runSteps = fakeRunSteps(FROZEN_FAILED_STEPS);
      const dispatchFix = vi.fn().mockResolvedValue(died(true));
      const { deps } = makeDeps({
        runJobPhase: runSteps,
        dispatchFixMessage: dispatchFix,
        resolveHeadSha: vi.fn().mockResolvedValue('frozen-sha'),
      });

      const result = await runFinalize(deps, baseOpts());

      expect(result).toMatchObject({
        kind: 'failed',
        status: 'failed',
        failureReason: 'fix_engine_error',
        detail: SPEND_LIMIT,
      });
      expect(runSteps).toHaveBeenCalledTimes(1);
      expect(deps.runRebasePhase).toHaveBeenCalledTimes(1);
      // Asking an engine that is out of quota again cannot work either.
      expect(dispatchFix).toHaveBeenCalledTimes(1);
      expect(classifyFailureReason('fix_engine_error')).toBe('ci');
    });

    it('asks again after an error that may pass, then stops with it', async () => {
      const dispatchFix = vi.fn().mockResolvedValue(died(false));
      const { deps } = makeDeps({
        runJobPhase: fakeRunSteps(FROZEN_FAILED_STEPS),
        dispatchFixMessage: dispatchFix,
        resolveHeadSha: vi.fn().mockResolvedValue('frozen-sha'),
      });

      const result = await runFinalize(deps, baseOpts());

      expect(result).toMatchObject({ kind: 'failed', failureReason: 'fix_engine_error' });
      expect(dispatchFix).toHaveBeenCalledTimes(3);
      expect(deps.runRebasePhase).toHaveBeenCalledTimes(1);
    });

    it('validates a fix that was committed before the engine died', async () => {
      let head = 'sha-1';
      const green = { status: 'success', stepResults: [], activeSecondsBilled: 1 } as StepRunResult;
      const runSteps = vi
        .fn()
        .mockImplementationOnce(fakeRunSteps(FROZEN_FAILED_STEPS))
        .mockImplementation(fakeRunSteps(green));
      const { deps } = makeDeps({
        runJobPhase: runSteps,
        dispatchFixMessage: vi.fn().mockImplementation(async () => {
          head = 'sha-2';
          return died(true);
        }),
        resolveHeadSha: vi.fn().mockImplementation(async () => head),
      });

      const result = await runFinalize(deps, baseOpts());

      expect(result.kind).not.toBe('failed');
      expect(runSteps).toHaveBeenCalledTimes(2);
    });
  });

  it('FINALIZE_MAX_SAME_SHA_RERUNS=0 restores strict immediate fix_no_progress', async () => {
    const prev = process.env.FINALIZE_MAX_SAME_SHA_RERUNS;
    process.env.FINALIZE_MAX_SAME_SHA_RERUNS = '0';
    try {
      const runSteps = fakeRunSteps(FROZEN_FAILED_STEPS);
      const resolveHead = vi
        .fn<(...args: unknown[]) => Promise<string>>()
        .mockResolvedValue('frozen-sha');
      const { deps } = makeDeps({
        runJobPhase: runSteps,
        resolveHeadSha: resolveHead,
        budgetSeconds: 999_999_999,
      });

      const result = await runFinalize(deps, baseOpts());
      expect(result.kind).toBe('failed');
      if (result.kind === 'failed') {
        expect(result.failureReason).toBe('fix_no_progress');
      }
      // No rerun budget → the guard fires at round 2 before steps re-run.
      expect(runSteps).toHaveBeenCalledTimes(1);
      expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(1);
      expect(deps.runRebasePhase).toHaveBeenCalledTimes(2);
    } finally {
      if (prev === undefined) delete process.env.FINALIZE_MAX_SAME_SHA_RERUNS;
      else process.env.FINALIZE_MAX_SAME_SHA_RERUNS = prev;
    }
  });
});

// §6 no-progress: commit / wrong-branch nudge
// The reported failure (support ticket cb07c782): a run dead-ended at
// `fix_no_progress` because the session left its work in the worktree without
// committing it — HEAD never advanced, so the guard gave up. Instead of that
// dead-end, ANY stuck HEAD now gets one bounded fix turn that feeds the
// diagnostic back to the session: dirty worktree → commit your changes; clean
// worktree → check for a commit that landed on a different branch.
describe('runFinalize — no-progress nudge (§6)', () => {
  // Force the strict single-shot guard so an unchanged HEAD reaches the nudge
  // decision on round 2 without a same-SHA rerun muddying the call counts.
  beforeEach(() => {
    process.env.FINALIZE_MAX_SAME_SHA_RERUNS = '0';
  });
  afterEach(() => {
    delete process.env.FINALIZE_MAX_SAME_SHA_RERUNS;
    delete process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES;
  });

  const FAILED_STEPS: StepRunResult = {
    status: 'failure',
    stepResults: [],
    activeSecondsBilled: 1,
    failedStep: { index: 1, name: 'Test', run: 'npm test', exitCode: 1, outputTail: ['red'] },
  };

  it('nudges the session to commit (instead of fix_no_progress) when HEAD is stuck but the worktree is dirty', async () => {
    const runSteps = fakeRunSteps(FAILED_STEPS);
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValue('frozen-sha');
    const resolveUncommitted = vi
      .fn()
      .mockResolvedValue({ dirty: true, summary: ['?? server/foo.test.ts', ' M server/foo.ts'] });

    const { deps } = makeDeps({
      runJobPhase: runSteps,
      resolveHeadSha: resolveHead,
      resolveUncommittedChanges: resolveUncommitted as never,
      budgetSeconds: 999_999_999,
    });

    const result = await runFinalize(deps, baseOpts());

    // Two dispatches: the round-1 checks-failure fix, then the round-2 commit
    // nudge. The nudge carries a bodyOverride naming the uncommitted files.
    const dispatch = deps.dispatchFixMessage as unknown as ReturnType<typeof vi.fn>;
    expect(dispatch).toHaveBeenCalledTimes(2);
    const nudgeCall = dispatch.mock.calls[1][1] as { bodyOverride?: string };
    expect(nudgeCall.bodyOverride).toBeTruthy();
    expect(nudgeCall.bodyOverride).toContain('uncommitted changes');
    expect(nudgeCall.bodyOverride).toContain('server/foo.test.ts');
    expect(resolveUncommitted).toHaveBeenCalled();

    // The session never committed (HEAD stayed frozen), so after the bounded
    // nudge the guard still terminates — no livelock — and the reason names
    // the nudge it already spent.
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('fix_no_progress');
      expect(result.detail).toContain('no-progress nudge');
    }
  });

  it('nudges with wrong-branch wording (instead of fix_no_progress) when the stuck worktree is clean', async () => {
    // The reviewer-flagged case: a clean worktree at an unchanged HEAD means the
    // fix produced no commit here (or committed to a DIFFERENT branch). It must
    // still get the diagnostic and a chance to repair — not an immediate dead-end.
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValue('frozen-sha');
    const resolveUncommitted = vi.fn().mockResolvedValue({ dirty: false, summary: [] });

    const { deps } = makeDeps({
      runJobPhase: fakeRunSteps(FAILED_STEPS),
      resolveHeadSha: resolveHead,
      resolveUncommittedChanges: resolveUncommitted as never,
      budgetSeconds: 999_999_999,
    });

    const result = await runFinalize(deps, baseOpts());

    const dispatch = deps.dispatchFixMessage as unknown as ReturnType<typeof vi.fn>;
    // Round-1 checks-failure fix + round-2 clean-worktree nudge.
    expect(dispatch).toHaveBeenCalledTimes(2);
    const nudgeCall = dispatch.mock.calls[1][1] as { bodyOverride?: string };
    expect(nudgeCall.bodyOverride).toBeTruthy();
    expect(nudgeCall.bodyOverride).toContain('worktree is clean');
    expect(nudgeCall.bodyOverride).toContain('DIFFERENT branch');
    expect(resolveUncommitted).toHaveBeenCalled();

    // Still bounded: the session made no commit, so after the nudge it terminates.
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('fix_no_progress');
      expect(result.detail).toContain('no-progress nudge');
    }
  });

  it('proceeds to ready_to_push when the nudge makes the session commit (HEAD advances)', async () => {
    let head = 'sha-A';
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockImplementation(() => Promise.resolve(head));
    // Steps are red until the commit lands, then green.
    const runJobs = vi
      .fn()
      .mockImplementation(() => Promise.resolve(head === 'sha-B' ? STEPS_OK : FAILED_STEPS));
    // The commit nudge (bodyOverride set) models the session committing: HEAD
    // advances. The round-1 checks-failure fix does not commit.
    const dispatch = vi
      .fn()
      .mockImplementation((_deps: unknown, opts: { bodyOverride?: string }) => {
        if (opts.bodyOverride) head = 'sha-B';
        return Promise.resolve(FIX_TURN_ENDED);
      });
    const resolveUncommitted = vi.fn().mockResolvedValue({ dirty: true, summary: [' M app.ts'] });

    const { deps } = makeDeps({
      runJobPhase: runJobs as never,
      resolveHeadSha: resolveHead,
      resolveUncommittedChanges: resolveUncommitted as never,
      dispatchFixMessage: dispatch as never,
      budgetSeconds: 999_999_999,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    // One checks-failure fix + one commit nudge, then success — no fix_no_progress.
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('falls back to a clean-worktree nudge when the probe throws (no crash)', async () => {
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValue('frozen-sha');
    const resolveUncommitted = vi.fn().mockRejectedValue(new Error('git blew up'));

    const { deps } = makeDeps({
      runJobPhase: fakeRunSteps(FAILED_STEPS),
      resolveHeadSha: resolveHead,
      resolveUncommittedChanges: resolveUncommitted as never,
      budgetSeconds: 999_999_999,
    });

    const result = await runFinalize(deps, baseOpts());
    const dispatch = deps.dispatchFixMessage as unknown as ReturnType<typeof vi.fn>;
    // A probe error is treated as clean → still nudges (does not crash the run).
    expect(dispatch).toHaveBeenCalledTimes(2);
    const nudgeCall = dispatch.mock.calls[1][1] as { bodyOverride?: string };
    expect(nudgeCall.bodyOverride).toContain('worktree is clean');
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') expect(result.failureReason).toBe('fix_no_progress');
  });

  it('FINALIZE_MAX_NO_PROGRESS_NUDGES=0 never nudges (immediate fix_no_progress) even when dirty', async () => {
    process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES = '0';
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValue('frozen-sha');
    const resolveUncommitted = vi.fn().mockResolvedValue({ dirty: true, summary: [' M app.ts'] });

    const { deps } = makeDeps({
      runJobPhase: fakeRunSteps(FAILED_STEPS),
      resolveHeadSha: resolveHead,
      resolveUncommittedChanges: resolveUncommitted as never,
      budgetSeconds: 999_999_999,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('fix_no_progress');
      expect(result.detail).not.toContain('no-progress nudge');
    }
    // Budget is 0 → the guard never even consults the probe, so only the
    // round-1 checks-failure fix ran.
    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(1);
    expect(resolveUncommitted).not.toHaveBeenCalled();
  });
});

describe('resolveMaxNoProgressNudges', () => {
  afterEach(() => {
    delete process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES;
  });

  it('defaults to DEFAULT_MAX_NO_PROGRESS_NUDGES when unset', () => {
    delete process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES;
    expect(resolveMaxNoProgressNudges()).toBe(DEFAULT_MAX_NO_PROGRESS_NUDGES);
  });

  it('honors a non-negative integer override', () => {
    process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES = '3';
    expect(resolveMaxNoProgressNudges()).toBe(3);
    process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES = '0';
    expect(resolveMaxNoProgressNudges()).toBe(0);
  });

  it('falls back to the default on garbage / negative input', () => {
    for (const bad of ['-1', 'abc', '1.5', '']) {
      process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES = bad;
      expect(resolveMaxNoProgressNudges()).toBe(DEFAULT_MAX_NO_PROGRESS_NUDGES);
    }
  });
});

describe('buildNoProgressNudgeBody', () => {
  it('dirty: feeds the diagnostic back and names the uncommitted files', () => {
    const body = __test.buildNoProgressNudgeBody('feature/x', true, [
      '?? new.test.ts',
      ' M src.ts',
    ]);
    expect(body).toContain('feature/x');
    expect(body).toContain('uncommitted changes');
    expect(body).toContain('fix_no_progress');
    expect(body).toContain('?? new.test.ts');
    expect(body).toContain(' M src.ts');
    expect(body).toContain('do not switch branches');
  });

  it('dirty: omits the file block when there is no summary but still asks for a commit', () => {
    const body = __test.buildNoProgressNudgeBody('feature/x', true, []);
    expect(body).not.toContain('```');
    expect(body).toContain('commit');
  });

  it('clean: asks the session to check for a wrong-branch commit', () => {
    const body = __test.buildNoProgressNudgeBody('feature/x', false, []);
    expect(body).toContain('feature/x');
    expect(body).toContain('worktree is clean');
    expect(body).toContain('DIFFERENT branch');
    expect(body).toContain('fix_no_progress');
    expect(body).toContain('do not switch branches');
    // No uncommitted-file block for a clean worktree.
    expect(body).not.toContain('```');
  });
});

// card-lifecycle integration

function makeSpyLifecycle(): CardLifecycle & {
  calls: Array<{ method: string; args: Record<string, unknown> }>;
} {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const record = (method: string) => (args: Record<string, unknown>) => {
    calls.push({ method, args });
  };
  return {
    calls,
    onStarted: record('onStarted'),
    onRebaseClean: record('onRebaseClean'),
    onRebaseConflictDispatched: record('onRebaseConflictDispatched'),
    onRebaseAborted: record('onRebaseAborted'),
    onReviewerVerdict: record('onReviewerVerdict'),
    onStepFailed: record('onStepFailed'),
    onPushed: record('onPushed'),
    onStalled: record('onStalled'),
    onReadyToPush: record('onReadyToPush'),
    onTerminalFailed: record('onTerminalFailed'),
  };
}

describe('runFinalize — card lifecycle integration', () => {
  it('happy path emits onStarted → onRebaseClean → onReviewerVerdict → onReadyToPush in order', async () => {
    const lifecycle = makeSpyLifecycle();
    const { deps } = makeDeps({ cardLifecycle: lifecycle });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');

    const methods = lifecycle.calls.map((c) => c.method);
    expect(methods).toEqual(['onStarted', 'onRebaseClean', 'onReviewerVerdict', 'onReadyToPush']);

    expect(lifecycle.calls[0].args).toMatchObject({ triggerSource: 'ui_button' });
    expect(lifecycle.calls[2].args).toMatchObject({ verdict: 'approved' });
    expect(lifecycle.calls[3].args).toMatchObject({ runId: expect.any(String) });
  });

  it('rebase with dispatched conflict emits onRebaseConflictDispatched (not clean)', async () => {
    const lifecycle = makeSpyLifecycle();
    const { deps } = makeDeps({
      cardLifecycle: lifecycle,
      runRebasePhase: fakeRunRebase({
        kind: 'success',
        rebaseKind: 'rebased',
        requiredFix: true,
        conflictsDispatchedCount: 1,
        activeSecondsBilled: 30,
      }),
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');

    const methods = lifecycle.calls.map((c) => c.method);
    expect(methods).toContain('onRebaseConflictDispatched');
    expect(methods).not.toContain('onRebaseClean');
  });

  it('trivial-only fix path emits onRebaseClean (no session dispatch)', async () => {
    const lifecycle = makeSpyLifecycle();
    const { deps } = makeDeps({
      cardLifecycle: lifecycle,
      runRebasePhase: fakeRunRebase({
        kind: 'success',
        rebaseKind: 'rebased',
        requiredFix: true,
        conflictsDispatchedCount: 0,
        activeSecondsBilled: 30,
      }),
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');

    const methods = lifecycle.calls.map((c) => c.method);
    expect(methods).toContain('onRebaseClean');
    expect(methods).not.toContain('onRebaseConflictDispatched');
  });

  it('rebase failure emits onRebaseAborted with the detail', async () => {
    const lifecycle = makeSpyLifecycle();
    const { deps } = makeDeps({
      cardLifecycle: lifecycle,
      runRebasePhase: fakeRunRebase({
        kind: 'failed',
        failureReason: 'rebase_aborted',
        detail: 'session never resolved the conflict',
        activeSecondsBilled: 30,
      }),
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');

    const abort = lifecycle.calls.find((c) => c.method === 'onRebaseAborted');
    expect(abort).toBeDefined();
    expect(abort!.args).toMatchObject({ detail: 'session never resolved the conflict' });
  });

  it('rebase skipped emits onRebaseAborted with the skip detail', async () => {
    const lifecycle = makeSpyLifecycle();
    const { deps } = makeDeps({
      cardLifecycle: lifecycle,
      runRebasePhase: fakeRunRebase({
        kind: 'success',
        rebaseKind: 'skipped',
        requiredFix: false,
        conflictsDispatchedCount: 0,
        activeSecondsBilled: 5,
      }),
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    const abort = lifecycle.calls.find((c) => c.method === 'onRebaseAborted');
    expect(abort).toBeDefined();
    expect(abort!.args.detail).toContain('rebase skipped');
  });

  it('changes_requested emits onReviewerVerdict on each pass, not onStepFailed', async () => {
    const lifecycle = makeSpyLifecycle();
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValueOnce({
        kind: 'success',
        verdict: 'changes_requested',
        threadCount: 1,
        activeSecondsBilled: 30,
      })
      .mockResolvedValueOnce(REVIEW_OK);

    // Fix dispatch lands a commit → HEAD advances on iteration 2.
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('sha-pre-fix')
      .mockResolvedValueOnce('sha-post-fix')
      .mockResolvedValueOnce('sha-post-fix');

    const { deps } = makeDeps({
      cardLifecycle: lifecycle,
      runReviewerDispatch: runReview as never,
      resolveHeadSha: resolveHead,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');

    const verdicts = lifecycle.calls
      .filter((c) => c.method === 'onReviewerVerdict')
      .map((c) => c.args.verdict);
    expect(verdicts).toEqual(['changes_requested', 'approved']);
    // Step failure not invoked — the loop was reviewer-driven.
    const stepFailures = lifecycle.calls.filter((c) => c.method === 'onStepFailed');
    expect(stepFailures).toHaveLength(0);
  });

  it('failed step emits onStepFailed with step name and exit code', async () => {
    const lifecycle = makeSpyLifecycle();
    const failedSteps: StepRunResult = {
      status: 'failure',
      stepResults: [],
      activeSecondsBilled: 5,
      failedStep: {
        index: 2,
        name: 'Type check',
        run: 'npm run typecheck',
        exitCode: 2,
        outputTail: ['tsc: 3 errors'],
      },
    };
    const runSteps = vi
      .fn<(...args: unknown[]) => Promise<StepRunResult>>()
      .mockResolvedValueOnce(failedSteps)
      .mockResolvedValueOnce(STEPS_OK);

    // Fix dispatch lands a commit → HEAD advances on iteration 2.
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('sha-pre-fix')
      .mockResolvedValueOnce('sha-post-fix')
      .mockResolvedValueOnce('sha-post-fix');

    const { deps } = makeDeps({
      cardLifecycle: lifecycle,
      runJobPhase: runSteps as never,
      resolveHeadSha: resolveHead,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');

    const stepFail = lifecycle.calls.find((c) => c.method === 'onStepFailed');
    expect(stepFail).toBeDefined();
    expect(stepFail!.args).toMatchObject({ stepName: 'Type check', exitCode: 2 });
  });

  it('stalled fix-dispatch emits onStalled', async () => {
    const lifecycle = makeSpyLifecycle();
    const failedSteps: StepRunResult = {
      status: 'failure',
      stepResults: [],
      activeSecondsBilled: 5,
      failedStep: {
        index: 1,
        name: 'Test',
        run: 'npm test',
        exitCode: 1,
        outputTail: ['fail'],
      },
    };
    const { deps } = makeDeps({
      cardLifecycle: lifecycle,
      runJobPhase: fakeRunSteps(failedSteps),
      dispatchFixMessage: fakeDispatchFix({
        outcome: 'stalled_no_response',
        messageId: 'msg-stalled',
        activeSecondsBilled: 1,
      }),
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('stalled');

    const stalled = lifecycle.calls.find((c) => c.method === 'onStalled');
    expect(stalled).toBeDefined();
  });

  it('re-trigger on same head_sha (reused) emits NO lifecycle calls', async () => {
    const lifecycle = makeSpyLifecycle();
    const { deps, stmts } = makeDeps({ cardLifecycle: lifecycle });

    // First run drives the full pipeline.
    const first = await runFinalize(deps, baseOpts());
    expect(first.kind).toBe('ready_to_push');
    const firstCallCount = lifecycle.calls.length;
    expect(firstCallCount).toBeGreaterThan(0);

    // Reset the "in-flight" side-effects so the dedup row remains and
    // the second call short-circuits with `reused`.
    void stmts; // keep the row in place — that's what we want

    const second = await runFinalize(deps, baseOpts());
    expect(second.kind).toBe('reused');

    // Critically: the reused path adds NO additional comments or moves.
    // Otherwise a re-trigger would duplicate the start comment and bounce
    // the card around uselessly.
    expect(lifecycle.calls.length).toBe(firstCallCount);
  });

  it('default no-op lifecycle keeps the orchestrator running without injected dep', async () => {
    // Sanity: every previous test in this file used `makeDeps()` without
    // injecting `cardLifecycle`; if the default were non-noop those would
    // already explode. This test makes the contract explicit so future
    // edits cannot accidentally require the dep.
    const { deps } = makeDeps();
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
  });
});

// §13 active-time budget enforcement

describe('runFinalize — §13 budget integration', () => {
  it('posts a session timeout message with the last attempt output tail on budget exhaustion', async () => {
    const failedSteps: StepRunResult = {
      status: 'failure',
      stepResults: [],
      activeSecondsBilled: 5,
      failedStep: {
        index: 1,
        name: 'npm test',
        run: 'npm test',
        exitCode: 1,
        outputTail: ['FAIL: a.test.js > does the thing', 'Expected 1, got 2'],
      },
    };
    const { deps, stmts } = makeDeps({
      // Burn the budget on the first rebase pass via the stmts side-effect.
      runRebasePhase: vi
        .fn()
        .mockImplementation(async (depArg: { stmts: OrchestratorDeps['stmts'] }) => {
          depArg.stmts.updateFinalizeRunActiveSeconds.run(99_999, 'run-1');
          return REBASE_OK;
        }) as never,
      runJobPhase: fakeRunSteps(failedSteps),
      dispatchFixMessage: fakeDispatchFix(FIX_TURN_ENDED),
      budgetSeconds: 60,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('timed_out');
      expect(result.failureReason).toBe('timeout');
    }
    // A system message was posted into the originating session carrying
    // the last attempt's failed step + output tail.
    const inserts = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls;
    const timeoutInsert = inserts.find((c) => {
      const body = c[3] as string;
      const metadataRaw = c[7] as string | null;
      let metadata: Record<string, unknown> | null = null;
      try {
        metadata = metadataRaw ? (JSON.parse(metadataRaw) as Record<string, unknown>) : null;
      } catch {
        metadata = null;
      }
      return (
        metadata?.kind === 'finalize_timeout_dispatch' &&
        body.includes('npm test') &&
        body.includes('FAIL: a.test.js')
      );
    });
    expect(timeoutInsert).toBeDefined();
  });

  it('does not lower the §13 active-time budget from ci.yaml timeout_minutes', async () => {
    // timeout_minutes is the pipeline WALL-CLOCK hang limit. A 1-minute
    // CI cap must not park the run after 70s of rebase/agent processing
    // against a 3600s active-time budget (the failure that parked
    // acmetracker Finalize at Budget 1800s / Consumed 1947s).
    const ciPipelineCap = {
      ok: true as const,
      config: { ...CI_OK.config, timeoutMinutes: 1 as const },
    };
    const { deps } = makeDeps({
      loadCiConfigFromFile: fakeRunCi(ciPipelineCap) as never,
      runRebasePhase: vi
        .fn()
        .mockImplementation(async (depArg: { stmts: OrchestratorDeps['stmts'] }) => {
          depArg.stmts.updateFinalizeRunActiveSeconds.run(70, 'run-1');
          return REBASE_OK;
        }) as never,
      budgetSeconds: 3600,
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
  });

  it('shares the budget with the retry parent — the retry does NOT get a fresh 60 min', async () => {
    // Seed a "parent" run that already burned 3500 seconds. Then start a
    // retry of that parent — the retry only gets 100 more seconds before
    // the family total trips the 3600s cap.
    const { deps, stmts } = makeDeps({
      runRebasePhase: vi
        .fn()
        .mockImplementation(async (depArg: { stmts: OrchestratorDeps['stmts'] }) => {
          // 200 seconds on this iteration alone.
          depArg.stmts.updateFinalizeRunActiveSeconds.run(200, 'run-1');
          return REBASE_OK;
        }) as never,
      runJobPhase: fakeRunSteps({
        status: 'failure',
        stepResults: [],
        activeSecondsBilled: 5,
        failedStep: {
          index: 1,
          name: 't',
          run: 'r',
          exitCode: 1,
          outputTail: [],
        },
      }),
      dispatchFixMessage: fakeDispatchFix(FIX_TURN_ENDED),
      // Inject a "parent" row by running once first with a low budget
      // to get the parent in place, then re-trigger with retryOfRunId.
      budgetSeconds: 3600,
    });

    // Manually pre-seed the parent row at 3500s consumed.
    stmts.rows.set('parent', {
      id: 'parent',
      idempotency_key: 'parent-key',
      active_seconds_consumed: 3500,
      retry_of_run_id: null,
    } as never);

    // The "retry" run uses a different head_sha so it gets its own row.
    const result = await runFinalize(
      deps,
      baseOpts({ headSha: 'bbbbbbbbbbbbbbbb', retryOfRunId: 'parent' }),
    );
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('timed_out');
      expect(result.failureReason).toBe('timeout');
    }
  });

  it('emits finalize_run_active_seconds broadcasts after each phase', async () => {
    const { deps, broadcast } = makeDeps();
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    const evtTypes = broadcast.mock.calls
      .map((c) => (c[0] as { type: string }).type)
      .filter((t) => t === 'finalize_run_active_seconds');
    // At least 3 ticks: after rebase, review, tasks (push gate is a pure
    // check — it does not bill / broadcast).
    expect(evtTypes.length).toBeGreaterThanOrEqual(3);
    // Each carries the running total of active_seconds_consumed.
    const sample = broadcast.mock.calls.find(
      (c) => (c[0] as { type: string }).type === 'finalize_run_active_seconds',
    );
    expect(sample?.[0]).toMatchObject({
      type: 'finalize_run_active_seconds',
      run_id: expect.any(String),
      active_seconds_consumed: expect.any(Number),
    });
  });
});

// §10 infra-failure classifier + one-auto-retry semantics
//
// The orchestrator's §10 contract:
//   - infra-class failures (worktree_create_failed, container_unavailable,
//     github_push_5xx) auto-retry exactly once.
//   - CI-class failures (step_failed, reviewer_changes_requested,
//     rebase_aborted, ci_config_invalid, timeout, etc.) never auto-retry.
//   - The retry row's `retry_of_run_id` points at the original.
//   - The retry inherits the family active-time budget — it does NOT
//     get a fresh 60-min window.
//   - On second infra failure, a system message is posted into the
//     originating session with the machine code + detail + escalation
//     hint. No GitHub surfaces touched.

describe('runFinalize — §10 infra retry on first infra failure', () => {
  it('first spawnSession failure opens a retry row pointing at the original', async () => {
    const cardNoSession = { ...fakeCard, session_id: null } as KanbanCardRow;
    const spawnSession = vi.fn().mockResolvedValue(null);
    const { deps, stmts } = makeDeps({ spawnSession: spawnSession as never });
    const result = await runFinalize(
      deps,
      baseOpts({ card: cardNoSession, sessionId: null, worktreePath: null }),
    );
    // Both attempts terminate with the same infra reason; the final
    // outcome is the retry's terminal infra_error.
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('infra_error');
      expect(result.failureReason).toBe('worktree_create_failed');
    }
    // Exactly two rows were inserted — the original + one retry.
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(2);
    // The retry row carries `retry_of_run_id` pointing at the original.
    const rows = Array.from(stmts.rows.values());
    expect(rows).toHaveLength(2);
    const original = rows.find((r) => !r.retry_of_run_id);
    const retry = rows.find((r) => r.retry_of_run_id);
    expect(original).toBeDefined();
    expect(retry).toBeDefined();
    expect(retry!.retry_of_run_id).toBe(original!.id);
    // spawnSession was called for both attempts (the retry inherits null
    // session/worktree because the original never resolved one).
    expect(spawnSession).toHaveBeenCalledTimes(2);
  });

  it('orchestrator parks at ready_to_push — push failures are handled in push-run.ts', async () => {
    const pushMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('502 from github'))
      .mockResolvedValueOnce({
        prUrl: 'https://github.com/o/r/pull/2',
      } satisfies PushAndCreatePrResult);
    const { deps, stmts, pushed } = makeDeps({ pushAndCreatePr: pushMock });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    expect(pushed).not.toHaveBeenCalled();
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(1);
    const row = Array.from(stmts.rows.values())[0];
    expect(row?.status).toBe('ready_to_push');
  });

  it('CI-class failure (review_failed thrown) does NOT auto-retry', async () => {
    const runReview = vi.fn().mockRejectedValue(new Error('llm timeout'));
    const { deps, stmts } = makeDeps({
      runReviewerDispatch: runReview as never,
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('review_failed');
      // review_failed is CI-class → status remains `failed`, NOT
      // `infra_error`.
      expect(result.status).toBe('failed');
    }
    // No retry row — the reviewer phase ran exactly once.
    expect(runReview).toHaveBeenCalledTimes(1);
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(1);
  });

  it('CI-class rebase_aborted does NOT auto-retry', async () => {
    const rebase = vi.fn().mockResolvedValue({
      kind: 'failed',
      failureReason: 'rebase_aborted',
      detail: 'unresolved conflict',
      activeSecondsBilled: 30,
    });
    const { deps, stmts } = makeDeps({ runRebasePhase: rebase as never });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('rebase_aborted');
    }
    expect(rebase).toHaveBeenCalledTimes(1);
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(1);
  });

  it('CI-class ci_config_invalid does NOT auto-retry', async () => {
    const { deps, stmts } = makeDeps({
      loadCiConfigFromFile: fakeRunCi({
        ok: false,
        error: { code: 'yaml_parse_error', message: 'bad indent' },
      }) as never,
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.failureReason).toBe('ci_config_invalid');
    }
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(1);
  });

  it('CI-class timeout (active-budget exhausted) does NOT auto-retry', async () => {
    // Defense: the §13 timeout is CI-class. A test could pass if we
    // accidentally classified timeout as infra (auto-retry once) AND
    // the retry also tripped the family-budget guard → identical outer
    // outcome (status=timed_out). The difference is whether the
    // orchestrator opened a second row. Asserting exactly one
    // insertFinalizeRun call pins the "no auto-retry on timeout"
    // contract.
    const { deps, stmts } = makeDeps({
      runRebasePhase: vi
        .fn()
        .mockImplementation(async (depArg: { stmts: OrchestratorDeps['stmts'] }) => {
          depArg.stmts.updateFinalizeRunActiveSeconds.run(99_999, 'run-1');
          return REBASE_OK;
        }) as never,
      runJobPhase: fakeRunSteps({
        status: 'failure',
        stepResults: [],
        activeSecondsBilled: 5,
        failedStep: {
          index: 1,
          name: 'Test',
          run: 'npm test',
          exitCode: 1,
          outputTail: ['failed'],
        },
      }),
      dispatchFixMessage: fakeDispatchFix(FIX_TURN_ENDED),
      budgetSeconds: 60,
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('timed_out');
      expect(result.failureReason).toBe('timeout');
    }
    // Exactly ONE row — no retry was opened.
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(1);
  });

  it('an unknown failure_reason does NOT trigger auto-retry (defensive default)', async () => {
    // If a future phase module ever emits a failure_reason that hasn't
    // been added to either whitelist (CI nor INFRA), the classifier
    // returns 'unknown' and the orchestrator MUST treat it as
    // non-retryable. Auto-retrying on a novel code could silently hide
    // a CI regression behind a duplicate run; the correct fix is for
    // the new code to be added to the appropriate list explicitly.
    //
    // We exercise this by stubbing rebase to return a `kind: 'failed'`
    // with a failure_reason that is in neither whitelist.
    const rebase = vi.fn().mockResolvedValue({
      kind: 'failed',
      failureReason: 'novel_failure_class_not_in_whitelist',
      detail: 'some new failure source',
      activeSecondsBilled: 30,
    });
    const { deps, stmts } = makeDeps({ runRebasePhase: rebase as never });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      // outcomeFromFailed maps unknown reasons to status='failed' (the
      // status='infra_error' branch only fires for known infra codes),
      // and the retry gate also reads infra-class only — so no retry.
      expect(result.failureReason).toBe('novel_failure_class_not_in_whitelist');
      expect(result.status).toBe('failed');
    }
    // Rebase ran exactly once — no retry.
    expect(rebase).toHaveBeenCalledTimes(1);
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(1);
  });
});

describe('runFinalize — §10 second infra failure terminates as infra_error + posts session message', () => {
  it('two consecutive worktree_create_failed → infra_error + system message posted', async () => {
    const cardNoSession = { ...fakeCard, session_id: null } as KanbanCardRow;
    const { deps, stmts } = makeDeps({
      spawnSession: vi.fn().mockResolvedValue(null) as never,
    });
    const result = await runFinalize(
      deps,
      baseOpts({ card: cardNoSession, sessionId: null, worktreePath: null }),
    );
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('infra_error');
      expect(result.failureReason).toBe('worktree_create_failed');
    }
    // No session was ever resolved → no terminal message can be posted
    // (the helper no-ops when sessionId is null). This is the expected
    // graceful behavior for the worktree_create_failed code path.
    const inserts = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls;
    const infraTerminalInsert = inserts.find((c) => {
      const metadataRaw = c[7] as string | null;
      let metadata: Record<string, unknown> | null = null;
      try {
        metadata = metadataRaw ? (JSON.parse(metadataRaw) as Record<string, unknown>) : null;
      } catch {
        metadata = null;
      }
      return metadata?.kind === 'finalize_infra_terminal';
    });
    // No session, no message — graceful no-op.
    expect(infraTerminalInsert).toBeUndefined();
  });

  it('broadcasts retry-not-opened when an eligible infra retry insert fails', async () => {
    const rebase = vi.fn().mockRejectedValue(new Error('worktree wedged'));
    const { deps, stmts, broadcast } = makeDeps({ runRebasePhase: rebase as never });
    const insert = stmts.stmts.insertFinalizeRun.run as ReturnType<typeof vi.fn>;
    const realInsert = insert.getMockImplementation()!;
    insert.mockImplementation((...args: unknown[]) => {
      if (args[14]) throw new Error('database is locked');
      return (realInsert as (...a: unknown[]) => unknown)(...args);
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    expect(rebase).toHaveBeenCalledTimes(1);
    const notOpened = broadcast.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.type === FINALIZE_INFRA_RETRY_NOT_OPENED_EVENT);
    expect(notOpened).toHaveLength(1);
    expect(notOpened[0]).toMatchObject({
      status: 'infra_error',
      failure_reason: 'container_unavailable',
    });
  });

  it('does not broadcast retry-not-opened when the retry cap is reached', async () => {
    const rebase = vi.fn().mockRejectedValue(new Error('worktree wedged'));
    const { deps, broadcast } = makeDeps({ runRebasePhase: rebase as never });
    await runFinalize(deps, baseOpts());
    const types = broadcast.mock.calls.map((c) => (c[0] as { type: string }).type);
    expect(types).not.toContain(FINALIZE_INFRA_RETRY_NOT_OPENED_EVENT);
  });

  it('two consecutive container_unavailable (rebase phase throws twice) → posts terminal session message', async () => {
    // Session pre-resolved (so the terminal message has a place to land).
    const rebase = vi.fn().mockRejectedValue(new Error('worktree wedged'));
    const { deps, stmts } = makeDeps({ runRebasePhase: rebase as never });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('infra_error');
      expect(result.failureReason).toBe('container_unavailable');
    }
    // Both attempts re-ran rebase (which throws each time).
    expect(rebase).toHaveBeenCalledTimes(2);
    // Two rows: original + retry, both infra_error.
    const rows = Array.from(stmts.rows.values());
    expect(rows).toHaveLength(2);
    const retry = rows.find((r) => r.retry_of_run_id)!;
    expect(retry.status).toBe('infra_error');
    expect(retry.failure_reason).toBe('container_unavailable');
    // System message posted: structured metadata + escalation hint.
    const inserts = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls;
    const infraTerminalInsert = inserts.find((c) => {
      const metadataRaw = c[7] as string | null;
      let metadata: Record<string, unknown> | null = null;
      try {
        metadata = metadataRaw ? (JSON.parse(metadataRaw) as Record<string, unknown>) : null;
      } catch {
        metadata = null;
      }
      return metadata?.kind === 'finalize_infra_terminal';
    });
    expect(infraTerminalInsert).toBeDefined();
    // The body carries the machine code + escalation hint.
    const body = infraTerminalInsert![3] as string;
    expect(body).toContain('container_unavailable');
    expect(body).toContain('Re-trigger Finalize Code Changes');
  });

  it('orchestrator does not auto-retry push — github_push_5xx is push-run.ts scope', async () => {
    const pushMock = vi.fn().mockRejectedValue(new Error('502 from github'));
    const { deps, stmts, pushed } = makeDeps({ pushAndCreatePr: pushMock });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    expect(pushed).not.toHaveBeenCalled();
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(1);
  });
});

describe('runFinalize — §10 retry inherits the family active-time budget', () => {
  it('retry does NOT get a fresh 60-min — family total caps the cumulative spend', async () => {
    // Each rebase burns 1800s (30 min). Attempt 1 fails infra (rebase
    // throws on the SECOND call, after the first attempt's loop has
    // already burned budget). Attempt 2 has only the remainder. The
    // budget guard at the top of the retry loop sees the family total
    // and trips immediately.
    //
    // Setup: budget = 3600s (60 min). Attempt 1's rebase succeeds once,
    // burning 1800s, then steps fail green-but-not-approved → fix
    // dispatch → second rebase pass throws (infra_error). At that
    // point parent's active_seconds_consumed = 1800. The retry attempt
    // starts with a fresh runId; if it had a fresh budget it would
    // happily burn another 3600s. With the family-shared cap, the next
    // rebase pass (which would burn 1800s, total 3600s) starts but the
    // top-of-loop guard checks isBudgetExhausted(retryRunId, 3600)
    // which sums parent+retry; after the retry's rebase the family
    // total is 3600 and the guard trips.
    //
    // To make the assertion crisp: we mock rebase to ALWAYS throw
    // (infra_error). Attempt 1: budget burn during the throw is zero
    // (the rebase throws before billing). Both attempts terminate
    // immediately with container_unavailable, BUT we then check the
    // family-budget reading:
    //   - parent active_seconds_consumed: 0
    //   - retry active_seconds_consumed: 0
    //   - family total: 0
    // The budget guard doesn't trip because nothing was consumed.
    //
    // For the inherited-budget assertion, we instead pre-seed the
    // original row with active_seconds_consumed at the cap. The retry
    // path's top-of-loop budget guard should then trip on the FIRST
    // rebase pass — before even calling rebase — because the family
    // total already crosses the cap.
    //
    // We achieve this by: spawnSession is the infra failure on attempt
    // 1, but BEFORE returning null the spawnSession mock writes the
    // parent's active_seconds_consumed to 3600. On the retry the
    // top-of-loop guard sees parent=3600 + retry=0 = 3600 vs cap 3600
    // → exhausted → returns timed_out terminal IMMEDIATELY without
    // burning any further work.
    //
    // We assert: the retry terminates as timed_out (CI-class), not
    // infra_error. The family budget caps the retry's reach.

    const cardNoSession = { ...fakeCard, session_id: null } as KanbanCardRow;
    let spawnCallCount = 0;
    const spawnSession = vi.fn(async ({ card: _c, project: _p }) => {
      void _c;
      void _p;
      spawnCallCount += 1;
      if (spawnCallCount === 1) {
        // First spawn: pre-burn the parent's budget so the retry will
        // trip the top-of-loop guard immediately, then return null
        // (worktree_create_failed → infra retry path).
        const rows = Array.from(stmts.rows.values());
        const original = rows[0];
        if (original) {
          original.active_seconds_consumed = 3600; // exactly at cap
        }
        return null;
      }
      // Second spawn (on retry): also returns null → another
      // worktree_create_failed.
      return null;
    });

    const { deps, stmts } = makeDeps({
      spawnSession: spawnSession as never,
      budgetSeconds: 3600, // 60 min
    });
    const result = await runFinalize(
      deps,
      baseOpts({ card: cardNoSession, sessionId: null, worktreePath: null }),
    );
    // The retry's session-resolution layer (still null) hits the same
    // worktree_create_failed terminal. The family budget was at the cap
    // BEFORE the retry even started; the guard inside driveAttempt's
    // main loop would have tripped on the next iteration, but the
    // worktree_create_failed surface happens BEFORE the loop. We assert
    // the family budget is respected: both rows together should not
    // consume more than the cap.
    expect(result.kind).toBe('failed');
    const rows = Array.from(stmts.rows.values());
    expect(rows).toHaveLength(2);
    const parent = rows.find((r) => !r.retry_of_run_id)!;
    const retry = rows.find((r) => r.retry_of_run_id)!;
    // Parent was pre-seeded at the cap; the retry's own bill is 0.
    expect(parent.active_seconds_consumed).toBe(3600);
    expect(retry.active_seconds_consumed).toBe(0);
    // Sum is exactly the cap; retry did NOT get a fresh 60 min.
    const familyTotal =
      (parent.active_seconds_consumed ?? 0) + (retry.active_seconds_consumed ?? 0);
    expect(familyTotal).toBe(3600);
    expect(familyTotal).not.toBeGreaterThan(3600);
  });

  it('does NOT trip the budget on the retry when the parent burned it via an infra failure', async () => {
    // Hardening (#4): the original fails infra inside the main loop (rebase
    // throws AFTER consuming the ENTIRE budget). Previously the retry's
    // top-of-loop budget guard tripped immediately (family total ≥ cap) and
    // surfaced `timed_out` — a reclaim masquerading as a CI timeout. Now the
    // parent's infra-wasted time is non-billable, so the family total resets
    // to ~0 for the retry: the retry MUST actually enter its rebase (call 2)
    // instead of being pre-empted, and the outcome is the genuine infra
    // terminal (cap pinned to 1 here), NOT a timeout.
    let rebaseCallCount = 0;
    const rebase = vi.fn(async (depArg: { stmts: OrchestratorDeps['stmts'] }) => {
      rebaseCallCount += 1;
      if (rebaseCallCount === 1) {
        // Original attempt: consume the entire budget, then throw infra.
        depArg.stmts.updateFinalizeRunActiveSeconds.run(3600, 'run-1');
        throw new Error('worktree wedged');
      }
      // Retry attempt: reached because the forgiven budget did not pre-empt
      // it. Throw infra again so the (cap-1) family terminates deterministically.
      throw new Error('worktree wedged again');
    });

    const { deps, stmts } = makeDeps({
      runRebasePhase: rebase as never,
      budgetSeconds: 3600,
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      // The forgiven budget means the retry is NOT timed out — it runs and
      // surfaces the genuine infra terminal.
      expect(result.status).toBe('infra_error');
      expect(result.failureReason).toBe('container_unavailable');
    }
    // Proof the guard did NOT pre-empt the retry: rebase ran a SECOND time.
    expect(rebaseCallCount).toBe(2);
    // Parent kept its (forgiven) seconds on its own row; the retry's own
    // bill is 0. The family total the guard sees for the retry excludes the
    // parent → no spurious timeout.
    const rows = Array.from(stmts.rows.values());
    const parent = rows.find((r) => !r.retry_of_run_id)!;
    const retry = rows.find((r) => r.retry_of_run_id)!;
    expect(parent.active_seconds_consumed).toBe(3600);
    expect(retry.active_seconds_consumed).toBe(0);
  });
});

describe('runFinalize — §10 retry inherits resolved session + worktree from parent', () => {
  it('spawnSession ran on attempt 1 → retry uses the same sessionId, does NOT re-spawn', async () => {
    // Attempt 1: card has no session_id; spawnSession succeeds, then
    // the rebase phase throws (infra) BEFORE any further session work.
    // Attempt 2: should inherit the spawned session/worktree and NOT
    // re-fire spawnSession — the worktree belongs to the session.
    const cardNoSession = { ...fakeCard, session_id: null } as KanbanCardRow;
    const spawnSession = vi
      .fn()
      .mockResolvedValueOnce({ sessionId: 'spawned-sess', worktreePath: '/tmp/spawned-wt' })
      .mockResolvedValue(null); // would NULL if called a second time
    const rebase = vi.fn().mockRejectedValue(new Error('worktree wedged'));
    const { deps } = makeDeps({
      spawnSession: spawnSession as never,
      runRebasePhase: rebase as never,
    });
    const result = await runFinalize(
      deps,
      baseOpts({ card: cardNoSession, sessionId: null, worktreePath: null }),
    );
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('infra_error');
      expect(result.failureReason).toBe('container_unavailable');
    }
    // spawnSession called exactly ONCE — the retry inherited the
    // original's resolved session.
    expect(spawnSession).toHaveBeenCalledTimes(1);
    // Rebase called twice — the retry actually ran the state machine.
    expect(rebase).toHaveBeenCalledTimes(2);
  });
});

describe('runFinalize — §10 retry broadcasts and lifecycle', () => {
  it('emits TWO finalize_run_created events (one per run row)', async () => {
    const rebase = vi.fn().mockRejectedValue(new Error('worktree wedged'));
    const { deps, broadcast } = makeDeps({ runRebasePhase: rebase as never });
    await runFinalize(deps, baseOpts());
    const createdEvents = broadcast.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.type === 'finalize_run_created');
    expect(createdEvents).toHaveLength(2);
  });

  it('emits TWO finalize_run_completed events on double-infra terminal', async () => {
    const rebase = vi.fn().mockRejectedValue(new Error('worktree wedged'));
    const { deps, broadcast } = makeDeps({ runRebasePhase: rebase as never });
    await runFinalize(deps, baseOpts());
    const completedEvents = broadcast.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.type === 'finalize_run_completed');
    expect(completedEvents).toHaveLength(2);
    for (const e of completedEvents) {
      expect(e.status).toBe('infra_error');
      expect(e.failure_reason).toBe('container_unavailable');
    }
  });
});

describe('runFinalize — §10 double-reclaim survival (generation cap > 1)', () => {
  // The headline hardening: with the generation cap raised above 1, a run that
  // loses its driving agent to back-to-back Spot reclaims (each surfacing as
  // `container_unavailable`) RECOVERS instead of terminating green code as
  // infra_error. These would have failed under the historical single-retry cap.
  it('recovers on the 3rd attempt when the first two fail infra (cap=2)', async () => {
    process.env.FINALIZE_MAX_INFRA_RETRY_GENERATIONS = '2';
    let rebaseCalls = 0;
    const rebase = vi.fn(async () => {
      rebaseCalls += 1;
      if (rebaseCalls <= 2) throw new Error('agent reclaimed'); // container_unavailable ×2
      return REBASE_OK;
    });
    const { deps, stmts } = makeDeps({ runRebasePhase: rebase as never });
    const result = await runFinalize(deps, baseOpts());
    // Two reclaims survived → the third attempt completes the pipeline.
    expect(result.kind).toBe('ready_to_push');
    expect(rebaseCalls).toBe(3);
    // Three rows: original + 2 retries, chained generation 0 → 1 → 2.
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(3);
    const rows = Array.from(stmts.rows.values());
    expect(rows).toHaveLength(3);
    const gen0 = rows.find((r) => !r.retry_of_run_id)!;
    const gen1 = rows.find((r) => r.retry_of_run_id === gen0.id)!;
    const gen2 = rows.find((r) => r.retry_of_run_id === gen1.id)!;
    expect(gen0).toBeDefined();
    expect(gen1).toBeDefined();
    expect(gen2).toBeDefined();
  });

  it('keeps every infra retry row live to the stuck-run reaper while it is being driven', async () => {
    // A retry row opened inside runFinalize must read as live. Otherwise the
    // reaper fails it as orphaned once its steps wait on runner capacity, while
    // the orchestrator keeps running and holding the session worktree lock.
    process.env.FINALIZE_MAX_INFRA_RETRY_GENERATIONS = '2';
    let rebaseCalls = 0;
    const liveDuringAttempt: Array<Record<string, boolean>> = [];
    const { deps, stmts } = makeDeps({
      runRebasePhase: vi.fn(async () => {
        rebaseCalls += 1;
        const rows = Array.from(stmts.rows.values());
        // Kickoff registers only the first row id, as trigger-run does.
        if (rebaseCalls === 1) registerFinalizeRunAbort(rows[0]!.id, () => {});
        liveDuringAttempt.push(
          Object.fromEntries(rows.map((r) => [r.id, isFinalizeRunLive(r.id)])),
        );
        if (rebaseCalls <= 2) throw new Error('agent reclaimed');
        return REBASE_OK;
      }) as never,
    });
    try {
      const result = await runFinalize(deps, baseOpts());
      expect(result.kind).toBe('ready_to_push');
      const rows = Array.from(stmts.rows.values());
      const gen0 = rows.find((r) => !r.retry_of_run_id)!;
      const gen1 = rows.find((r) => r.retry_of_run_id === gen0.id)!;
      const gen2 = rows.find((r) => r.retry_of_run_id === gen1.id)!;
      expect(liveDuringAttempt[1]![gen1.id]).toBe(true);
      expect(liveDuringAttempt[2]![gen2.id]).toBe(true);
      // Kickoff's settle-time unregister of the first id clears the whole chain.
      unregisterFinalizeRunAbort(gen0.id);
      expect([gen0, gen1, gen2].map((r) => isFinalizeRunLive(r.id))).toEqual([false, false, false]);
    } finally {
      __clearFinalizeRunAbortRegistry();
    }
  });

  it('still terminates infra_error if EVERY attempt up to the cap fails (cap=2 → 3 attempts)', async () => {
    process.env.FINALIZE_MAX_INFRA_RETRY_GENERATIONS = '2';
    const rebase = vi.fn().mockRejectedValue(new Error('agent reclaimed'));
    const { deps, stmts } = makeDeps({ runRebasePhase: rebase as never });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('infra_error');
      expect(result.failureReason).toBe('container_unavailable');
    }
    // original + 2 retries = exactly 3 attempts at cap 2 (no runaway).
    expect(rebase).toHaveBeenCalledTimes(3);
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(3);
  });

  it('finalizes the LAST attempt even when the env cap exceeds the loop backstop (no dropped terminal)', async () => {
    // Regression for the review finding: the loop previously had a FIXED bound
    // of 8 and finalized each attempt on the NEXT iteration's top, so with an
    // env cap > 8 the last-opened retry was driven but never had its terminal
    // metrics / infra message run. The backstop is now DERIVED from the live
    // cap, and the backstop routes through the terminal path — so every run,
    // including the highest generation, is finalized.
    process.env.FINALIZE_MAX_INFRA_RETRY_GENERATIONS = '10';
    const rebase = vi.fn().mockRejectedValue(new Error('agent reclaimed'));
    const { deps, stmts, broadcast } = makeDeps({ runRebasePhase: rebase as never });
    const result = await runFinalize(deps, baseOpts());

    // The genuine infra terminal is surfaced — NOT a raw, unfinalized attempt.
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('infra_error');
      expect(result.failureReason).toBe('container_unavailable');
    }

    // cap 10 → original + 10 retries = 11 attempts, all driven, all infra.
    expect(rebase).toHaveBeenCalledTimes(11);
    expect(Array.from(stmts.rows.values())).toHaveLength(11);

    // EVERY run row is finalized — a finalize_run_completed per attempt,
    // including the highest generation. Under the old fixed-8 bound the runs
    // past generation 8 would be driven but never finalized (< 11 events).
    const completedEvents = broadcast.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((e) => e.type === 'finalize_run_completed');
    expect(completedEvents).toHaveLength(11);

    // The terminal infra session message fires exactly once, for the final run.
    const terminalMsgs = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => {
        const raw = c[7] as string | null;
        try {
          return raw
            ? (JSON.parse(raw) as { kind?: string }).kind === 'finalize_infra_terminal'
            : false;
        } catch {
          return false;
        }
      },
    );
    expect(terminalMsgs).toHaveLength(1);
  });

  // The reclaim-detection follow-up is now wired: a runner lost to an EC2 Spot
  // reclaim surfaces `spot_reclaimed` from the step phase (step-runner lifts the
  // fleet reaper's marker), the orchestrator honours it, and it earns the
  // generous reclaim generation cap rather than the conservative infra cap.
  const STEP_INFRA_SPOT: StepRunResult = {
    status: 'infra_error',
    stepResults: [],
    activeSecondsBilled: 0,
    failureReason: 'spot_reclaimed',
    infraErrorDetail: '[spot_reclaimed] runner agent lost after an EC2 Spot interruption notice',
  };

  it('a spot_reclaimed step terminal earns the generous reclaim cap (recovers past the generic cap)', async () => {
    // Generic infra cap = 1 (would give up after 2 attempts); reclaim cap = 3.
    // The step phase reports `spot_reclaimed` three times then succeeds. If the
    // reclaim were mis-classified as `container_unavailable` (the pre-fix bug),
    // the generic cap of 1 would terminate it after 2 attempts. Recovery on the
    // 4th attempt proves the reclaim cap was applied — the regression guard.
    process.env.FINALIZE_MAX_INFRA_RETRY_GENERATIONS = '1';
    process.env.FINALIZE_MAX_RECLAIM_RETRY_GENERATIONS = '3';
    let calls = 0;
    const steps = vi.fn(async () => {
      calls += 1;
      return calls <= 3 ? STEP_INFRA_SPOT : STEPS_OK;
    });
    const { deps, stmts } = makeDeps({ runJobPhase: steps as never });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    expect(calls).toBe(4); // original + 3 reclaim retries
    expect(stmts.stmts.insertFinalizeRun.run).toHaveBeenCalledTimes(4);
  });

  it('a spot_reclaimed retry at the same commit carries over the jobs that passed', async () => {
    const steps = vi.fn().mockResolvedValueOnce(STEP_INFRA_SPOT).mockResolvedValueOnce(STEPS_OK);
    const { deps, stmts } = makeDeps({ runJobPhase: steps as never });
    (stmts.stmts.listFinalizeRunJobsForRun as unknown as { all: () => unknown }).all = () => [
      { job_id: 'checks', matrix_key: '', state: 'passed' },
    ];
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    expect(steps).toHaveBeenCalledTimes(2);
    const first = steps.mock.calls[0][1] as { runId: string; carryOver?: unknown };
    const second = steps.mock.calls[1][1] as {
      runId: string;
      carryOver?: { fromRunId: string; instances: Set<string> };
    };
    expect(first.carryOver).toBeUndefined();
    expect(second.carryOver?.fromRunId).toBe(first.runId);
    expect([...(second.carryOver?.instances ?? [])]).toEqual([jobInstanceKey('checks', '')]);
  });

  it('a retry that carries over a job which had only passed on a rerun stays held back', async () => {
    const steps = vi.fn().mockResolvedValueOnce(STEP_INFRA_SPOT).mockResolvedValueOnce(STEPS_OK);
    const { deps, stmts } = makeDeps({ runJobPhase: steps as never });
    Object.assign(stmts.stmts.listFinalizeRunJobsForRun, {
      all: () => [{ job_id: 'checks', matrix_key: '', state: 'passed' }],
    });
    const attempt = (round: number, state: string) => ({
      ...{ job_id: 'checks', matrix_key: '', round, state, head_sha: 'deadbeefcafebabe' },
    });
    Object.assign(stmts.stmts.listFinalizeRunJobAttemptsForRun, {
      all: (runId: string) =>
        runId === 'run-1' ? [attempt(1, 'failed'), attempt(2, 'passed')] : [attempt(1, 'passed')],
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    const gates = vi.mocked(stmts.stmts.setFinalizeRunFlakeRecoveredJobs.run).mock.calls;
    expect(JSON.parse(String(gates.at(-1)![0])).status).toBe('flake_recovered');
  });

  it('terminates as spot_reclaimed (not container_unavailable) when reclaim retries are exhausted', async () => {
    process.env.FINALIZE_MAX_RECLAIM_RETRY_GENERATIONS = '2';
    const steps = vi.fn(async () => STEP_INFRA_SPOT);
    const { deps, stmts } = makeDeps({ runJobPhase: steps as never });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.status).toBe('infra_error');
      expect(result.failureReason).toBe('spot_reclaimed');
    }
    expect(steps).toHaveBeenCalledTimes(3); // original + 2 reclaim retries
    const rows = Array.from(stmts.rows.values());
    expect(rows).toHaveLength(3);
    const retry = rows.find((r) => r.retry_of_run_id)!;
    expect(retry.failure_reason).toBe('spot_reclaimed');
  });
});

// §14 metric emission contract

/**
 * Pull every `insertFinalizeMetric.run` call as a structured row so
 * tests can assert on the metric name + labels without re-parsing JSON
 * on every line.
 */
function readMetricCalls(stmts: ReturnType<typeof makeStmts>): Array<{
  projectId: string;
  name: string;
  labels: Record<string, unknown>;
  value: number;
  runId: string | null;
}> {
  const fn = stmts.stmts.insertFinalizeMetric.run as unknown as ReturnType<typeof vi.fn>;
  const events = fn.mock.calls.map((c) => ({
    projectId: c[0] as string,
    name: c[1] as string,
    labels: JSON.parse(c[2] as string) as Record<string, unknown>,
    value: c[3] as number,
    runId: c[4] as string | null,
  }));
  const outcomes = stmts.stmts.upsertFinalizeOutcome.run as unknown as ReturnType<typeof vi.fn>;
  return events.concat(
    outcomes.mock.calls.map(([args]) => ({
      projectId: args.projectId,
      name: 'finalize_run_completed',
      labels: { status: stmts.rows.get(args.runId)?.status, trigger_source: args.triggerSource },
      value: 1,
      runId: args.runId,
    })),
  );
}

describe('__test.statusFromOutcome', () => {
  it('maps each outcome kind to the §14 status label', () => {
    const map = __test.statusFromOutcome;
    expect(map({ kind: 'pushed', runId: 'r', prUrl: 'u' })).toBe('pushed');
    expect(map({ kind: 'cancelled', runId: 'r' })).toBe('cancelled');
    expect(map({ kind: 'stalled', runId: 'r' })).toBe('stalled_no_response');
    expect(map({ kind: 'failed', runId: 'r', status: 'infra_error', failureReason: 'x' })).toBe(
      'infra_error',
    );
    expect(map({ kind: 'failed', runId: 'r', status: 'timed_out', failureReason: 't' })).toBe(
      'timed_out',
    );
  });

  it('returns undefined for the `reused` short-circuit so terminal metrics suppress', () => {
    expect(
      __test.statusFromOutcome({ kind: 'reused', runId: 'r', status: 'pushed' }),
    ).toBeUndefined();
  });
});

describe('runFinalize — §14 metric emission', () => {
  it('records a failed fix round on its own run summary', async () => {
    const { deps, stmts } = makeDeps({
      runReviewerDispatch: fakeRunReview({ ...REVIEW_OK, verdict: 'changes_requested' }),
      dispatchFixMessage: fakeDispatchFix({
        outcome: 'spawn_failed',
        messageId: 'fix',
        activeSecondsBilled: 0,
      }),
    });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('failed');
    expect(stmts.stmts.upsertFinalizeOutcome.run).toHaveBeenCalledExactlyOnceWith({
      projectId: 'proj-1',
      runId: result.runId,
      triggerSource: 'ui_button',
      observedAt: 1_700_000_000_000,
      fixRoundCount: 1,
    });
  });

  it('emits started + every terminal metric on a single-attempt ready_to_push run', async () => {
    const { deps, stmts } = makeDeps();
    await runFinalize(deps, baseOpts());
    expect(stmts.stmts.upsertFinalizeOutcome.run).toHaveBeenCalledWith(
      expect.objectContaining({ fixRoundCount: 0 }),
    );
    const rows = readMetricCalls(stmts);
    const names = rows.map((r) => r.name);
    // One started, one completed, one active_seconds, one wall_seconds,
    // one fix_dispatch_count (single attempt = family terminal).
    expect(names.filter((n) => n === 'finalize_run_started')).toHaveLength(1);
    expect(names.filter((n) => n === 'finalize_run_completed')).toHaveLength(1);
    expect(names.filter((n) => n === 'finalize_run_active_seconds')).toHaveLength(1);
    expect(names.filter((n) => n === 'finalize_run_wall_seconds')).toHaveLength(1);
    expect(names.filter((n) => n === 'finalize_fix_dispatch_count')).toHaveLength(1);
    const completed = rows.find((r) => r.name === 'finalize_run_completed');
    expect(completed?.labels).toMatchObject({
      status: 'ready_to_push',
      trigger_source: 'ui_button',
    });
    const started = rows.find((r) => r.name === 'finalize_run_started');
    expect(started?.labels).toMatchObject({ trigger_source: 'ui_button' });
  });

  it('emits one reviewer-verdict row per loop iteration with attempt_index', async () => {
    const { deps, stmts } = makeDeps();
    await runFinalize(deps, baseOpts());
    const verdicts = readMetricCalls(stmts).filter((r) => r.name === 'finalize_reviewer_verdict');
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0].labels).toMatchObject({ verdict: 'approved', attempt_index: 1 });
  });

  it('emits no metrics on the `reused` short-circuit (idempotent re-trigger)', async () => {
    // First call seeds the row; second call short-circuits as `reused`.
    const { deps, stmts } = makeDeps();
    await runFinalize(deps, baseOpts());
    const fn = stmts.stmts.insertFinalizeMetric.run as unknown as ReturnType<typeof vi.fn>;
    const callsBefore = fn.mock.calls.length;
    const second = await runFinalize(deps, baseOpts());
    expect(second.kind).toBe('reused');
    // Zero additional metric rows: started suppressed by the early
    // `reused` return, terminal suppressed by `statusFromOutcome` → undefined.
    expect(fn.mock.calls.length).toBe(callsBefore);
    expect(stmts.stmts.upsertFinalizeOutcome.run).toHaveBeenCalledTimes(1);
  });

  it('keeps per-run fix counts separate across infra retries', async () => {
    const rebase = vi
      .fn()
      .mockResolvedValueOnce(REBASE_OK)
      .mockRejectedValueOnce(new Error('runner lost'))
      .mockResolvedValue(REBASE_OK);
    const review = vi
      .fn()
      .mockResolvedValueOnce({ ...REVIEW_OK, verdict: 'changes_requested' })
      .mockResolvedValue(REVIEW_OK);
    const { deps, stmts } = makeDeps({ runRebasePhase: rebase, runReviewerDispatch: review });
    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');
    const write = stmts.stmts.upsertFinalizeOutcome.run as unknown as ReturnType<typeof vi.fn>;
    expect(write.mock.calls.map(([args]) => args.fixRoundCount)).toEqual([1, 0]);
    expect(new Set(write.mock.calls.map(([args]) => args.runId)).size).toBe(2);
    expect(
      readMetricCalls(stmts).find((r) => r.name === 'finalize_fix_dispatch_count')?.value,
    ).toBe(1);
  });

  it('keeps started/completed symmetric across an infra-retried family', async () => {
    // First rebase attempt throws → `container_unavailable` (infra) →
    // §10 triggers the one auto-retry. Second attempt also throws so
    // the retry terminates `infra_error` too. We're not asserting the
    // retry succeeds; we're asserting metric symmetry.
    const rebase = vi
      .fn()
      .mockRejectedValueOnce(new Error('first wedge'))
      .mockRejectedValueOnce(new Error('second wedge'));
    const { deps, stmts } = makeDeps({ runRebasePhase: rebase as never });
    await runFinalize(deps, baseOpts());
    const rows = readMetricCalls(stmts);
    const counts = (name: string) => rows.filter((r) => r.name === name).length;
    // One started + one completed per attempt = 2 of each.
    expect(counts('finalize_run_started')).toBe(2);
    expect(counts('finalize_run_completed')).toBe(2);
    expect(counts('finalize_run_active_seconds')).toBe(2);
    expect(counts('finalize_run_wall_seconds')).toBe(2);
    // fix_dispatch_count fires ONCE per family (cumulative counter,
    // sealed only at the FINAL terminal — attempt 2).
    expect(counts('finalize_fix_dispatch_count')).toBe(1);
  });
});

// §3 decision trace
// Regression for the "Finalize is acting funny and there's no way to see
// which branch the state machine took" report (session fcc171ca). The
// orchestrator emits one structured `[finalize-trace]` line per phase
// decision so the implementation→test→review→push path is reconstructable
// from PM2 logs without a debugger.

/** Pull the `event=` token out of a `[finalize-trace] ...` line. */
function traceEvents(log: ReturnType<typeof vi.fn>): string[] {
  return log.mock.calls
    .map((c) => String(c[0]))
    .filter((line) => line.startsWith('[finalize-trace] '))
    .map((line) => {
      const m = line.match(/\bevent=(\S+)/);
      return m ? m[1] : '';
    })
    .filter(Boolean);
}

describe('finalizeTraceEnabled', () => {
  const original = process.env.FINALIZE_TRACE;
  afterEach(() => {
    if (original === undefined) delete process.env.FINALIZE_TRACE;
    else process.env.FINALIZE_TRACE = original;
  });

  it('defaults ON when the env var is unset', () => {
    delete process.env.FINALIZE_TRACE;
    expect(__test.finalizeTraceEnabled()).toBe(true);
  });

  it('treats off / 0 / false (any case, padded) as disabled', () => {
    for (const v of ['off', '0', 'false', 'OFF', ' Off ', 'False']) {
      process.env.FINALIZE_TRACE = v;
      expect(__test.finalizeTraceEnabled()).toBe(false);
    }
  });

  it('treats any other value as enabled', () => {
    for (const v of ['on', '1', 'true', 'yes', '']) {
      process.env.FINALIZE_TRACE = v;
      expect(__test.finalizeTraceEnabled()).toBe(true);
    }
  });
});

describe('formatTraceFields', () => {
  it('renders key=value, dropping null/undefined and JSON-encoding non-strings', () => {
    const line = __test.formatTraceFields({
      event: 'rebase',
      run: 'run-1',
      round: 2,
      ok: true,
      head: 'deadbeef',
      missing: null,
      absent: undefined,
    });
    expect(line).toBe('event=rebase run=run-1 round=2 ok=true head=deadbeef');
  });

  it('quotes string values that contain whitespace so they stay one field', () => {
    // A failedStep like `npm run test` must not spill into the next field.
    const line = __test.formatTraceFields({
      event: 'checks',
      failedStep: 'npm run test',
      decision: 'fix_dispatch',
    });
    expect(line).toBe('event=checks failedStep="npm run test" decision=fix_dispatch');
    // A quote-aware tokenizer sees exactly three `key=value` fields — the
    // spaces inside the quoted value did not open new fields.
    const fields = line.match(/\w+=(?:"(?:[^"\\]|\\.)*"|[^\s]*)/g);
    expect(fields).toEqual(['event=checks', 'failedStep="npm run test"', 'decision=fix_dispatch']);
  });

  it('escapes newlines, quotes, equals, and backslashes in string values', () => {
    expect(__test.formatTraceFields({ reason: 'line1\nline2' })).toBe('reason="line1\\nline2"');
    expect(__test.formatTraceFields({ name: 'a=b' })).toBe('name="a=b"');
    expect(__test.formatTraceFields({ name: 'say "hi"' })).toBe('name="say \\"hi\\""');
    expect(__test.formatTraceFields({ path: 'a\\b' })).toBe('path="a\\\\b"');
    // An empty string is quoted rather than rendering a bare `key=`.
    expect(__test.formatTraceFields({ empty: '' })).toBe('empty=""');
  });
});

describe('runFinalize — decision trace', () => {
  const original = process.env.FINALIZE_TRACE;
  afterEach(() => {
    if (original === undefined) delete process.env.FINALIZE_TRACE;
    else process.env.FINALIZE_TRACE = original;
  });

  it('emits one trace line per phase decision across a happy-path run', async () => {
    delete process.env.FINALIZE_TRACE;
    const log = vi.fn();
    const { deps } = makeDeps({ log });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');

    const events = traceEvents(log);
    // The full implementation→test→review→push path is reconstructable.
    expect(events).toContain('attempt_start');
    expect(events).toContain('loop_enter');
    expect(events).toContain('rebase');
    expect(events).toContain('ci_parsed');
    expect(events).toContain('reviewer');
    expect(events).toContain('checks');
    expect(events).toContain('combined_gate');
    expect(events).toContain('push_gate');
    expect(events).toContain('ready_to_push');

    // Every trace line carries the run id and mode for log correlation.
    const traceLines = log.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.startsWith('[finalize-trace] '));
    expect(traceLines.length).toBeGreaterThan(0);
    for (const line of traceLines) {
      expect(line).toMatch(/\brun=run-1\b/);
      expect(line).toMatch(/\bmode=full\b/);
    }

    // The combined gate records the actual decision it took.
    const gateLine = traceLines.find((l) => l.includes('event=combined_gate'));
    expect(gateLine).toMatch(/stepsGreen=true/);
    expect(gateLine).toMatch(/reviewerApproved=true/);
    expect(gateLine).toMatch(/decision=push_gate/);
  });

  it('emits nothing when FINALIZE_TRACE=off', async () => {
    process.env.FINALIZE_TRACE = 'off';
    const log = vi.fn();
    const { deps } = makeDeps({ log });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');

    const traceLines = log.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.startsWith('[finalize-trace] '));
    expect(traceLines).toHaveLength(0);
  });

  it('traces the reviewer-changes-requested → fix-dispatch branch', async () => {
    delete process.env.FINALIZE_TRACE;
    const log = vi.fn();
    // First review pass requests changes, second approves; fix dispatch
    // ends the turn so the loop re-enters.
    const review = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'success',
        verdict: 'changes_requested',
        threadCount: 1,
        activeSecondsBilled: 5,
      } satisfies ReviewerDispatchOutcome)
      .mockResolvedValueOnce({
        kind: 'success',
        verdict: 'approved',
        threadCount: 0,
        activeSecondsBilled: 5,
      } satisfies ReviewerDispatchOutcome);
    // Fix dispatch lands a commit → HEAD advances on iteration 2 so the
    // no-progress guard does not short-circuit the second review pass.
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('sha-pre-fix')
      .mockResolvedValueOnce('sha-post-fix')
      .mockResolvedValueOnce('sha-post-fix');
    const { deps } = makeDeps({
      runReviewerDispatch: review as never,
      resolveHeadSha: resolveHead,
      log,
    });

    const result = await runFinalize(deps, baseOpts());
    expect(result.kind).toBe('ready_to_push');

    const events = traceEvents(log);
    expect(events).toContain('fix_dispatch');
    // Two loop iterations means two combined_gate decisions.
    expect(events.filter((e) => e === 'combined_gate').length).toBeGreaterThanOrEqual(2);

    const fixLines = log.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('event=fix_dispatch'));
    expect(fixLines.some((l) => l.includes('phase=dispatching'))).toBe(true);
    expect(fixLines.some((l) => l.includes('phase=settled'))).toBe(true);
  });
});

// A CI step that hits its time limit (a hung Cypress shard, a leftover dev
// server) used to park the run on the first occurrence, so an Auto Merge
// session sat idle until a human re-triggered Finalize. The run now hands the
// timeout to the session agent to investigate and re-runs the checks once.
describe('runFinalize — step timeout retry', () => {
  const TIMED_OUT: StepRunResult = {
    status: 'timeout',
    stepResults: [],
    activeSecondsBilled: 5,
    failedStep: {
      index: 3,
      name: 'component / Component tests (shard 3/6)',
      run: 'npm run test:component',
      exitCode: 124,
      timeout: { limitMs: 3_600_000, elapsedMs: 3_603_800 },
      outputTail: ['Running: field-crew-training-page.comp (92 of 109)'],
    },
  };
  const GREEN: StepRunResult = { status: 'success', stepResults: [], activeSecondsBilled: 5 };

  const timeoutMessages = (stmts: ReturnType<typeof makeDeps>['stmts']) =>
    (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls.filter((c) => {
      try {
        return JSON.parse((c[7] as string) ?? 'null')?.kind === 'finalize_timeout_dispatch';
      } catch {
        return false;
      }
    });

  let prevSameSha: string | undefined;
  beforeEach(() => {
    // Prove the timeout rerun does not borrow the flaky same-SHA rerun budget.
    prevSameSha = process.env.FINALIZE_MAX_SAME_SHA_RERUNS;
    process.env.FINALIZE_MAX_SAME_SHA_RERUNS = '0';
    process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES = '0';
  });
  afterEach(() => {
    if (prevSameSha === undefined) delete process.env.FINALIZE_MAX_SAME_SHA_RERUNS;
    else process.env.FINALIZE_MAX_SAME_SHA_RERUNS = prevSameSha;
    delete process.env.FINALIZE_MAX_NO_PROGRESS_NUDGES;
    delete process.env.FINALIZE_MAX_STEP_TIMEOUT_RETRIES;
  });

  it('dispatches an investigation turn and re-runs checks instead of parking', async () => {
    const runSteps = vi
      .fn()
      .mockResolvedValueOnce(TIMED_OUT)
      .mockResolvedValue(GREEN) as unknown as NonNullable<OrchestratorDeps['runJobPhase']>;
    const { deps, stmts } = makeDeps({
      runJobPhase: runSteps,
      resolveHeadSha: vi.fn<(...args: unknown[]) => Promise<string>>().mockResolvedValue('same'),
      budgetSeconds: 999_999_999,
    });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('ready_to_push');
    expect(runSteps).toHaveBeenCalledTimes(2);
    const dispatches = (deps.dispatchFixMessage as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0][1].trigger.stepTimedOut).toEqual({
      limitMs: 3_600_000,
      elapsedMs: 3_603_800,
    });
    expect(dispatches[0][1].trigger.failedStep.name).toBe(
      'component / Component tests (shard 3/6)',
    );
    expect(timeoutMessages(stmts)).toHaveLength(0);
  });

  it('parks the run when the retry times out again', async () => {
    const runSteps = fakeRunSteps(TIMED_OUT);
    const { deps, stmts } = makeDeps({
      runJobPhase: runSteps,
      resolveHeadSha: vi.fn<(...args: unknown[]) => Promise<string>>().mockResolvedValue('same'),
      budgetSeconds: 999_999_999,
    });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') expect(result.status).toBe('timed_out');
    expect(runSteps).toHaveBeenCalledTimes(2);
    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(1);
    expect(timeoutMessages(stmts)).toHaveLength(1);
  });

  it('FINALIZE_MAX_STEP_TIMEOUT_RETRIES=0 parks on the first timeout', async () => {
    process.env.FINALIZE_MAX_STEP_TIMEOUT_RETRIES = '0';
    const runSteps = fakeRunSteps(TIMED_OUT);
    const { deps } = makeDeps({ runJobPhase: runSteps, budgetSeconds: 999_999_999 });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') expect(result.status).toBe('timed_out');
    expect(runSteps).toHaveBeenCalledTimes(1);
    expect(deps.dispatchFixMessage).not.toHaveBeenCalled();
  });
});

describe('runFinalize — base drift policy', () => {
  const STALE = {
    kind: 'stale' as const,
    cause: 'registry' as const,
    overlap: ['docs/list.yaml'],
    basePaths: ['docs/list.yaml'],
    branchPaths: ['docs/list.yaml'],
    detail: 'base moved base1 → base2',
  };

  async function driftOnce() {
    const drift = await import('./base-drift.js');
    vi.mocked(drift.inspectBaseDrift)
      .mockResolvedValueOnce(STALE)
      .mockResolvedValue({ kind: 'clear', reason: 'no_drift', detail: 'still at base2' });
    // Round 1 sits on base1; the rebase of round 2 lands on base2.
    vi.mocked(drift.resolveBaseSha).mockResolvedValueOnce('base1').mockResolvedValue('base2');
    vi.mocked(judgeCarryOver).mockResolvedValue({
      kind: 'judged',
      action: { kind: 'rerun_fast', keeps: (jobId) => jobId === 'e2e', detail: '' },
    });
  }

  afterEach(async () => {
    const drift = await import('./base-drift.js');
    vi.mocked(drift.inspectBaseDrift).mockReset();
    vi.mocked(drift.resolveBaseSha).mockReset();
    const actual = await vi.importActual<typeof import('./base-drift.js')>('./base-drift.js');
    vi.mocked(drift.inspectBaseDrift).mockImplementation(actual.inspectBaseDrift);
    vi.mocked(drift.resolveBaseSha).mockImplementation(actual.resolveBaseSha);
    const carry =
      await vi.importActual<typeof import('./drift-carry-over.js')>('./drift-carry-over.js');
    vi.mocked(judgeCarryOver).mockReset().mockImplementation(carry.judgeCarryOver);
  });

  function timelineMetas(stmts: ReturnType<typeof makeDeps>['stmts']) {
    return (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => JSON.parse(call[7] as string) as Record<string, unknown>,
    );
  }

  function passedJobs(stmts: ReturnType<typeof makeDeps>['stmts']) {
    (stmts.stmts.listFinalizeRunJobsForRun.all as ReturnType<typeof vi.fn>).mockReturnValue([
      { run_id: 'run-1', job_id: 'build', matrix_key: '', state: 'passed', exit_code: 0 },
      { run_id: 'run-1', job_id: 'e2e', matrix_key: 'shard-1', state: 'passed', exit_code: 0 },
      { run_id: 'run-1', job_id: 'e2e', matrix_key: 'shard-2', state: 'passed', exit_code: 0 },
    ]);
  }

  it('passes the resolved base to the job phase so steps get FINALIZE_BASE_SHA', async () => {
    const drift = await import('./base-drift.js');
    vi.mocked(drift.resolveBaseSha).mockResolvedValue('base1');
    const steps = vi.fn().mockResolvedValue(STEPS_OK) as unknown as NonNullable<
      OrchestratorDeps['runJobPhase']
    >;
    const { deps } = makeDeps({ runJobPhase: steps });

    await runFinalize(deps, baseOpts({ mode: 'full' }));

    expect(steps).toHaveBeenCalled();
    expect((steps as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1].baseSha).toBe('base1');
  });

  it('full (default) re-runs every job after a collision', async () => {
    await driftOnce();
    vi.mocked(judgeCarryOver).mockResolvedValue({ kind: 'nothing', fastFallbackNote: null });
    const steps = vi.fn().mockResolvedValue(STEPS_OK) as unknown as NonNullable<
      OrchestratorDeps['runJobPhase']
    >;
    const { deps, stmts } = makeDeps({ runJobPhase: steps });
    passedJobs(stmts);

    const result = await runFinalize(deps, baseOpts({ mode: 'full' }));

    expect(result.kind).toBe('ready_to_push');
    expect(steps).toHaveBeenCalledTimes(2);
    const round2 = (steps as unknown as ReturnType<typeof vi.fn>).mock.calls[1][1];
    expect(round2.reuseInstances).toBeUndefined();
  });

  it('fast keeps the listed jobs from the previous round and re-runs the rest', async () => {
    await driftOnce();
    const steps = vi.fn().mockResolvedValue(STEPS_OK) as unknown as NonNullable<
      OrchestratorDeps['runJobPhase']
    >;
    const { deps, stmts } = makeDeps({ runJobPhase: steps });
    passedJobs(stmts);

    const result = await runFinalize(
      deps,
      baseOpts({
        mode: 'full',
        project: { ...fakeProject, baseDrift: { mode: 'fast' } },
      }),
    );

    expect(result.kind).toBe('ready_to_push');
    expect(deps.runRebasePhase).toHaveBeenCalledTimes(2);
    expect(steps).toHaveBeenCalledTimes(2);
    const calls = (steps as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][1].reuseInstances).toBeUndefined();
    expect([...calls[1][1].reuseInstances].sort()).toEqual([
      jobInstanceKey('e2e', 'shard-1'),
      jobInstanceKey('e2e', 'shard-2'),
    ]);

    // Written without reuse (the round's ci config is not parsed yet), then
    // rewritten in place once the reuse is confirmed.
    const rebaseMsgs = timelineMetas(stmts).filter((m) => m.kind === 'finalize_rebase_result');
    expect(rebaseMsgs[1].reloopReason).toBe('base_branch_moved');
    expect(rebaseMsgs[1].reusedJobs).toBeNull();
    const updates = (stmts.stmts.updateMessageContentAndMetadata.run as ReturnType<typeof vi.fn>)
      .mock.calls;
    expect(updates).toHaveLength(1);
    expect(String(updates[0][0])).toContain('keeping the earlier passing result for e2e');
    expect(JSON.parse(String(updates[0][1]))).toMatchObject({
      kind: 'finalize_rebase_result',
      round: 2,
      reloopReason: 'base_branch_moved',
      reusedJobs: ['e2e'],
    });
  });

  it('drops reuse and reports none when the rebase changed the ci config', async () => {
    await driftOnce();
    const steps = vi.fn().mockResolvedValue(STEPS_OK) as unknown as NonNullable<
      OrchestratorDeps['runJobPhase']
    >;
    const changedCi = {
      ...CI_OK,
      config: { ...CI_OK.config, timeoutMinutes: 30 as const },
    } as unknown as typeof CI_OK;
    const loadCi = vi
      .fn()
      .mockResolvedValueOnce(CI_OK)
      .mockResolvedValue(changedCi) as unknown as NonNullable<
      OrchestratorDeps['loadCiConfigFromFile']
    >;
    const { deps, stmts } = makeDeps({ runJobPhase: steps, loadCiConfigFromFile: loadCi });
    passedJobs(stmts);

    const result = await runFinalize(
      deps,
      baseOpts({
        mode: 'full',
        project: { ...fakeProject, baseDrift: { mode: 'fast' } },
      }),
    );

    expect(result.kind).toBe('ready_to_push');
    const calls = (steps as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][1].reuseInstances).toBeUndefined();
    // The round's rebase message is rewritten to say why the kept jobs ran again.
    const rewrites = (stmts.stmts.updateMessageContentAndMetadata.run as ReturnType<typeof vi.fn>)
      .mock.calls;
    expect(rewrites).toHaveLength(1);
    expect(JSON.parse(String(rewrites[0][1]))).toMatchObject({
      reusedJobs: null,
      fullRerunNote: 'Fast mode re-ran every job: the CI config changed since the previous round.',
    });
    const rebaseMsgs = timelineMetas(stmts).filter((m) => m.kind === 'finalize_rebase_result');
    expect(rebaseMsgs.every((m) => m.reusedJobs === null)).toBe(true);
  });

  it('off pushes over overlapping drift without another round', async () => {
    await driftOnce();
    const steps = vi.fn().mockResolvedValue(STEPS_OK) as unknown as NonNullable<
      OrchestratorDeps['runJobPhase']
    >;
    const { deps, stmts } = makeDeps({ runJobPhase: steps });
    passedJobs(stmts);

    const result = await runFinalize(
      deps,
      baseOpts({ mode: 'full', project: { ...fakeProject, baseDrift: { mode: 'off' } } }),
    );

    expect(result.kind).toBe('ready_to_push');
    expect(steps).toHaveBeenCalledTimes(1);
    expect(deps.runRebasePhase).toHaveBeenCalledTimes(1);
  });
});

describe('runFinalize: approved runs landing together', () => {
  const JOBS = ['checks', 'registries', 'big'];
  const CI: CiConfigParseResult = {
    ok: true,
    config: {
      ...CI_OK.config,
      jobs: Object.fromEntries(JOBS.map((id) => [id, CI_OK.config.jobs.checks])),
    },
  } as CiConfigParseResult;
  const PROJECT = { ...fakeProject, baseDrift: { mode: 'fast' } } as Project;
  const FAILED: StepRunResult = {
    status: 'failure',
    stepResults: [],
    activeSecondsBilled: 1,
    failedStep: { index: 0, name: 'test', run: 'npm test', exitCode: 1, outputTail: ['red'] },
  };
  const list = (...ids: string[]): string => ids.map((id) => `- id: ${id}\n`).join('');
  const rows = (over: Record<number, string> = {}): string =>
    Array.from({ length: 60 }, (_, i) => `${over[i] ?? `line ${i}`}\n`).join('');

  let root: string;
  /** Sessions in the order they landed on main. */
  let landed: string[];

  const gitIn = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    }).trim();

  /** Merges the session's HEAD into main, as merging its PR does. */
  function land(dir: string): void {
    const seed = path.join(root, 'seed');
    if (dir !== seed) {
      gitIn(seed, 'fetch', '-q', dir, 'HEAD');
      gitIn(seed, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
    }
    gitIn(path.join(root, 'origin.git'), 'fetch', '-q', seed, 'HEAD:main');
  }

  function commit(dir: string, files: Record<string, string>): void {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    }
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-qm', 'change');
  }

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'landing-'));
    landed = [];
    gitIn(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
    gitIn(root, 'clone', '-q', 'origin.git', 'seed');
    gitIn(path.join(root, 'seed'), 'checkout', '-qB', 'main');
    commit(path.join(root, 'seed'), {
      'docs/list.yaml': list('first'),
      'server/db.ts': rows(),
      '.agent-hub/base-drift.yaml':
        'version: 1\nregistries:\n' +
        '  - { path: docs/list.yaml, jobs: [registries], merge: additive }\n',
    });
    land(path.join(root, 'seed'));
    // Stands in for the automatic push and merge.
    setReadyToPushAutomationHook(async (sessionId) => {
      await new Promise((r) => setTimeout(r, 20));
      land(path.join(root, sessionId));
      landed.push(sessionId);
    });
  });

  afterEach(() => {
    setReadyToPushAutomationHook(null);
    __resetLandingTurnsForTests();
    rmSync(root, { recursive: true, force: true });
  });

  /** First checks of every session finish together, once `count` of them run. */
  function together(count: number): () => Promise<void> {
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    return () => {
      arrived += 1;
      if (arrived === count) open();
      return gate;
    };
  }

  function session(
    id: string,
    files: Record<string, string>,
    ready: () => Promise<void>,
    over: {
      checks?: (round: number, dir: string) => StepRunResult;
      beforeRebase?: (round: number) => void;
      onRebase?: (dir: string, round: number) => void;
      fix?: (dir: string, message: string) => Promise<void>;
      level?: string;
      /** Instead of the shared CI config, by load. */
      loadCi?: OrchestratorDeps['loadCiConfigFromFile'];
      /** With dynamic selection, the instances of a round that run. */
      selects?: string[];
      /** The project's base-drift mode. */
      mode?: 'full' | 'fast';
      /** A parked run of this session the run goes on from. */
      parked?: Record<string, unknown>;
      beginQa?: OrchestratorDeps['beginQa'];
      /** Job rows as they stand, instead of every job having passed. */
      jobRows?: () => Array<{ job_id: string; matrix_key: string; state: string }>;
    } = {},
  ) {
    const dir = path.join(root, id);
    // Depth 1, as session worktrees are cloned.
    gitIn(root, 'clone', '-q', '--depth', '1', `file://${root}/origin.git`, id);
    gitIn(dir, 'config', 'user.name', 't');
    gitIn(dir, 'config', 'user.email', 't@t');
    commit(dir, files);
    const review = vi.fn().mockResolvedValue(REVIEW_OK);
    /** Jobs each checks round ran. */
    const ran: string[][] = [];
    let rebases = 0;
    let ids = 0;
    const { deps, stmts } = makeDeps({
      newId: () => `${id}-${++ids}`,
      resolveHeadSha: async () => gitIn(dir, 'rev-parse', 'HEAD'),
      runRebasePhase: async (rebaseDeps, opts) => {
        rebases += 1;
        over.beforeRebase?.(rebases);
        const outcome = await runRebasePhase(rebaseDeps, opts);
        over.onRebase?.(dir, rebases);
        return outcome;
      },
      loadCiConfigFromFile: over.loadCi ?? fakeRunCi(CI),
      ...(over.beginQa ? { beginQa: over.beginQa } : {}),
      ...(over.selects
        ? {
            resolveTestSelection: async () => ({
              ...{ mode: 'dynamic' as const, forcedFullReason: null, inventorySha: 'inv' },
              instances: JOBS.map((jobId) => ({
                ...{ jobId, matrixKey: '', selected: over.selects!.includes(jobId) },
                ...{ sources: [], files: [], reasons: [] },
              })),
            }),
          }
        : {}),
      runReviewerDispatch: review as never,
      runJobPhase: (async (
        _deps: unknown,
        opts: {
          reuseInstances?: Set<string>;
          carryOver?: { instances: Set<string> };
          notSelectedInstances?: Set<string>;
        },
      ) => {
        const out = [
          ...(opts.reuseInstances ?? []),
          ...(opts.carryOver?.instances ?? []),
          ...(opts.notSelectedInstances ?? []),
        ];
        ran.push(JOBS.filter((job) => !out.includes(jobInstanceKey(job, ''))));
        if (ran.length === 1) await ready();
        const result = over.checks?.(ran.length, dir) ?? STEPS_OK;
        const copied = [...(opts.carryOver?.instances ?? [])];
        return copied.length > 0 ? { ...result, carriedOverInstances: copied } : result;
      }) as never,
      dispatchFixMessage: (async (_deps: unknown, opts: { trigger: FixDispatchTrigger }) => {
        await over.fix?.(dir, composeDispatchBody(opts.trigger));
        return FIX_TURN_ENDED;
      }) as never,
    });
    const waitDetails: string[] = [];
    Object.assign(stmts.stmts, {
      updateFinalizeRunPhaseDetail: {
        run: (detail: string | null) => waitDetails.push(detail ?? ''),
      },
      getSession: { get: () => ({ id, finalize_automation: over.level ?? 'merge' }) },
      listFinalizeRunJobsForRun: {
        all: () =>
          over.jobRows?.() ??
          JOBS.map((job_id) => {
            const ranOnce = !over.selects || over.selects.includes(job_id);
            return { job_id, matrix_key: '', state: ranOnce ? 'passed' : 'not_selected' };
          }),
      },
    });
    if (over.parked) {
      const own = stmts.stmts.getFinalizeRun.get.bind(stmts.stmts.getFinalizeRun);
      stmts.stmts.getFinalizeRun.get = ((runId: string) =>
        runId === 'parked' ? { id: runId, ...over.parked } : own(runId)) as never;
    }
    const run = () =>
      runFinalize(
        deps,
        baseOpts({
          ...{ mode: 'full', sessionId: id, branch: id, worktreePath: dir },
          project: {
            ...PROJECT,
            baseDrift: { mode: over.mode ?? 'fast' },
            ...(over.selects ? { testSelection: { mode: 'dynamic' } } : {}),
          } as Project,
          ...(over.parked
            ? { continueRunId: 'parked', headSha: over.parked.validated_head_sha as string }
            : {}),
        }),
      );
    return { run, review, ran, stmts, waitDetails, dir };
  }

  const mainFile = (file: string): string =>
    gitIn(path.join(root, 'origin.git'), 'show', `main:${file}`);

  /** Resolves once `count` sessions landed. */
  const afterLandings = (count: number) => () =>
    vi.waitFor(() => expect(landed).toHaveLength(count), { timeout: 10_000 });

  it('lands runs that share a folder and a file at once, each on its first round', async () => {
    const ready = together(3);
    const all = [10, 30, 50].map((line, i) =>
      session(
        `s${i + 1}`,
        { 'server/db.ts': rows({ [line]: `change ${i + 1}` }), [`server/new${i}.ts`]: 'new\n' },
        ready,
      ),
    );
    await Promise.all(all.map((s) => s.run()));
    await afterLandings(3)();

    for (const s of all) {
      expect(s.ran).toEqual([JOBS]);
      expect(s.review).toHaveBeenCalledTimes(1);
    }
    for (const n of [1, 2, 3]) expect(mainFile('server/db.ts')).toContain(`change ${n}`);
  });

  it('merges registry entries by itself, re-running only their check and keeping the approval', async () => {
    const s1 = session('s1', { 'docs/list.yaml': list('first', 'one') }, async () => {});
    const s2 = session('s2', { 'docs/list.yaml': list('first', 'two') }, afterLandings(1));
    await Promise.all([s1.run(), s2.run()]);
    await afterLandings(2)();

    expect(s1.ran).toEqual([JOBS]);
    expect(s2.ran).toEqual([JOBS, ['registries']]);
    expect(s2.review).toHaveBeenCalledTimes(1);
    expect(`${mainFile('docs/list.yaml')}\n`).toBe(list('first', 'one', 'two'));

    const said = (
      s2.stmts.stmts.updateMessageContentAndMetadata.run as ReturnType<typeof vi.fn>
    ).mock.calls.map((c) => String(c[0]));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('keeping the earlier passing result for big, checks');
    expect(said[0]).toContain('keeping the approval');
  });

  it('does not wait behind an import conflict the rebase resolves, but does behind a real one', async () => {
    const source = (name: string, body: string) =>
      `import { ${name} } from './${name}';\nimport { z } from './z';\n\n${body}\n`;
    mainGains({ 'server/i.ts': "import { z } from './z';\n\nrun();\n" });
    // Holds its turn for as long as the test wants.
    const holder = path.join(root, 'holder');
    gitIn(root, 'clone', '-q', '--depth', '1', `file://${root}/origin.git`, 'holder');
    const baseSha = gitIn(holder, 'rev-parse', 'HEAD');
    commit(holder, { 'server/i.ts': source('a', 'run(1);') });
    await takeLandingTurn({
      scope: '/proj-1/main',
      runId: 'holder',
      change: {
        ...{ worktreePath: holder, baseSha, paths: ['server/i.ts'] },
        headSha: gitIn(holder, 'rev-parse', 'HEAD'),
      },
      collides: async () => true,
    });

    const real = session('s1', { 'server/i.ts': source('b', 'run(2);') }, async () => {});
    const imports = session('s2', { 'server/i.ts': source('b', 'run();') }, async () => {});
    const waiting = real.run();
    await imports.run();
    await afterLandings(1)();
    expect(landed).toEqual(['s2']);
    expect(imports.waitDetails).toEqual([]);
    await vi.waitFor(() => expect(real.waitDetails[0]).toContain('"runsAhead":1'));
    releaseLandingTurn('holder');
    await waiting;
    // Before the next test: its sessions reuse these names.
    await afterLandings(2)();
  });

  it('resolves an import conflict by itself after the other run landed, and re-runs everything', async () => {
    mainGains({ 'server/i.ts': "import { z } from './z';\n\nrun();\n" });
    const added = (name: string) =>
      `import { ${name} } from './${name}';\nimport { z } from './z';\n\nrun();\n`;
    const s1 = session('s1', { 'server/i.ts': added('a') }, async () => {});
    const s2 = session('s2', { 'server/i.ts': added('b') }, afterLandings(1));
    await Promise.all([s1.run(), s2.run()]);
    await afterLandings(2)();
    expect(s2.ran).toEqual([JOBS, JOBS]);
    expect(s2.review).toHaveBeenCalledTimes(2);
    expect(mainFile('server/i.ts')).toMatch(/\{ a \}[\s\S]*\{ b \}[\s\S]*\{ z \}/);
  });

  /** Main gains `files` on top of what it has. */
  function mainGains(files: Record<string, string>): void {
    commit(path.join(root, 'seed'), files);
    land(path.join(root, 'seed'));
  }

  // Both start from drift that, on its own, re-runs only the registry check.
  it('re-runs everything when the branch itself changed during the rebase', async () => {
    const s = session('s1', { 'docs/list.yaml': list('first', 'one') }, async () => {}, {
      onRebase: (dir, round) => {
        if (round === 2) commit(dir, { 'a/extra.ts': 'late' });
      },
      checks: (round) => {
        if (round === 1) mainGains({ 'docs/list.yaml': list('first', 'theirs') });
        return STEPS_OK;
      },
    });
    await s.run();
    // Before the next test: its sessions reuse these names.
    await afterLandings(1)();
    expect(s.ran).toEqual([JOBS, JOBS]);
    expect(s.review).toHaveBeenCalledTimes(2);
  });

  it('re-runs everything when main gains a sibling migration before the rebase', async () => {
    const mine = { 'docs/list.yaml': list('first', 'one'), 'app/migrations/2_mine.py': 'mine' };
    const s = session('s1', mine, async () => {}, {
      beforeRebase: (round) => {
        if (round === 2) mainGains({ 'app/migrations/2_theirs.py': 'theirs' });
      },
      checks: (round) => {
        if (round === 1) mainGains({ 'docs/list.yaml': list('first', 'theirs') });
        return STEPS_OK;
      },
    });
    await s.run();
    await afterLandings(1)();
    expect(s.ran).toEqual([JOBS, JOBS]);
    expect(s.review).toHaveBeenCalledTimes(2);
  });

  describe('after a commit that adds test data', () => {
    const RULES = 'version: 1\npaths: [seed/**]\njobs: [registries]\n';
    const SHORT = ['registries'];
    const configure = (rules = RULES, more: Record<string, string> = {}): void =>
      mainGains({ '.agent-hub/test-data.yaml': rules, 'seed/old.ts': 'old\n', ...more });
    /** What the reviewer was given besides the whole branch, per review. */
    const reviewed = (s: ReturnType<typeof session>) =>
      s.review.mock.calls.map(
        ([, opts]) =>
          (opts as { sinceApproval?: { changedFiles: string[]; unifiedDiff: string } })
            .sinceApproval ?? null,
      );
    /** Lands `files` on the branch while the first checks run. */
    const adding = (files: Record<string, string>, also: () => void = () => {}) => ({
      checks: (round: number, dir: string) => {
        if (round === 1) {
          commit(dir, files);
          also();
        }
        return STEPS_OK;
      },
    });
    const finish = async (s: ReturnType<typeof session>): Promise<void> => {
      await s.run();
      await afterLandings(1)();
    };

    it('re-runs only the named jobs and reviews only that commit', async () => {
      configure();
      const s = session(
        's1',
        { 'server/a.ts': 'a\n' },
        async () => {},
        adding({ 'seed/new.ts': 'new\n' }),
      );
      await finish(s);
      expect(s.ran).toEqual([JOBS, SHORT]);
      const [first, second] = reviewed(s);
      expect(first).toBeNull();
      expect(second!.changedFiles).toEqual(['seed/new.ts']);
      expect(second!.unifiedDiff).not.toContain('server/a.ts');
      const said = vi
        .mocked(s.stmts.stmts.updateMessageContentAndMetadata.run)
        .mock.calls.map((c) => String(c[0]));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('only test data was added');
      expect(said[0]).toContain('keeping the earlier passing result for big, checks');
      expect(mainFile('seed/new.ts')).toBe('new');
    });

    it.each([
      ['another file too', { 'seed/new.ts': 'new\n', 'server/b.ts': 'b\n' }],
      ['the setting itself', { '.agent-hub/test-data.yaml': `# more\n${RULES}` }],
    ])('runs everything when the commit changes %s', async (_name, files) => {
      configure(RULES.replace('[seed/**]', "['seed/**', '.agent-hub/**']"));
      const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, adding(files));
      await finish(s);
      expect(s.ran).toEqual([JOBS, JOBS]);
      expect(reviewed(s)).toEqual([null, null]);
    });

    it('runs everything in a project without the setting', async () => {
      const s = session(
        's1',
        { 'server/a.ts': 'a\n' },
        async () => {},
        adding({ 'seed/new.ts': 'new\n' }),
      );
      await finish(s);
      expect(s.ran).toEqual([JOBS, JOBS]);
      expect(reviewed(s)).toEqual([null, null]);
    });

    it.each(['jobs: [registries, typo]', 'jobs: []'])('ignores a setting with %s', async (jobs) => {
      configure(RULES.replace('jobs: [registries]', jobs));
      const s = session(
        's1',
        { 'server/a.ts': 'a\n' },
        async () => {},
        adding({ 'seed/new.ts': 'new\n' }),
      );
      await finish(s);
      expect(s.ran).toEqual([JOBS, JOBS]);
    });

    it.each(['full', 'fast'] as const)(
      'keeps results after main moved too, without reviewing what main gained, in %s mode',
      async (mode) => {
        configure();
        const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, {
          ...adding({ 'seed/new.ts': 'new\n' }, () => mainGains({ 'server/theirs.ts': 'x\n' })),
          mode,
        });
        await finish(s);
        expect(s.ran).toEqual([JOBS, SHORT]);
        expect(reviewed(s)[1]!.changedFiles).toEqual(['seed/new.ts']);
        expect(gitIn(s.dir, 'show', 'HEAD:server/theirs.ts')).toBe('x');
      },
    );

    it('also runs the clean-merge jobs when main moved', async () => {
      configure(RULES, {
        '.agent-hub/base-drift.yaml': 'version: 1\nclean_merge_jobs: [checks]\n',
      });
      const s = session(
        's1',
        { 'server/a.ts': 'a\n' },
        async () => {},
        adding({ 'seed/new.ts': 'new\n' }, () => mainGains({ 'server/theirs.ts': 'x\n' })),
      );
      await finish(s);
      expect(s.ran).toEqual([JOBS, ['checks', 'registries']]);
    });

    it('runs everything when main moved into a conflict the rebase resolved', async () => {
      const source = (name: string) =>
        `import { ${name} } from './${name}';\nimport { z } from './z';\n\nrun();\n`;
      configure(RULES, { 'server/i.ts': "import { z } from './z';\n\nrun();\n" });
      const s = session(
        's1',
        { 'server/i.ts': source('a') },
        async () => {},
        adding({ 'seed/new.ts': 'new\n' }, () => mainGains({ 'server/i.ts': source('b') })),
      );
      await finish(s);
      expect(s.ran).toEqual([JOBS, JOBS]);
    });

    it('runs every shard of a job again when one of them had not passed', async () => {
      configure();
      const shard = (matrix_key: string, state: string) => ({ job_id: 'big', matrix_key, state });
      const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, {
        ...adding({ 'seed/new.ts': 'new\n' }),
        jobRows: () => [
          { job_id: 'checks', matrix_key: '', state: 'passed' },
          { job_id: 'registries', matrix_key: '', state: 'passed' },
          shard('', 'passed'),
          shard('2', 'failed'),
        ],
      });
      await finish(s);
      expect(s.ran).toEqual([JOBS, ['registries', 'big']]);
    });

    it('asks for the data QA cases lack while the checks run, and tests the commit that adds it', async () => {
      configure();
      const events: string[] = [];
      let answer!: (request: unknown) => void;
      const request = {
        headSha: 'abc',
        cases: [
          {
            number: 1,
            title: 'Old orders are listed',
            steps: '1. Open /orders',
            missingData: 'An order from 2020',
          },
        ],
        source: { kind: 'seed_command', command: 'npm run seed', cwd: null, agentMaySet: false },
        projectId: 'p',
      };
      const passed = { outcome: { status: 'passed' }, persisted: true, withholdsAutomation: false };
      let rounds = 0;
      let committed!: () => void;
      const dataCommitted = new Promise<void>((r) => (committed = r));
      const s = session('s1', { 'server/a.ts': 'a\n' }, () => dataCommitted, {
        beginQa: () =>
          ({
            mode: 'required',
            stageFor: () => ({
              startRound: () => {
                rounds += 1;
              },
              missingData: () =>
                rounds === 1
                  ? new Promise((r) => {
                      answer = r;
                      setTimeout(() => answer(request), 5);
                    })
                  : Promise.resolve(null),
              finishRound: async () => {
                events.push(`tested in round ${rounds}`);
                return passed;
              },
              endRound: async () => null,
              describeRound: () => null,
              planFix: () => ({ kind: 'none' }),
              recordDisputes: () => 0,
            }),
          }) as never,
        checks: (round) => {
          events.push(`checks ${round} done`);
          return STEPS_OK;
        },
        fix: async (dir, message) => {
          expect(message).toContain('An order from 2020');
          commit(dir, { 'seed/new.ts': 'an order from 2020\n' });
          events.push('data committed');
          committed();
        },
      });
      await finish(s);
      expect(events).toEqual([
        'data committed',
        'checks 1 done',
        'checks 2 done',
        'tested in round 2',
      ]);
      expect(s.ran).toEqual([JOBS, SHORT]);
    });
  });

  describe('when main gained changes that merge cleanly', () => {
    const JOB_LIST = 'server/jobs.txt';
    const RULE = 'server/jobs.test.txt';
    const SHORT = ['registries'];
    const names = (dir: string, file: string): string[] => {
      const at = path.join(dir, file);
      return existsSync(at) ? readFileSync(at, 'utf8').split('\n').filter(Boolean) : [];
    };
    /** The rule, once a change adds it: every job in the list is classified. */
    const everyJobClassified = (_round: number, dir: string): StepRunResult => {
      const classified = names(dir, RULE);
      const missing = names(dir, JOB_LIST).filter((job) => !classified.includes(job));
      if (classified.length === 0 || missing.length === 0) return STEPS_OK;
      const outputTail = missing.map((job) => `AssertionError: ${job}: expected undefined`);
      return { ...FAILED, failedStep: { ...FAILED.failedStep!, outputTail } };
    };
    const declare = (jobs = 'clean_merge_jobs: [registries]\n'): void =>
      mainGains({
        '.agent-hub/base-drift.yaml': `version: 1\n${jobs}`,
        [JOB_LIST]: 'session-pollers\npreview-reaper\n',
      });

    it('stops a rule that a newly landed entry breaks, before the push, and names that change', async () => {
      declare();
      const entry = session(
        's1',
        { [JOB_LIST]: 'spend-ledger-backfill\nsession-pollers\npreview-reaper\n' },
        async () => {},
        { checks: everyJobClassified },
      );
      gitIn(entry.dir, 'commit', '--amend', '-qm', 'Record earlier spend (#2166)');
      const messages: string[] = [];
      const rule = session(
        's2',
        { [RULE]: 'session-pollers\npreview-reaper\n' },
        async () => {
          await afterLandings(1)();
          mainGains({ 'docs/other.md': 'unrelated\n' });
        },
        {
          checks: everyJobClassified,
          fix: async (dir, message) => {
            messages.push(message);
            expect(landed).toEqual(['s1']);
            commit(dir, { [RULE]: 'session-pollers\npreview-reaper\nspend-ledger-backfill\n' });
          },
        },
      );
      await Promise.all([entry.run(), rule.run()]);
      await afterLandings(2)();

      expect(rule.ran).toEqual([JOBS, SHORT, JOBS]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain('It clashes with this newly landed change:');
      expect(messages[0]).toMatch(
        /- "Record earlier spend \(#2166\)" \([0-9a-f]{9}\): the failure names spend-ledger-backfill/,
      );
      expect(messages[0]).not.toContain('docs/other.md');
      expect(mainFile(RULE)).toContain('spend-ledger-backfill');
    });

    it.each(['full', 'fast'] as const)(
      'pushes an unrelated change after only the short jobs, in %s mode',
      async (mode) => {
        declare();
        const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, {
          checks: (round) => {
            if (round === 1) mainGains({ 'server/b.ts': 'b\n' });
            return STEPS_OK;
          },
          mode,
        });
        await s.run();
        await afterLandings(1)();
        expect(s.ran).toEqual([JOBS, SHORT]);
        expect(s.review).toHaveBeenCalledTimes(1);
        // What was checked is what landed: the branch sits on the new main.
        expect(gitIn(s.dir, 'show', 'HEAD:server/b.ts')).toBe('b');
      },
    );

    /** A session whose rule breaks on the entry main gains while its checks run. */
    const clashing = (over: Parameters<typeof session>[3]) => {
      declare();
      const messages: string[] = [];
      const s = session('s1', { [RULE]: 'session-pollers\npreview-reaper\n' }, async () => {}, {
        checks: (round, dir) => {
          if (round === 1) {
            mainGains({ [JOB_LIST]: 'new-landed-job\nsession-pollers\npreview-reaper\n' });
            return STEPS_OK;
          }
          return everyJobClassified(round, dir);
        },
        fix: async (dir, message) => {
          messages.push(message);
          expect(landed).toEqual([]);
          commit(dir, { [RULE]: 'session-pollers\npreview-reaper\nnew-landed-job\n' });
        },
        ...over,
      });
      return { ...s, messages };
    };

    it('stops the clash when main also changed other jobs, without running those', async () => {
      if (!CI.ok) throw new Error('fixture');
      const { jobs } = CI.config;
      const changed = {
        ok: true,
        // No result can be kept: the layout and the shared settings moved.
        config: { ...CI.config, timeoutMinutes: 30, jobs: { extra: jobs.big, ...jobs } },
      } as CiConfigParseResult;
      const loadCi = vi.fn().mockResolvedValueOnce(CI).mockResolvedValue(changed);
      const s = clashing({ loadCi: loadCi as never });
      await s.run();
      await afterLandings(1)();
      expect(s.ran).toEqual([JOBS, SHORT, JOBS]);
      expect(s.messages[0]).toContain('the failure names new-landed-job');
    });

    it.each([
      ['nothing', []],
      ['only another job', ['checks']],
    ])('runs the short jobs when test selection had picked %s', async (_name, selects) => {
      const s = clashing({ selects });
      await s.run();
      await afterLandings(1)();
      expect(s.ran.slice(0, 2)).toEqual([selects, SHORT]);
      expect(s.messages).toHaveLength(1);
    });

    it('pushes without another round when no jobs are declared', async () => {
      declare('');
      const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, {
        checks: (round) => {
          if (round === 1) mainGains({ 'server/b.ts': 'b\n' });
          return STEPS_OK;
        },
      });
      await s.run();
      await afterLandings(1)();
      expect(s.ran).toEqual([JOBS]);
    });

    it('stops chasing a main that moves during every check', async () => {
      declare();
      const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, {
        checks: (round) => {
          mainGains({ [`server/b${round}.ts`]: 'b\n' });
          return STEPS_OK;
        },
      });
      await s.run();
      await afterLandings(1)();
      expect(s.ran).toEqual([JOBS, SHORT, SHORT]);
      expect(s.review).toHaveBeenCalledTimes(1);
    });

    it('lands three clean runs that finish together without a queue or a second full round', async () => {
      declare();
      const ready = together(3);
      const all = [1, 2, 3].map((n) => session(`s${n}`, { [`server/n${n}.ts`]: `${n}\n` }, ready));
      await Promise.all(all.map((s) => s.run()));
      await afterLandings(3)();
      for (const s of all) {
        expect(s.ran[0]).toEqual(JOBS);
        expect(s.ran.slice(1).every((round) => round.join() === SHORT.join())).toBe(true);
        expect(s.ran.length).toBeLessThanOrEqual(3);
        expect(s.review).toHaveBeenCalledTimes(1);
        expect(s.waitDetails).toEqual([]);
      }
    });

    it('takes up the short round again after a lost runner', async () => {
      declare();
      const LOST: StepRunResult = {
        ...{ status: 'infra_error', stepResults: [], activeSecondsBilled: 0 },
        failureReason: 'spot_reclaimed',
      };
      const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, {
        checks: (round) => {
          if (round === 1) mainGains({ 'server/b.ts': 'b\n' });
          return round === 2 ? LOST : STEPS_OK;
        },
      });
      await s.run();
      await afterLandings(1)();
      expect(s.ran).toEqual([JOBS, SHORT, SHORT]);
      expect(s.review).toHaveBeenCalledTimes(1);
    });

    describe('keeps a recovered flake on record when the short round loses its runner', () => {
      const LOST: StepRunResult = {
        ...{ status: 'infra_error', stepResults: [], activeSecondsBilled: 0 },
        failureReason: 'spot_reclaimed',
      };
      const recovered = [{ jobId: 'big', matrixKey: '', failureCount: 1 }];
      afterEach(() => {
        delete process.env.FINALIZE_RETRY_RECOVERY_BLOCKS_PUSH;
      });

      it.each([
        ['in a later round', FAILED, STEPS_OK, false],
        [
          'on a retry within the round',
          null,
          { ...STEPS_OK, flakeRecoveredInstances: recovered },
          true,
        ],
      ] as const)('%s', async (_name, first, passed, strict) => {
        if (strict) process.env.FINALIZE_RETRY_RECOVERY_BLOCKS_PUSH = '1';
        declare();
        const outcomes = [...(first ? [first] : []), passed, LOST];
        const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, {
          checks: (round) => {
            if (outcomes[round - 1] === passed) mainGains({ 'server/b.ts': 'b\n' });
            return (outcomes[round - 1] as StepRunResult | undefined) ?? STEPS_OK;
          },
        });
        // What each run's rounds recorded; a retry's copied jobs only read as passed.
        const attempt = (round: number, state: string) => ({
          ...{ job_id: 'big', matrix_key: '', round, state },
          head_sha: 'same',
        });
        const own = first ? [attempt(1, 'failed'), attempt(2, 'passed')] : [attempt(1, 'passed')];
        const runIds: string[] = [];
        vi.mocked(s.stmts.stmts.listFinalizeRunJobAttemptsForRun.all).mockImplementation(((
          runId: string,
        ) => {
          runIds.push(runId);
          const original = vi.mocked(s.stmts.stmts.insertFinalizeRun.run).mock.calls[0][0];
          return runId === original ? own : [attempt(1, 'passed')];
        }) as never);

        expect((await s.run()).kind).toBe('ready_to_push');
        expect(s.ran.slice(-2)).toEqual([SHORT, SHORT]);
        expect(new Set(runIds).size).toBe(2);
        const gates = vi.mocked(s.stmts.stmts.setFinalizeRunFlakeRecoveredJobs.run).mock.calls;
        expect(JSON.parse(String(gates.at(-1)![0]))).toMatchObject({
          status: 'flake_recovered',
          jobs: [{ jobId: 'big' }],
        });
        expect(landed).toEqual([]);
      });
    });

    it('goes on from a parked run with only the short jobs', async () => {
      declare();
      const parked: Record<string, unknown> = {
        status: 'ready_to_push',
        mode: 'full',
        reviewer_verdict: 'approved',
      };
      const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, { parked });
      s.stmts.stmts.listReviewerThreadsForRun.all = ((id: string) =>
        id === 'parked' ? [{ file_path: 'server/a.ts', body: 'Name this better.' }] : []) as never;
      parked.validated_head_sha = gitIn(s.dir, 'rev-parse', 'HEAD');
      parked.validated_base_sha = gitIn(s.dir, 'rev-parse', 'HEAD^');
      mainGains({ 'server/b.ts': 'b\n' });
      await s.run();
      await afterLandings(1)();
      expect(s.ran).toEqual([SHORT]);
      expect(s.review).not.toHaveBeenCalled();
      const verdicts = vi.mocked(s.stmts.stmts.updateFinalizeRunReviewerVerdict.run).mock.calls;
      expect(verdicts.map((c) => c[0])).toEqual(['approved']);
      // The notes of the review it relies on come along for the pull request.
      const notes = vi.mocked(s.stmts.stmts.insertReviewerThread.run).mock.calls;
      expect(notes.map((c) => c[5])).toEqual(['Name this better.']);
    });

    it('says in the summary of a run that goes on from a parked one where its results come from', async () => {
      declare();
      const parked: Record<string, unknown> = {
        ...{ status: 'ready_to_push', mode: 'full', reviewer_verdict: 'approved' },
      };
      const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, { parked });
      const passedAt = gitIn(s.dir, 'rev-parse', 'HEAD');
      parked.validated_head_sha = passedAt;
      parked.validated_base_sha = gitIn(s.dir, 'rev-parse', 'HEAD^');
      const attempts = JOBS.map((job_id) => ({
        ...{ run_id: 'parked', job_id, matrix_key: '', round: 1, state: 'passed' },
        head_sha: passedAt,
      }));
      vi.mocked(s.stmts.stmts.upsertFinalizeRunJobAttempt.run).mockImplementation(((
        ...[run_id, job_id, matrix_key, round, state, , head_sha]: [
          ...[string, string, string, number, string, unknown, string],
        ]
      ) => {
        attempts.push({ run_id, job_id, matrix_key, round, state, head_sha });
      }) as never);
      s.stmts.stmts.listFinalizeRunJobAttemptsForRun.all = ((id: string) =>
        attempts.filter((a) => a.run_id === id)) as never;
      mainGains({ 'server/b.ts': 'b\n' });
      const outcome = await s.run();
      await afterLandings(1)();

      expect(s.ran).toEqual([SHORT]);
      const head = gitIn(s.dir, 'rev-parse', 'HEAD');
      expect(head).not.toBe(passedAt);
      const { runId } = outcome as { runId: string };
      expect(listKeptResults(s.stmts.stmts as never, runId, head)).toEqual([
        { job: 'checks', headSha: passedAt, instances: 1 },
        { job: 'big', headSha: passedAt, instances: 1 },
      ]);
    });

    it('goes on from a run held back as flaky, and stays held back', async () => {
      declare();
      const parked: Record<string, unknown> = {
        ...{ status: 'ready_to_push', mode: 'full', reviewer_verdict: 'approved' },
        flake_recovered_jobs: JSON.stringify({ status: 'blocked', jobs: [], reason: 'unknown' }),
      };
      const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, { parked });
      parked.validated_head_sha = gitIn(s.dir, 'rev-parse', 'HEAD');
      parked.validated_base_sha = gitIn(s.dir, 'rev-parse', 'HEAD^');
      mainGains({ 'server/b.ts': 'b\n' });
      expect((await s.run()).kind).toBe('ready_to_push');
      expect(s.ran).toEqual([SHORT]);
      const gates = vi.mocked(s.stmts.stmts.setFinalizeRunFlakeRecoveredJobs.run).mock.calls;
      expect(JSON.parse(String(gates.at(-1)![0]))).toMatchObject({ status: 'blocked' });
      expect(landed).toEqual([]);
    });

    it('counts the rounds of the run it goes on from', async () => {
      declare();
      const parked: Record<string, unknown> = {
        ...{ status: 'ready_to_push', mode: 'full', reviewer_verdict: 'approved' },
        ...{ clean_merge_rounds: 1, ended_at: Date.now() },
      };
      const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, {
        parked,
        checks: (round) => {
          mainGains({ [`server/c${round}.ts`]: 'c\n' });
          return STEPS_OK;
        },
      });
      parked.validated_head_sha = gitIn(s.dir, 'rev-parse', 'HEAD');
      parked.validated_base_sha = gitIn(s.dir, 'rev-parse', 'HEAD^');
      mainGains({ 'server/b.ts': 'b\n' });
      await s.run();
      await afterLandings(1)();
      expect(s.ran).toEqual([SHORT]);
    });

    it.each(['full', 'fast'] as const)(
      'prepares what the short jobs need again on the new commit, in %s mode',
      async (mode) => {
        declare();
        if (!CI.ok) throw new Error('fixture');
        const { checks, registries, big } = CI.config.jobs;
        const config = {
          ...CI.config,
          jobs: { checks: { ...checks }, registries: { ...registries, needs: ['checks'] }, big },
        };
        const loadCi = vi.fn().mockResolvedValue({ ok: true, config });
        const s = session('s1', { 'server/a.ts': 'a\n' }, async () => {}, {
          ...{ mode, loadCi: loadCi as never },
          checks: (round) => {
            if (round === 1) mainGains({ 'server/b.ts': 'b\n' });
            return STEPS_OK;
          },
        });
        await s.run();
        await afterLandings(1)();
        expect(s.ran).toEqual([JOBS, ['checks', 'registries']]);
      },
    );
  });

  it('lands runs adding to one migrations folder in turn, with one full re-validation each', async () => {
    const ready = together(3);
    const all = [1, 2, 3].map((n) =>
      session(`s${n}`, { [`app/migrations/2_change${n}.py`]: `${n}` }, ready),
    );
    await Promise.all(all.map((s) => s.run()));
    await afterLandings(3)();

    const inOrder = landed.map((id) => all[Number(id.slice(1)) - 1]);
    expect(inOrder.map((s) => s.ran)).toEqual([[JOBS], [JOBS, JOBS], [JOBS, JOBS]]);
    expect(inOrder.map((s) => s.review.mock.calls.length)).toEqual([1, 2, 2]);
    const ahead = inOrder[2].waitDetails
      .filter((detail) => detail.includes('waiting_for_landing_turn'))
      .map((detail) => (JSON.parse(detail) as { runsAhead: number }).runsAhead);
    expect(ahead).toEqual([2, 1]);
    // One timeline entry for the whole wait, naming the runs ahead by id.
    const entries = (s: (typeof all)[number]) =>
      vi
        .mocked(s.stmts.stmts.addMessage.run)
        .mock.calls.map((call) => JSON.parse((call[7] as string | null) ?? '{}'))
        .filter((meta) => meta.kind === 'finalize_landing_wait');
    expect(inOrder.map((s) => entries(s).length)).toEqual([0, 1, 1]);
    expect(entries(inOrder[2])[0].aheadRunIds).toHaveLength(2);
  });

  it('lets finished runs pass one that needs a fix', async () => {
    // s1 is mid-turn when its re-validation fails; its fix only ends once s2 landed.
    const seed = path.join(root, 'seed');
    let s1Turn!: () => void;
    const s1HasTurn = new Promise<void>((r) => (s1Turn = r));
    const s1 = session('s1', { 'app/migrations/2_one.py': 'one' }, async () => {}, {
      checks: (round) => {
        if (round === 1) {
          commit(seed, { 'app/migrations/2_theirs.py': 'theirs' });
          land(seed);
        }
        if (round === 2) s1Turn();
        return round === 2 ? FAILED : STEPS_OK;
      },
      fix: async (dir) => {
        await vi.waitFor(() => expect(landed).toEqual(['s2']), { timeout: 5_000 });
        commit(dir, { 'server/fix.ts': 'fixed' });
      },
    });
    const s2 = session('s2', { 'app/migrations/2_two.py': 'two' }, () => s1HasTurn);
    await Promise.all([s1.run(), s2.run()]);
    await vi.waitFor(() => expect(landed).toEqual(['s2', 's1']));
  });

  it('does not hold up a run that parks for a person', async () => {
    await takeLandingTurn({
      scope: '/proj-1/main',
      runId: 'other',
      change: { worktreePath: root, baseSha: 'b', headSha: 'h', paths: ['server/db.ts'] },
      collides: async () => true,
    });
    setReadyToPushAutomationHook(null);
    const s = session('s1', { 'server/db.ts': rows({ 10: 'one' }) }, async () => {}, {
      level: 'review',
    });
    expect((await s.run()).kind).toBe('ready_to_push');
  });
});

describe('runFinalize — failures already red on the default branch', () => {
  const FAILED_CHECKS: StepRunResult = {
    status: 'failure',
    stepResults: [],
    activeSecondsBilled: 5,
    failedStep: { index: 0, name: 'test', run: 'npm test', exitCode: 1, outputTail: ['red'] },
  };

  beforeEach(async () => {
    const drift = await import('./base-drift.js');
    vi.mocked(drift.resolveBaseSha).mockResolvedValue('base-sha');
  });

  afterEach(async () => {
    const drift = await import('./base-drift.js');
    const actual = await vi.importActual<typeof import('./base-drift.js')>('./base-drift.js');
    vi.mocked(drift.resolveBaseSha).mockReset();
    vi.mocked(drift.resolveBaseSha).mockImplementation(actual.resolveBaseSha);
  });

  // Regression: a run whose only failures matched jobs already failing on the
  // default branch used to skip the fix turn and park ready_to_push, so a new
  // break that failed the same jobs merged on the back of an older breakage.
  it('still dispatches a fix turn and never parks ready_to_push on the red round', async () => {
    const setInherited = vi.fn();
    const { deps } = makeDeps({
      runJobPhase: vi
        .fn<(...args: unknown[]) => Promise<StepRunResult>>()
        .mockResolvedValueOnce(FAILED_CHECKS)
        .mockResolvedValue(STEPS_OK) as never,
      resolveHeadSha: vi
        .fn<(...args: unknown[]) => Promise<string>>()
        .mockResolvedValueOnce('sha-pre-fix')
        .mockResolvedValue('sha-post-fix'),
    });
    // The removed classifier read this dep; true made every failure "at base".
    Object.assign(deps, { isAncestor: vi.fn().mockResolvedValue(true) });
    const s = deps.stmts as unknown as Record<string, unknown>;
    (
      (s.listFinalizeRunJobsForRun as { all: ReturnType<typeof vi.fn> }).all as ReturnType<
        typeof vi.fn
      >
    ).mockReturnValue([{ run_id: 'run-1', job_id: 'checks', matrix_key: '', state: 'failed' }]);
    Object.assign(s, {
      listDefaultBranchFailures: {
        all: vi.fn(() => [
          {
            project_id: 'proj-1',
            job_id: 'checks',
            matrix_key: '',
            first_failing_sha: 'red-sha',
            breakage_id: 'brk-1',
          },
        ]),
      },
      getDefaultBranchBreakage: { get: vi.fn(() => ({ id: 'brk-1', card_id: 'card-red' })) },
      getOpenDefaultBranchBreakage: { get: vi.fn(() => ({ id: 'brk-1', card_id: 'card-red' })) },
      setFinalizeRunInheritedFailures: { run: setInherited },
    });

    const result = await runFinalize(deps, baseOpts());

    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(1);
    expect(deps.runJobPhase).toHaveBeenCalledTimes(2);
    expect(result.kind).toBe('ready_to_push');
    expect(setInherited).not.toHaveBeenCalled();
  });
});

describe('runFinalize — implementer disputes a reviewer finding', () => {
  const CHANGES: ReviewerDispatchOutcome = {
    kind: 'success',
    verdict: 'changes_requested',
    threadCount: 1,
    activeSecondsBilled: 30,
  };
  const FINDING = {
    id: 't1',
    run_id: 'r1',
    file_path: 'server/foo.ts',
    line_start: 10,
    line_end: 12,
    body: '**[6/10]** Show CI timings before this can merge.',
    author: 'reviewer-agent',
    created_at: 1,
  };
  const DISPUTE_REPLY =
    'CI only runs after approval, so there is nothing to commit for this.\n' +
    '<agenthub:review-dispute>{"disputes":[{"file_path":"server/foo.ts","line_start":10,' +
    '"line_end":12,"reason":"CI runs after review approves; no commit can produce timings."}]}' +
    '</agenthub:review-dispute>';

  function wireFixReply(deps: OrchestratorDeps, reply: string) {
    (deps.stmts.getMessages as unknown as { all: ReturnType<typeof vi.fn> }).all = vi.fn(() => [
      { id: 'msg-1', role: 'system', content: 'Finalize Code Changes: phase=review' },
      { id: 'a-1', role: 'assistant', content: reply },
    ]);
  }

  it('re-reviews at the same HEAD with the dispute, and stops as disputed when the reviewer upholds it', async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValue(CHANGES);
    const { deps, stmts, broadcast } = makeDeps({
      runReviewerDispatch: runReview as never,
      // HEAD never moves: the agent disputed instead of committing.
      resolveHeadSha: vi.fn().mockResolvedValue('sha-same'),
    });
    (deps.stmts.listReviewerThreadsForRun as unknown as { all: ReturnType<typeof vi.fn> }).all = vi
      .fn()
      .mockReturnValueOnce([FINDING])
      .mockReturnValue([{ ...FINDING, body: '**[6/10]** [upholds D1] Timings are still needed.' }]);
    wireFixReply(deps, DISPUTE_REPLY);

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('failed');
    expect(result.kind === 'failed' && result.status).toBe('disputed');
    expect(result.kind === 'failed' && result.failureReason).toBe('review_disputed');
    expect(runReview).toHaveBeenCalledTimes(2);
    // The second pass carried the dispute next to the finding it contests.
    const secondOpts = runReview.mock.calls[1][1] as { disputes?: Array<Record<string, unknown>> };
    expect(secondOpts.disputes).toHaveLength(1);
    expect(secondOpts.disputes?.[0]).toMatchObject({
      file_path: 'server/foo.ts',
      finding: FINDING.body,
    });
    // One fix dispatch only: no no-progress nudge burned on the dispute turn.
    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(1);
    expect(stmts.failCalls.at(-1)).toMatchObject({ status: 'disputed', reason: 'review_disputed' });
    const notices = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => JSON.parse(call[7] as string))
      .filter((m) => m.kind === 'finalize_review_disputed');
    expect(notices).toHaveLength(1);
    expect(notices[0].disputes[0]).toMatchObject({ file_path: 'server/foo.ts' });
    expect(
      broadcast.mock.calls.some(
        ([m]) => m?.type === 'finalize_run_completed' && m.status === 'disputed',
      ),
    ).toBe(true);
  });

  it("holds back the person's push and feeds settled rulings to the reviewer when an epic manager owns the dispute", async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValue(CHANGES);
    const { deps, broadcast } = makeDeps({
      runReviewerDispatch: runReview as never,
      resolveHeadSha: vi.fn().mockResolvedValue('sha-same'),
    });
    const settled = [
      {
        file_path: 'server/bar.ts',
        line_start: null,
        line_end: null,
        reason: 'r',
        finding: 'f',
        note: 'ruled',
      },
    ];
    Object.assign(deps, {
      epicManagerHandlesDispute: vi.fn(() => true),
      loadSettledDisputes: vi.fn(() => settled),
    });
    (deps.stmts.listReviewerThreadsForRun as unknown as { all: ReturnType<typeof vi.fn> }).all = vi
      .fn()
      .mockReturnValueOnce([FINDING])
      .mockReturnValue([{ ...FINDING, body: '**[6/10]** [upholds D1] Timings are still needed.' }]);
    wireFixReply(deps, DISPUTE_REPLY);

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind === 'failed' && result.status).toBe('disputed');
    const firstOpts = runReview.mock.calls[0][1] as { settledDisputes?: unknown };
    expect(firstOpts.settledDisputes).toEqual(settled);
    const completed = broadcast.mock.calls
      .map(([m]) => m)
      .find((m) => m?.type === 'finalize_run_completed' && m.status === 'disputed');
    expect(completed).toMatchObject({ suppressPush: true, epic_manager_handles: true });
  });

  it('stops as disputed when a mixed fix turn shifted the lines and the reviewer cites the dispute id', async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValue(CHANGES);
    const { deps } = makeDeps({
      runReviewerDispatch: runReview as never,
      // The same turn committed a fix elsewhere, so HEAD moves.
      resolveHeadSha: vi
        .fn<(...args: unknown[]) => Promise<string>>()
        .mockResolvedValueOnce('sha-1')
        .mockResolvedValue('sha-2'),
    });
    (deps.stmts.listReviewerThreadsForRun as unknown as { all: ReturnType<typeof vi.fn> }).all = vi
      .fn()
      .mockReturnValueOnce([FINDING])
      .mockReturnValue([
        { ...FINDING, line_start: 40, line_end: 42, body: '**[6/10]** [upholds D1] Still needed.' },
      ]);
    wireFixReply(deps, DISPUTE_REPLY);

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind === 'failed' && result.status).toBe('disputed');
  });

  it('dispatches a fix, not a dispute stop, when the reviewer accepts the dispute but keeps another finding at the same spot', async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(REVIEW_OK);
    const { deps } = makeDeps({
      runReviewerDispatch: runReview as never,
      runJobPhase: fakeRunSteps(STEPS_OK),
      resolveHeadSha: vi
        .fn<(...args: unknown[]) => Promise<string>>()
        .mockResolvedValueOnce('sha-1') // round 1
        .mockResolvedValueOnce('sha-1') // round 2: dispute only, no commit
        .mockResolvedValue('sha-2'), // round 3: the remaining fix landed
    });
    (deps.stmts.listReviewerThreadsForRun as unknown as { all: ReturnType<typeof vi.fn> }).all = vi
      .fn()
      .mockReturnValueOnce([FINDING])
      // D1 withdrawn; a different blocking defect in the same range, uncited.
      .mockReturnValue([{ ...FINDING, body: '**[7/10]** Off-by-one in the same loop.' }]);
    wireFixReply(deps, DISPUTE_REPLY);

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('ready_to_push');
    expect(deps.dispatchFixMessage).toHaveBeenCalledTimes(2);
  });

  it('continues to checks when the reviewer accepts the dispute', async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(REVIEW_OK);
    const runSteps = vi
      .fn<(...args: unknown[]) => Promise<StepRunResult>>()
      .mockResolvedValue(STEPS_OK);
    const { deps } = makeDeps({
      runReviewerDispatch: runReview as never,
      runJobPhase: runSteps as never,
      resolveHeadSha: vi.fn().mockResolvedValue('sha-same'),
    });
    (deps.stmts.listReviewerThreadsForRun as unknown as { all: ReturnType<typeof vi.fn> }).all =
      vi.fn(() => [FINDING]);
    wireFixReply(deps, DISPUTE_REPLY);

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('ready_to_push');
    expect(runSteps).toHaveBeenCalledTimes(1);
  });

  function personDispute(replyId: string) {
    return {
      file_path: 'server/foo.ts',
      line_start: 10,
      line_end: 12,
      reason: 'CI timings are not something a commit can add.',
      finding: FINDING.body,
      raised_by: 'ana',
      reply_id: replyId,
    };
  }

  it("weighs a person's dispute next to the agent's on the same finding, and stops as disputed naming the person when upheld", async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValue(CHANGES);
    const { deps, stmts, broadcast } = makeDeps({
      runReviewerDispatch: runReview as never,
      resolveHeadSha: vi.fn().mockResolvedValue('sha-same'),
    });
    (deps.stmts.listReviewerThreadsForRun as unknown as { all: ReturnType<typeof vi.fn> }).all = vi
      .fn()
      .mockReturnValueOnce([FINDING])
      .mockReturnValue([
        { ...FINDING, id: 't2', body: '**[6/10]** [upholds D2] Timings are still needed.' },
      ]);
    wireFixReply(deps, DISPUTE_REPLY);
    // Nothing on the first pass; the person disputes during the fix turn.
    const loadFindingFeedback = vi
      .fn()
      .mockReturnValueOnce({ disputes: [], comments: [], notSent: [] })
      .mockReturnValue({
        disputes: [personDispute('reply-1')],
        comments: [
          {
            reply_id: 'reply-2',
            finding_id: 't1',
            file_path: 'server/foo.ts',
            line_start: 10,
            line_end: 12,
            finding: FINDING.body,
            author: 'bo',
            body: 'See the release checklist.',
          },
        ],
        notSent: ['reply-3'],
      });
    const recordFindingFeedback = vi.fn();
    Object.assign(deps, { loadFindingFeedback, recordFindingFeedback });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind === 'failed' && result.status).toBe('disputed');
    const second = runReview.mock.calls[1][1] as {
      disputes?: Array<Record<string, unknown>>;
      findingComments?: Array<Record<string, unknown>>;
    };
    // Agent and person both dispute the finding: both go, numbered in order.
    expect(second.disputes?.map((d) => [d.id, d.raised_by ?? 'agent'])).toEqual([
      ['D1', 'agent'],
      ['D2', 'ana'],
    ]);
    expect(second.findingComments).toEqual([expect.objectContaining({ reply_id: 'reply-2' })]);
    expect(recordFindingFeedback).toHaveBeenCalledTimes(1);
    expect(recordFindingFeedback.mock.calls[0][0]).toEqual({
      runId: expect.any(String),
      round: 2,
      outcomes: [
        { replyId: 'reply-1', outcome: 'upheld', carriedFindingId: 't2' },
        { replyId: 'reply-2', outcome: 'sent', carriedFindingId: 't2' },
        { replyId: 'reply-3', outcome: 'not_sent', carriedFindingId: null },
      ],
    });
    expect(stmts.failCalls.at(-1)).toMatchObject({ status: 'disputed', reason: 'review_disputed' });
    const notice = (stmts.stmts.addMessage.run as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => ({ content: call[3] as string, meta: JSON.parse(call[7] as string) }))
      .find((m) => m.meta.kind === 'finalize_review_disputed');
    expect(notice?.meta.disputes).toEqual([
      expect.objectContaining({ raised_by: 'ana', reason: personDispute('x').reason }),
    ]);
    expect(
      broadcast.mock.calls.some(
        ([m]) => m?.type === 'finalize_run_completed' && m.status === 'disputed',
      ),
    ).toBe(true);
  });

  it("re-reviews at the same HEAD for a person's dispute alone, and moves on when the reviewer withdraws it", async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValueOnce(CHANGES)
      .mockResolvedValueOnce(REVIEW_OK);
    const { deps } = makeDeps({
      runReviewerDispatch: runReview as never,
      runJobPhase: fakeRunSteps(STEPS_OK),
      resolveHeadSha: vi.fn().mockResolvedValue('sha-same'),
    });
    (deps.stmts.listReviewerThreadsForRun as unknown as { all: ReturnType<typeof vi.fn> }).all =
      vi.fn(() => [FINDING]);
    wireFixReply(deps, 'I agree with the person; nothing to change.');
    const recordFindingFeedback = vi.fn();
    Object.assign(deps, {
      loadFindingFeedback: vi
        .fn()
        .mockReturnValueOnce({ disputes: [], comments: [], notSent: [] })
        .mockReturnValueOnce({ disputes: [personDispute('reply-1')], comments: [], notSent: [] })
        .mockReturnValue({ disputes: [], comments: [], notSent: [] }),
      recordFindingFeedback,
    });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('ready_to_push');
    expect(runReview).toHaveBeenCalledTimes(2);
    expect((runReview.mock.calls[1][1] as { disputes?: unknown[] }).disputes).toHaveLength(1);
    expect(recordFindingFeedback.mock.calls[0][0].outcomes).toEqual([
      { replyId: 'reply-1', outcome: 'withdrawn', carriedFindingId: null },
    ]);
  });

  it('leaves a dispute unweighed when the review pass fails', async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockRejectedValue(new Error('reviewer crashed'));
    const { deps } = makeDeps({ runReviewerDispatch: runReview as never });
    const recordFindingFeedback = vi.fn();
    Object.assign(deps, {
      loadFindingFeedback: vi.fn(() => ({
        disputes: [personDispute('reply-1')],
        comments: [],
        notSent: [],
      })),
      recordFindingFeedback,
    });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind === 'failed' && result.failureReason).toBe('review_failed');
    expect(recordFindingFeedback).not.toHaveBeenCalled();
  });

  it('keeps the no-progress rules when the fix turn neither commits nor disputes', async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValue(CHANGES);
    const { deps } = makeDeps({
      runReviewerDispatch: runReview as never,
      resolveHeadSha: vi.fn().mockResolvedValue('sha-same'),
    });
    (deps.stmts.listReviewerThreadsForRun as unknown as { all: ReturnType<typeof vi.fn> }).all =
      vi.fn(() => [FINDING]);
    wireFixReply(deps, 'I looked at it and changed nothing.');

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind === 'failed' && result.failureReason).toBe('fix_no_progress');
  });
});

describe('runFinalize — dynamic test selection', () => {
  type SelectionArgs = Parameters<NonNullable<OrchestratorDeps['resolveTestSelection']>>[0];
  const DYNAMIC: Project = { ...fakeProject, testSelection: { mode: 'dynamic' } };

  function selection(selected: boolean, reason: string | null = null) {
    return {
      mode: 'dynamic' as const,
      forcedFullReason: reason,
      inventorySha: 'inv',
      instances: [
        { jobId: 'checks', matrixKey: '', selected, sources: [], files: [], reasons: [] },
      ],
    };
  }

  function stepsMock(...outcomes: StepRunResult[]) {
    const fn = vi.fn();
    for (const o of outcomes) fn.mockResolvedValueOnce(o);
    fn.mockResolvedValue(STEPS_OK);
    return fn;
  }

  it('mode full never computes a selection and passes nothing new to the job phase', async () => {
    const steps = stepsMock(STEPS_OK);
    const resolveTestSelection = vi.fn();
    const { deps } = makeDeps({ runJobPhase: steps as never, resolveTestSelection });

    const result = await runFinalize(deps, baseOpts({ mode: 'full' }));

    expect(result.kind).toBe('ready_to_push');
    expect(resolveTestSelection).not.toHaveBeenCalled();
    expect('notSelectedInstances' in steps.mock.calls[0][1]).toBe(false);
  });

  it('runs only selected instances and still reaches ready_to_push', async () => {
    const steps = stepsMock(STEPS_OK);
    const resolveTestSelection = vi.fn(async () => selection(false));
    const harness = makeDeps({ runJobPhase: steps as never, resolveTestSelection });
    const { deps } = harness;
    const setSelection = vi.fn();
    Object.assign(harness.stmts.stmts, { setFinalizeRunTestSelection: { run: setSelection } });

    const result = await runFinalize(deps, baseOpts({ mode: 'full', project: DYNAMIC }));

    expect(result.kind).toBe('ready_to_push');
    expect(setSelection).toHaveBeenCalledTimes(1);
    expect(JSON.parse(setSelection.mock.calls[0][0] as string)).toEqual(selection(false));
    expect(setSelection.mock.calls[0][1]).toBe(result.runId);
    expect([...steps.mock.calls[0][1].notSelectedInstances]).toEqual([
      jobInstanceKey('checks', ''),
    ]);
    const args = resolveTestSelection.mock.calls[0] as unknown as [SelectionArgs];
    expect(args[0].previous).toBeNull();
    expect(args[0].reviewer).toEqual({ kind: 'none' });
    expect(args[0].policy.mode).toBe('dynamic');
  });

  it('hands the previous round selection to the next fix round', async () => {
    const failed: StepRunResult = {
      status: 'failure',
      stepResults: [],
      activeSecondsBilled: 1,
      failedStep: { index: 1, name: 'test', run: 'npm test', exitCode: 1, outputTail: [] },
    };
    const steps = stepsMock(failed, STEPS_OK);
    const first = selection(true);
    const resolveTestSelection = vi
      .fn<(a: SelectionArgs) => Promise<ReturnType<typeof selection>>>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(selection(true));
    const resolveHead = vi
      .fn<(...args: unknown[]) => Promise<string>>()
      .mockResolvedValueOnce('sha-1')
      .mockResolvedValue('sha-2');
    const { deps } = makeDeps({
      runJobPhase: steps as never,
      resolveTestSelection,
      resolveHeadSha: resolveHead,
    });

    const result = await runFinalize(deps, baseOpts({ mode: 'full', project: DYNAMIC }));

    expect(result.kind).toBe('ready_to_push');
    expect(resolveTestSelection).toHaveBeenCalledTimes(2);
    expect(resolveTestSelection.mock.calls[1][0].previous).toBe(first);
  });

  it('recomputes from scratch after a base-drift re-loop', async () => {
    const drift = await import('./base-drift.js');
    vi.mocked(drift.resolveBaseSha).mockResolvedValue('base1');
    vi.mocked(drift.inspectBaseDrift)
      .mockResolvedValueOnce({
        kind: 'stale',
        cause: 'conflict',
        overlap: ['app/a.ts'],
        basePaths: ['app/a.ts'],
        branchPaths: ['app/b.ts'],
        detail: 'base moved',
      })
      .mockResolvedValue({ kind: 'clear', reason: 'no_drift', detail: 'still' });
    try {
      const steps = stepsMock(STEPS_OK, STEPS_OK);
      const resolveTestSelection = vi.fn(async (_a: SelectionArgs) => selection(true));
      const { deps } = makeDeps({ runJobPhase: steps as never, resolveTestSelection });

      const result = await runFinalize(deps, baseOpts({ mode: 'full', project: DYNAMIC }));

      expect(result.kind).toBe('ready_to_push');
      expect(resolveTestSelection).toHaveBeenCalledTimes(2);
      expect(resolveTestSelection.mock.calls[1][0].previous).toBeNull();
    } finally {
      const actual = await vi.importActual<typeof import('./base-drift.js')>('./base-drift.js');
      vi.mocked(drift.inspectBaseDrift).mockReset();
      vi.mocked(drift.resolveBaseSha).mockReset();
      vi.mocked(drift.inspectBaseDrift).mockImplementation(actual.inspectBaseDrift);
      vi.mocked(drift.resolveBaseSha).mockImplementation(actual.resolveBaseSha);
    }
  });

  it('passes the reviewer selection from the review phase to the selector', async () => {
    const steps = stepsMock(STEPS_OK);
    const resolveTestSelection = vi.fn(async (_a: SelectionArgs) => selection(true));
    const reviewerSelection = {
      kind: 'full' as const,
      reason: 'reviewer requested a full test run',
    };
    const { deps } = makeDeps({
      runJobPhase: steps as never,
      resolveTestSelection,
      runReviewerDispatch: vi
        .fn()
        .mockResolvedValue({ ...REVIEW_OK, selection: reviewerSelection }),
    });

    const result = await runFinalize(deps, baseOpts({ mode: 'full', project: DYNAMIC }));

    expect(result.kind).toBe('ready_to_push');
    expect(resolveTestSelection.mock.calls[0][0].reviewer).toEqual(reviewerSelection);
  });

  it.each([
    ['review_stalled', 'reviewer turn timed out'],
    ['review_failed', 'Review-verdict block contains invalid JSON'],
  ] as const)(
    'a %s review never reaches the checks phase, so selection cannot shrink it',
    async (failureReason, detail) => {
      const steps = stepsMock(STEPS_OK);
      const resolveTestSelection = vi.fn(async (_a: SelectionArgs) => selection(false));
      const { deps } = makeDeps({
        runJobPhase: steps as never,
        resolveTestSelection,
        runReviewerDispatch: vi
          .fn()
          .mockResolvedValue({ kind: 'failed', failureReason, detail, activeSecondsBilled: 1 }),
      });

      const result = await runFinalize(deps, baseOpts({ mode: 'full', project: DYNAMIC }));

      expect(result.kind).not.toBe('ready_to_push');
      expect(resolveTestSelection).not.toHaveBeenCalled();
      expect(steps).not.toHaveBeenCalled();
    },
  );

  it('maps a failed reviewer outcome to a forced full run and a missing reviewer to none', () => {
    expect(
      __test.reviewerSelectionFrom({
        kind: 'failed',
        failureReason: 'review_stalled',
        detail: 'reviewer turn timed out',
        activeSecondsBilled: 1,
      }),
    ).toEqual({
      kind: 'full',
      reason: 'reviewer did not return a usable verdict (review_stalled): reviewer turn timed out',
    });
    expect(__test.reviewerSelectionFrom(null)).toEqual({ kind: 'none' });
    expect(__test.reviewerSelectionFrom(REVIEW_OK)).toEqual({ kind: 'none' });
  });

  it('runs every instance when the resolver throws or is not wired', async () => {
    const steps = stepsMock(STEPS_OK);
    const resolveTestSelection = vi.fn(async () => {
      throw new Error('boom');
    });
    const { deps } = makeDeps({ runJobPhase: steps as never, resolveTestSelection });
    expect((await runFinalize(deps, baseOpts({ mode: 'full', project: DYNAMIC }))).kind).toBe(
      'ready_to_push',
    );
    expect('notSelectedInstances' in steps.mock.calls[0][1]).toBe(false);

    const steps2 = stepsMock(STEPS_OK);
    const { deps: deps2 } = makeDeps({ runJobPhase: steps2 as never });
    expect((await runFinalize(deps2, baseOpts({ mode: 'full', project: DYNAMIC }))).kind).toBe(
      'ready_to_push',
    );
    expect('notSelectedInstances' in steps2.mock.calls[0][1]).toBe(false);
  });
  describe('reviewer selection context', () => {
    const CTX = {
      sessionRan: [{ path: 'server/a.test.ts', kind: 'file' as const }],
      alwaysRun: [],
      inventory: { status: 'ok' as const, sha: 'inv' },
      instances: [{ jobId: 'checks', matrixKey: '', testFiles: ['server/a.test.ts'] }],
    };

    function reviewSpy() {
      return vi
        .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
        .mockResolvedValue(REVIEW_OK);
    }

    it('hands the context to the reviewer in dynamic mode', async () => {
      const review = reviewSpy();
      const collectReviewerSelectionContext = vi.fn(async () => CTX);
      const { deps } = makeDeps({
        runReviewerDispatch: review as never,
        resolveTestSelection: vi.fn(async () => selection(true)),
        collectReviewerSelectionContext,
      });

      await runFinalize(deps, baseOpts({ mode: 'full', project: DYNAMIC }));

      expect(collectReviewerSelectionContext).toHaveBeenCalledTimes(1);
      const call = collectReviewerSelectionContext.mock.calls[0] as unknown as [
        { sessionId: string; policy: { mode: string } },
      ];
      expect(call[0].policy.mode).toBe('dynamic');
      expect((review.mock.calls[0][1] as { testSelection?: unknown }).testSelection).toBe(CTX);
    });

    it('never collects or passes it for mode full projects', async () => {
      const review = reviewSpy();
      const collectReviewerSelectionContext = vi.fn(async () => CTX);
      const { deps } = makeDeps({
        runReviewerDispatch: review as never,
        collectReviewerSelectionContext,
      });

      await runFinalize(deps, baseOpts({ mode: 'full' }));

      expect(collectReviewerSelectionContext).not.toHaveBeenCalled();
      expect('testSelection' in (review.mock.calls[0][1] as object)).toBe(false);
    });

    it('still reviews without the section when collecting fails', async () => {
      const review = reviewSpy();
      const { deps } = makeDeps({
        runReviewerDispatch: review as never,
        resolveTestSelection: vi.fn(async () => selection(true)),
        collectReviewerSelectionContext: vi.fn(async () => {
          throw new Error('db gone');
        }),
      });

      const result = await runFinalize(deps, baseOpts({ mode: 'full', project: DYNAMIC }));

      expect(result.kind).toBe('ready_to_push');
      expect('testSelection' in (review.mock.calls[0][1] as object)).toBe(false);
    });
  });
});

describe('runFinalize — fleet prewarm', () => {
  const FLEET_CI = {
    ok: true as const,
    config: {
      ...CI_OK.config,
      jobs: {
        checks: {
          ...CI_OK.config.jobs.checks,
          runsOn: 'ubuntu-24.04',
          matrixInclude: [{ group: 'a' }, { group: 'b' }, { group: 'c' }],
        },
      },
    },
  };
  const demand = (): number =>
    fleetPrewarmDemand(undefined, { watermark: () => 0, shardsEnqueuedSince: () => 0 });

  let orgsDir: string;
  beforeEach(() => {
    __resetFleetPrewarmForTests();
    process.env.FINALIZE_RUNNER_BACKEND = 'remote';
    orgsDir = mkdtempSync(path.join(os.tmpdir(), 'orch-prewarm-'));
    setOrgsDbPathForTests(path.join(orgsDir, 'orgs.db'));
    initOrgsDb();
  });
  afterEach(() => {
    delete process.env.FINALIZE_RUNNER_BACKEND;
    __resetFleetPrewarmForTests();
    setOrgsDbPathForTests(null);
    rmSync(orgsDir, { recursive: true, force: true });
  });

  it('reserves fleet shards while the reviewer runs and releases after checks', async () => {
    let duringReview = -1;
    let duringChecks = -1;
    const { deps } = makeDeps({
      loadCiConfigFromFile: fakeRunCi(FLEET_CI as never),
      runReviewerDispatch: vi.fn(async () => {
        duringReview = demand();
        return REVIEW_OK;
      }) as never,
      runJobPhase: vi.fn(async () => {
        duringChecks = demand();
        return STEPS_OK;
      }) as never,
    });

    const result = await runFinalize(deps, baseOpts());

    expect(result.kind).toBe('ready_to_push');
    expect(duringReview).toBe(3);
    expect(duringChecks).toBe(3);
    expect(demand()).toBe(0);
  });

  it('releases the reservation when the reviewer requests changes', async () => {
    let duringFix = -1;
    const { deps } = makeDeps({
      loadCiConfigFromFile: fakeRunCi(FLEET_CI as never),
      runReviewerDispatch: vi
        .fn()
        .mockResolvedValueOnce({ ...REVIEW_OK, verdict: 'changes_requested', threadCount: 1 })
        .mockResolvedValue(REVIEW_OK) as never,
      dispatchFixMessage: vi.fn(async () => {
        duringFix = demand();
        return FIX_TURN_ENDED;
      }) as never,
    });

    await runFinalize(deps, baseOpts());

    expect(duringFix).toBe(0);
    expect(demand()).toBe(0);
  });

  it('does not reserve on the local backend', async () => {
    delete process.env.FINALIZE_RUNNER_BACKEND;
    let duringReview = -1;
    const { deps } = makeDeps({
      loadCiConfigFromFile: fakeRunCi(FLEET_CI as never),
      runReviewerDispatch: vi.fn(async () => {
        duringReview = demand();
        return REVIEW_OK;
      }) as never,
    });

    await runFinalize(deps, baseOpts());

    expect(duringReview).toBe(0);
  });
});

describe('runFinalize — where a run runs', () => {
  function metadataOf(stmts: ReturnType<typeof makeStmts>): Array<Record<string, unknown>> {
    const calls = (stmts.stmts.addMessage.run as unknown as ReturnType<typeof vi.fn>).mock.calls;
    return calls
      .map((c) => (typeof c[7] === 'string' ? JSON.parse(c[7]) : null))
      .filter(Boolean) as Array<Record<string, unknown>>;
  }

  it('reviews on the Hub with the reviewer agent and names no machine', async () => {
    const review = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValue(REVIEW_OK);
    const { deps, stmts } = makeDeps({ runReviewerDispatch: review as never });
    await runFinalize(deps, baseOpts({ mode: 'review' }));
    expect(review).toHaveBeenCalledTimes(1);
    const reviewOpts = review.mock.calls[0]![1] as Record<string, unknown>;
    expect(reviewOpts).not.toHaveProperty('reviewerEngine');
    expect(reviewOpts).not.toHaveProperty('actingForUserId');
    expect(metadataOf(stmts).some((m) => 'ranOn' in m)).toBe(false);
  });
});

describe('runFinalize: Review with another engine on a Hub run', () => {
  it('passes the picked engine to the reviewer', async () => {
    const runReview = vi
      .fn<(...args: unknown[]) => Promise<ReviewerDispatchOutcome>>()
      .mockResolvedValue(REVIEW_OK);
    const { deps } = makeDeps({ runReviewerDispatch: runReview as never });

    await runFinalize(
      deps,
      baseOpts({ mode: 'review', reviewerEngine: { engine: 'grok-cli', remember: false } }),
    );

    expect(runReview).toHaveBeenCalled();
    expect(runReview.mock.calls[0][1]).toMatchObject({
      reviewerEngine: { engine: 'grok-cli', remember: false },
    });
  });
});
