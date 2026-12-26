/**
 * Conformance test for formal/finalize-automation, the session-gate half:
 * drives the real Finalize automation (`autoPushReadyFinalizeRun`, the
 * checks-passed retry `maybeAutoMergeAfterChecks`, the PR-level armed path,
 * and the auto-merge dispatcher) and checks `NoMergeAfterErroredTurn` at the
 * moment each merge lands.
 *
 * The native merge service is a fake that keeps the service's contract: it
 * refuses a closed PR, and a merge blocked on running merge checks arms
 * PR-level auto-merge unless the caller passed `armOnMergeChecks: false`.
 * Between its gate and the landing it suspends on fast-check's scheduler, as
 * the real merge awaits git there, then runs the caller's `landGuard` the way
 * merge.ts does right before update-ref (finalize-automation-conformance.test.ts
 * checks the real service does that). The push is suspended too, so turns can
 * end clean or errored after the caller's own check and before the merge
 * lands. Generated commands run between resumptions: turn ends, checks
 * passing, merge checks starting and finishing, a person arming auto-merge or
 * clicking Merge.
 *
 * The second property drives the same paths over every stored QA result and
 * checks `RequiredQaNeverBypassed`.
 *
 * Reproduce a failure with FC_SEED=<seed> (and FC_PATH=<path>).
 */
import { describe, it, expect, vi } from 'vitest';
import fc from 'fast-check';
import type { FinalizeRunRow, PullRequestRow, RouteDeps, SessionRow } from './types.js';

let sched: fc.Scheduler | null = null;
let onPush: (() => string) | null = null;

vi.mock('./finalize/push-run.js', () => ({
  isFinalizeRunPushInProgress: () => false,
  runFinalizePush: async () => {
    if (sched) await sched.schedule(Promise.resolve('push'), 'push');
    return { ok: true, prUrl: onPush?.() };
  },
}));
vi.mock('./finalize/trigger-run.js', () => ({ startFinalizeRunBackground: vi.fn() }));
vi.mock('./finalize/ensure-kanban-card.js', () => ({
  ensureKanbanCardForSession: () => ({ card: { id: 'c1' } }),
}));
vi.mock('./finalize/push-lock.js', () => ({
  acquirePushLock: async () => ({ ok: true, handle: { release: () => undefined } }),
  onPushLockReleased: () => () => undefined,
}));
vi.mock('./finalize/resolve-base-branch.js', () => ({
  resolveFinalizeBaseBranchForCard: async () => 'main',
  resolveFinalizeGateBase: () => ({ kind: 'branch', ref: 'main' }),
}));

const {
  autoPushReadyFinalizeRun,
  maybeAutoMergeAfterChecks,
  pushReadyRunAsPerson,
  setFinalizeAutomationRouteDeps,
} = await import('./finalize/automation-runner.js');
const { buildNativePrUrl } = await import('./native-pr/url.js');
const { MERGE_CHECKS_RUNNING } = await import('./native-pr/merge-drift.js');

const FC_SEED = process.env.FC_SEED ? Number(process.env.FC_SEED) : 20261201;
const FC_PATH = process.env.FC_PATH;
const FC_RUNS = process.env.FC_RUNS ? Number(process.env.FC_RUNS) : 3_000;

const PROJECT = { id: 'p1', gitHost: 'agenthub' } as const;
const PR_NUMBER = 4;
const BRANCH = 'agent-hub/dev/session-s1';

type Command =
  | { k: 'autoPush' }
  | { k: 'personPush' }
  | { k: 'turn'; error: boolean }
  | { k: 'checksPassed' }
  | { k: 'mergeChecks'; running: boolean }
  | { k: 'humanArm' }
  | { k: 'humanMerge' }
  | { k: 'step' };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 2, arbitrary: fc.constant({ k: 'autoPush' as const }) },
  { weight: 1, arbitrary: fc.constant({ k: 'personPush' as const }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('turn' as const), error: fc.boolean() }) },
  { weight: 3, arbitrary: fc.constant({ k: 'checksPassed' as const }) },
  {
    weight: 2,
    arbitrary: fc.record({ k: fc.constant('mergeChecks' as const), running: fc.boolean() }),
  },
  { weight: 1, arbitrary: fc.constant({ k: 'humanArm' as const }) },
  { weight: 1, arbitrary: fc.constant({ k: 'humanMerge' as const }) },
  { weight: 3, arbitrary: fc.constant({ k: 'step' as const }) },
);

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

describe('formal/finalize-automation conformance: session gates', () => {
  it('NoMergeAfterErroredTurn: no automated merge lands after an errored turn', async () => {
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const quietLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.array(commandArb, { minLength: 3, maxLength: 20 }),
          async (s, commands) => {
            const session = {
              id: 's1',
              agent_id: 'a1',
              worktree_path: '/wt',
              finalize_automation: 'merge',
              last_turn_error: null as string | null,
            } as unknown as SessionRow;
            const run = { id: 'run1', status: 'ready_to_push', flake_recovered_jobs: null };
            const pr = {
              id: 'pr1',
              number: PR_NUMBER,
              head_branch: BRANCH,
              status: 'none',
              auto_merge: 0,
            } as unknown as Omit<PullRequestRow, 'status'> & { status: string };
            let armedBy: 'none' | 'human' | 'auto' = 'none';
            let mergeChecksRunning = false;
            const violations: string[] = [];

            const merge = vi.fn(
              async (args: {
                actor: string;
                armOnMergeChecks?: boolean;
                landGuard?: (land: { headSha: string }) => string | null;
              }) => {
                if (pr.status !== 'open') {
                  return { ok: false as const, status: 409, error: `PR is ${pr.status}` };
                }
                if (mergeChecksRunning) {
                  if (args.armOnMergeChecks !== false && pr.auto_merge !== 1) {
                    pr.auto_merge = 1;
                    armedBy = args.actor === 'finalize-automation' ? 'auto' : 'human';
                  }
                  return { ok: false as const, status: 409, error: MERGE_CHECKS_RUNNING };
                }
                // The real merge awaits git between its gate and update-ref.
                if (sched) await sched.schedule(Promise.resolve('land'), 'land');
                if (pr.status !== 'open') {
                  return { ok: false as const, status: 409, error: `PR is ${pr.status}` };
                }
                const refused = args.landGuard?.({ headSha: 'h1' }) ?? null;
                if (refused) return { ok: false as const, status: 409, error: refused };
                const automated =
                  args.actor === 'finalize-automation' ||
                  (args.actor === 'auto-merge' && armedBy === 'auto');
                if (automated && session.last_turn_error) {
                  violations.push(`NoMergeAfterErroredTurn: ${args.actor} merged after an error`);
                }
                pr.status = 'merged';
                return { ok: true as const, mergedSha: 'merged0000' };
              },
            );

            const deps = {
              stmts: {
                getSession: { get: () => session },
                countQueuedMessages: { get: () => ({ n: 0 }) },
                getActiveTask: { get: () => undefined },
                getLatestFinalizeRunForSession: { get: () => run },
                getPushedFinalizeRunForSession: {
                  get: () => (run.status === 'pushed' ? run : undefined),
                },
                getFinalizeRun: { get: () => run as unknown as FinalizeRunRow },
                getKanbanEpic: { get: () => undefined },
                getOpenPullRequestByHeadBranch: {
                  get: () => (pr.status === 'open' ? pr : undefined),
                },
                getPullRequestByNumber: { get: () => pr },
                listPushedFinalizeRunsByPrUrl: {
                  all: () =>
                    run.status === 'pushed'
                      ? [{ ...run, session_id: 's1', pushed_automation_level: 'merge' }]
                      : [],
                },
                listFinalizeRunsByPushedHeadSha: { all: () => [{ ...run, session_id: 's1' }] },
                addMessage: { run: () => undefined },
                touchSession: { run: () => undefined },
                getMessageById: { get: () => undefined },
              },
              findAgent: () => ({ project: PROJECT }),
              nativePr: { merge },
              activeProcesses: new Map(),
              broadcast: () => undefined,
              config: {},
            } as unknown as RouteDeps;
            setFinalizeAutomationRouteDeps(deps);
            onPush = () => {
              run.status = 'pushed';
              if (pr.status === 'none') pr.status = 'open';
              return buildNativePrUrl(PROJECT.id, PR_NUMBER);
            };
            sched = s;

            const tasks: Promise<unknown>[] = [];
            try {
              for (const c of commands) {
                switch (c.k) {
                  case 'autoPush':
                    tasks.push(autoPushReadyFinalizeRun({ sessionId: 's1', runId: 'run1' }));
                    break;
                  case 'personPush':
                    if (run.status === 'ready_to_push') {
                      tasks.push(
                        pushReadyRunAsPerson({
                          deps,
                          project: PROJECT as never,
                          run: run as never,
                          card: { id: 'c1' } as never,
                          session: { ...session },
                        }).then((r) => r.merge),
                      );
                    }
                    break;
                  case 'turn':
                    session.last_turn_error = c.error ? 'API Error: socket closed' : null;
                    break;
                  case 'checksPassed':
                    tasks.push(
                      maybeAutoMergeAfterChecks({ project: PROJECT as never, branch: BRANCH }),
                    );
                    break;
                  case 'mergeChecks':
                    mergeChecksRunning = c.running;
                    break;
                  case 'humanArm':
                    if (pr.status === 'open' && pr.auto_merge !== 1) {
                      pr.auto_merge = 1;
                      armedBy = 'human';
                    }
                    break;
                  case 'humanMerge':
                    tasks.push(merge({ actor: 'u1' }));
                    break;
                  case 'step':
                    if (s.count() > 0) await s.waitOne();
                    break;
                }
                await flush();
              }
              while (s.count() > 0) {
                await s.waitOne();
                await flush();
              }
              await Promise.all(tasks);
            } finally {
              sched = null;
              onPush = null;
            }
            expect(violations).toEqual([]);
          },
        ),
        { seed: FC_SEED, path: FC_PATH, numRuns: FC_RUNS, endOnFailure: true },
      );
    } finally {
      quiet.mockRestore();
      quietLog.mockRestore();
    }
  }, 30_000);
});

describe('formal/finalize-automation conformance: required QA', () => {
  const HEAD = 'h1';
  const mode = fc.constantFrom('off', 'advisory', 'required');
  const outcomeArb = fc.option(
    fc.record({
      status: fc.constantFrom('passed', 'failed', 'nothing_to_test', 'not_verified', 'skipped'),
      mode: fc.constantFrom('advisory', 'required'),
      headSha: fc.constantFrom(HEAD, HEAD, HEAD, 'other'),
      reasonCode: fc.constantFrom(null, 'no_environment', 'preview_config_unreadable'),
    }),
  );

  it('RequiredQaNeverBypassed: automation pushes and merges only what required QA allows', async () => {
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const quietLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let shipped = 0;
    try {
      await fc.assert(
        fc.asyncProperty(
          mode,
          outcomeArb,
          fc.constantFrom('full', 'checks', 'review'),
          fc.boolean(),
          fc.boolean(),
          async (projectMode, outcome, runMode, siblingAtHead, armed) => {
            const allowed =
              (projectMode !== 'required' &&
                (outcome?.mode !== 'required' || (runMode === 'review' && !siblingAtHead))) ||
              (outcome !== null &&
                outcome.headSha === HEAD &&
                (runMode !== 'review' || siblingAtHead) &&
                (['passed', 'nothing_to_test'].includes(outcome.status) ||
                  (outcome.status === 'skipped' && outcome.reasonCode === 'no_environment')));
            const qa = { qa_outcome: outcome && JSON.stringify(outcome) };
            const run = {
              id: 'run1',
              session_id: 's1',
              status: 'ready_to_push',
              flake_recovered_jobs: null,
              mode: runMode,
              validated_head_sha: HEAD,
              pushed_automation_level: 'merge',
              // A review-only run's QA result is on its session's checks run.
              ...(runMode === 'review' ? { qa_outcome: null } : qa),
            };
            const checksRun = { ...run, ...qa, validated_head_sha: siblingAtHead ? HEAD : 'older' };
            const pr = { number: PR_NUMBER, head_branch: BRANCH, status: 'open', auto_merge: 0 };
            const project = { ...PROJECT, finalizeQa: { mode: projectMode } };
            let landed = false;
            const merge = async (a: {
              landGuard?: (land: { headSha: string }) => string | null;
            }) => {
              const error = a.landGuard?.({ headSha: HEAD }) ?? null;
              if (error) return { ok: false as const, status: 409, error };
              landed = true;
              return { ok: true as const, mergedSha: 'merged0000' };
            };
            setFinalizeAutomationRouteDeps({
              stmts: {
                getSession: {
                  get: () => ({ id: 's1', agent_id: 'a1', finalize_automation: 'merge' }),
                },
                getFinalizeRun: { get: () => run },
                getLatestChecksRunForSession: { get: () => checksRun },
                getOpenPullRequestByHeadBranch: { get: () => pr },
                getPullRequestByNumber: { get: () => pr },
                listPushedFinalizeRunsByPrUrl: { all: () => [run] },
                listFinalizeRunsByPushedHeadSha: { all: () => [run] },
                getLastMessage: { get: () => undefined },
                getKanbanCardBySession: { get: () => undefined },
                addMessage: { run: () => undefined },
                touchSession: { run: () => undefined },
                getMessageById: { get: () => undefined },
              },
              findAgent: () => ({ project }),
              nativePr: { merge },
              broadcast: () => undefined,
              config: {},
            } as unknown as RouteDeps);

            // A person pushed the head; now its checks pass.
            pr.auto_merge = armed ? 1 : 0;
            await maybeAutoMergeAfterChecks({ project: project as never, branch: BRANCH });
            expect(landed).toBe(allowed);
            if (landed) shipped += 1;

            // Or automation finds the run parked.
            const { qaRefusesAutomatedPush } = await import('./finalize/qa-outcome.js');
            const refused = qaRefusesAutomatedPush(
              { getLatestChecksRunForSession: { get: () => checksRun } } as never,
              project as never,
              run as never,
            );
            expect(refused === null).toBe(allowed);
          },
        ),
        { seed: FC_SEED, path: FC_PATH, numRuns: 1_000, endOnFailure: true },
      );
      expect(shipped).toBeGreaterThan(0);
    } finally {
      quiet.mockRestore();
      quietLog.mockRestore();
    }
  }, 30_000);
});
