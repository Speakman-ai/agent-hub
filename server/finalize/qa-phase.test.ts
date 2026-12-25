/**
 * The QA stage end to end: the real orchestrator, stage, environment service,
 * plan source and QA run launch on a real database. Only git, the machine the
 * environment boots on and the agents' chat turns are fakes.
 */
import '../test/setup.js';
import { randomUUID } from 'crypto';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts, initDb } from '../db.js';
import { evaluateQaAutoRerun } from '../qa-auto-rerun.js';
import { createQaEnvironmentRunRecovery, waitForQaRun } from '../qa-environment-runs.js';
import { currentDbHandle } from '../db.js';
import { launchQaRun } from '../qa-run-launch.js';
import type { QaRunFinishedDeps } from '../qa-run-finished.js';
import { unbindQaEnvironmentRun } from '../qa-run-preview-target.js';
import { addQaCase, approveQaPlan, completeQaRunIfCovered, recordQaResult } from '../qa-status.js';
import { getOrCreateBoard } from '../routes/board.js';
import { __setSecretCryptoKeyFilePathForTests } from '../secret-crypto.js';
import type {
  EnvironmentRunnerStatus,
  ManagedEnvironmentRunner,
} from '../preview/pr-environment-runner.js';
import type {
  Agent,
  ChatMessage,
  FinalizeRunMode,
  FinalizeRunRow,
  KanbanCardRow,
  Project,
  QaRunRow,
  QaVerdict,
  SessionRow,
} from '../types.js';
import { parseFinalizeQaOutcome, type FinalizeQaSettings } from '../../shared/utils/finalizeQa.js';
import { failStuckFinalizeRunsOnBoot } from './boot-recovery.js';
import { composeDispatchBody } from './fix-dispatch.js';
import {
  runFinalize,
  setReadyToPushAutomationHook,
  type OrchestratorDeps,
  type OrchestratorOutcome,
} from './orchestrator.js';
import { qaPrNote } from './qa-outcome.js';
import { createQaEnvironmentSlots } from './qa-environment-slots.js';
import { createQaEnvironmentStore, type QaEnvironment } from './qa-environment-store.js';
import { createQaEnvironmentService, type QaEnvironmentService } from './qa-environment.js';
import {
  beginFinalizeQa,
  PLAN_LIMIT_MS,
  judgeQaResults,
  type FinalizeQaDeps,
  type FinalizeQaSeams,
} from './qa-phase.js';
import { createFinalizeRunSignal } from './run-abort-registry.js';
import { runStuckRunReaper } from './stuck-run-reaper.js';
import type { StepRunResult } from './step-runner.js';

const holder = vi.hoisted(() => ({ service: null as unknown, drift: [] as unknown[] }));
vi.mock('./qa-environment-setup.js', () => ({ finalizeQaEnvironments: () => holder.service }));
vi.mock('../effective-model.js', () => ({
  resolveAgentSpawnEngineAndModel: () => ({ engine: 'claude-code', model: 'sonnet' }),
}));
const BASE = 'b'.repeat(40);
const HEAD = 'a'.repeat(40);
vi.mock('./base-drift.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./base-drift.js')>()),
  resolveBaseSha: vi.fn(async () => baseSha),
  inspectBaseDrift: vi.fn(
    async () => holder.drift.shift() ?? { kind: 'clear', reason: 'no_drift' },
  ),
}));
const STALE = { kind: 'stale', overlap: ['src/'], basePaths: [], branchPaths: [], detail: 'moved' };
const CLEAR = { kind: 'clear', reason: 'no_drift', detail: '' };

const STEPS_OK: StepRunResult = { status: 'success', stepResults: [], activeSecondsBilled: 0 };
const STEPS_RED = {
  status: 'failure',
  stepResults: [],
  failedStep: { index: 0, name: 'test', exitCode: 1, outputTail: [] },
  activeSecondsBilled: 0,
} as unknown as StepRunResult;

let baseSha = BASE;
let head: string;
let project: Project;
let sessionId: string;
let card: KanbanCardRow;
/** One entry per environment, by attempt; the last one repeats. */
let boots: EnvironmentRunnerStatus[];
let events: string[];
/** What the environment writes to its log while it boots. */
let bootLog: string[];
/** What the QA agent does once it gets the cases. */
let qaAgent: (run: QaRunRow) => void;
const automationHook = vi.fn();
const handleCancel = vi.fn();
const closeBrowser = vi.fn(async () => true);
const broadcast = vi.fn();
const dispatchFix = vi.fn();
const runGit = vi.fn();

const READY: EnvironmentRunnerStatus = {
  state: 'ready',
  upstream: { host: '10.0.0.4', port: 32111 },
  detail: null,
};
const down = (state: 'failed' | 'lost', detail: string): EnvironmentRunnerStatus => ({
  state,
  upstream: null,
  detail,
});
const BOOTING: EnvironmentRunnerStatus = { state: 'starting', upstream: null, detail: null };

function environmentService(): QaEnvironmentService {
  const refs: string[] = [];
  const runner = {
    kind: 'remote',
    allocateRef: (key: string) => key,
    start: async (req: { ref: string }) => {
      refs.push(req.ref);
      events.push('boot');
      return req.ref;
    },
    status: async (ref: string) => boots[Math.min(refs.indexOf(ref), boots.length - 1)]!,
    readLogs: async (_ref: string, cursor: number) => ({
      lines: bootLog.slice(cursor + 1),
      cursor: bootLog.length - 1,
    }),
    captureContainerLogs: async () => [],
    teardown: async () => {
      events.push('teardown');
      return { confirmed: true, detail: null };
    },
  } as unknown as ManagedEnvironmentRunner;
  return createQaEnvironmentService({
    store: createQaEnvironmentStore(getDb()),
    runner: () => runner,
    resolvers: { preview: async () => ({ spec: { steps: [] } as never, env: {} }) },
    orgId: 'org',
    slots: createQaEnvironmentSlots({ live: () => [] }),
    pollMs: 1,
    launchSettleMs: 5,
    log: () => {},
  });
}

const handleChat = vi.fn(async (_ws: unknown, msg: ChatMessage) => {
  const accepted = msg._acceptTurn?.({ busy: false }) ?? true;
  msg._onUserMessagePersisted?.(accepted);
  const run = accepted && getStmts().getQaRunBySession.get(msg.sessionId!);
  if (run) setTimeout(() => qaAgent(run), 0);
});
const routeDeps = {
  findProject: () => project,
  broadcast,
  handleChat,
  handleCancel,
  getDevServerRuntime: () => null,
  config: {},
  runGit,
} as unknown as FinalizeQaDeps;

/** Record `verdicts` in case order, as the agent does through the API. */
function answer(run: QaRunRow, verdicts: QaVerdict[]): void {
  const cases = getStmts().listQaCasesByPlan.all(run.plan_id);
  verdicts.forEach((v, i) => recordQaResult(run.id, cases[i]!.id, { verdict: v, actual: 'Seen.' }));
  completeQaRunIfCovered(run.id);
  events.push('qa_done');
}

interface Options {
  qa?: FinalizeQaSettings;
  runMode?: FinalizeRunMode;
  triggerSource?: 'ui_button' | 'agent_block';
  checks?: () => Promise<StepRunResult>;
  seams?: Partial<FinalizeQaSeams>;
  deps?: Partial<OrchestratorDeps>;
  signal?: ReturnType<typeof createFinalizeRunSignal>['signal'];
}

function finalize(o: Options = {}): Promise<OrchestratorOutcome> {
  project = { ...project, finalizeQa: o.qa ?? { mode: 'required' } };
  const deps: OrchestratorDeps = {
    config: { personalOAuth: null },
    stmts: getStmts(),
    broadcast,
    runReviewer: vi.fn() as never,
    turnEnd: { subscribe: () => () => undefined },
    pushAndCreatePr: vi.fn() as never,
    dispatchAndWaitForTurnEnd: vi.fn(),
    acquireSource: vi.fn(async () => ({ path: '/work/tree' })) as never,
    resolveHeadSha: async () => head,
    resolveUncommittedChanges: async () => ({ dirty: false, summary: [] }),
    runRebasePhase: vi.fn(async () => ({ kind: 'success', rebaseKind: 'clean' })) as never,
    loadCiConfigFromFile: vi.fn(async () => ({
      ok: true,
      config: { jobs: {} },
    })) as never,
    runReviewerDispatch: vi.fn(async () => ({
      kind: 'success',
      verdict: 'approved',
      threadCount: 0,
      activeSecondsBilled: 0,
    })) as never,
    runJobPhase: vi.fn(async (_deps: unknown, { runId }: { runId: string }) => {
      const result = await (o.checks ?? (async () => STEPS_OK))();
      // The flake gate wants a record of the jobs that ran.
      getDb()
        .prepare(
          `INSERT OR REPLACE INTO finalize_run_jobs (run_id, job_id, state) VALUES (?, 'j', ?)`,
        )
        .run(runId, result.status === 'success' ? 'passed' : 'failed');
      events.push('checks_done');
      return result;
    }) as never,
    dispatchFixMessage: dispatchFix,
    emitRunSummary: vi.fn() as never,
    beginQa: (ctx) =>
      beginFinalizeQa(routeDeps, ctx, {
        readPreviewConfig: async () => ({}) as never,
        waitForRun: (id, opts) => waitForQaRun(id, { ...opts, pollMs: 2 }),
        closeBrowser,
        git: () => async () => {
          throw new Error('no git here');
        },
        ...o.seams,
      }),
    log: () => {},
    ...o.deps,
  };
  return runFinalize(deps, {
    card,
    project,
    branch: 'feature/x',
    headSha: head,
    baseBranch: 'main',
    worktreePath: '/work/tree',
    sessionId,
    triggerSource: o.triggerSource ?? 'ui_button',
    triggeredByUserId: 'u',
    authorName: 'n',
    authorEmail: 'e',
    mode: o.runMode,
    signal: o.signal,
  });
}

const clearRuns = () =>
  getDb().exec(
    'DELETE FROM finalize_run_jobs; DELETE FROM finalize_run_job_attempts; DELETE FROM finalize_runs',
  );
const runs = () =>
  getDb().prepare('SELECT * FROM finalize_runs ORDER BY rowid').all() as FinalizeRunRow[];
const latest = () => runs().at(-1)!;
const outcome = () => parseFinalizeQaOutcome(latest().qa_outcome);
const environments = (): QaEnvironment[] =>
  runs().flatMap((r) =>
    // Rows of the same millisecond come back in no particular order.
    createQaEnvironmentStore(getDb())
      .listForRun(r.id)
      .sort((x, y) => x.attempt - y.attempt),
  );
const qaRuns = () => getDb().prepare('SELECT * FROM qa_runs').all() as QaRunRow[];
const qaSessions = () =>
  getDb().prepare(`SELECT * FROM sessions WHERE agent_id = 'proj-qa'`).all() as SessionRow[];
const phases = () =>
  broadcast.mock.calls
    .map(([e]) => e)
    .filter((e) => e.type === 'finalize_run_phase_changed')
    .map((e) => e.phase);

/** Nothing a round started is still going. */
async function expectNothingLeft(): Promise<void> {
  for (const env of environments()) expect(env.cleanup).not.toBe('none');
  await vi.waitFor(() => expect(environments().every((e) => e.cleanup === 'done')).toBe(true));
  expect(qaRuns().filter((r) => r.status === 'queued' || r.status === 'running')).toEqual([]);
  for (const s of qaSessions()) expect(s.deleted_at).not.toBeNull();
  for (const r of qaRuns()) {
    if (r.session_id) expect(closeBrowser).toHaveBeenCalledWith(`preview:${r.session_id}`);
  }
}

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-phase-'));
  __setSecretCryptoKeyFilePathForTests(path.join(dir, 'key'));
  initDb(dir);
});

beforeEach(() => {
  vi.clearAllMocks();
  getDb().exec(
    `DELETE FROM finalize_qa_plans; DELETE FROM qa_plans; DELETE FROM finalize_qa_environments;
     DELETE FROM finalize_run_steps; DELETE FROM finalize_run_jobs;
     DELETE FROM finalize_run_job_attempts; DELETE FROM finalize_runs; DELETE FROM sessions`,
  );
  project = {
    id: 'proj',
    name: 'Proj',
    cwd: '/tmp/proj',
    browserToolsDefaultEnabled: true,
    agents: [
      { id: 'proj-dev', name: 'Dev', role: 'dev' } as Agent,
      { id: 'proj-qa', name: 'QA', role: 'qa' } as Agent,
    ],
  } as Project;
  const s = getStmts();
  sessionId = randomUUID();
  s.createSession.run(sessionId, 'proj-dev', 'Add cards', 'claude-code', 'sonnet', 1, 0, 1);
  const { board, columns } = getOrCreateBoard(s, 'proj');
  const cardId = randomUUID();
  s.createKanbanCard.run(
    cardId,
    columns[0]!.id,
    board.id,
    'Card adding',
    'Users can add a card.',
    'medium',
    null,
    null,
    null,
    null,
    'owner',
    sessionId,
    0,
  );
  card = s.getKanbanCard.get(cardId) as KanbanCardRow;
  // A plan a person approved, so most tests need no drafting turn.
  const planId = randomUUID();
  s.insertQaPlan.run(planId, 'proj', 'Hand-written', '', '', null, cardId, null, 0, 5, 'person');
  addQaCase(planId, { title: 'Add a card', steps: '1. Go', expected: 'Shown' });
  addQaCase(planId, { title: 'Move a card', steps: '1. Go', expected: 'Moved' });
  approveQaPlan(planId, 'person');

  baseSha = BASE;
  head = HEAD;
  boots = [READY];
  bootLog = [];
  events = [];
  holder.drift = [];
  holder.service = environmentService();
  qaAgent = (run) => answer(run, ['pass', 'pass']);
  dispatchFix.mockResolvedValue({ outcome: 'stalled_no_response', messageId: 'm' });
  setReadyToPushAutomationHook(automationHook);
});

afterEach(() => {
  setReadyToPushAutomationHook(null);
  vi.restoreAllMocks();
  getDb().exec('DROP TRIGGER IF EXISTS no_qa_outcome');
});

describe('a passing round', () => {
  it('boots next to the checks, tests after them, and stores the pass before parking', async () => {
    let finishChecks!: () => void;
    const checks = () => new Promise<StepRunResult>((r) => (finishChecks = () => r(STEPS_OK)));
    let storedWhenParked: string | null | undefined;
    broadcast.mockImplementation((e: { type: string; status?: string }) => {
      if (e.status === 'ready_to_push') storedWhenParked ??= latest().qa_outcome;
    });
    const done = finalize({ checks });
    await vi.waitFor(() => expect(environments()[0]?.status).toBe('ready'));
    expect(qaRuns()).toEqual([]);
    expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: 'in_progress' });
    finishChecks();

    expect((await done).kind).toBe('ready_to_push');
    expect(events.slice(0, 3)).toEqual(['boot', 'checks_done', 'qa_done']);
    expect(outcome()).toMatchObject({
      status: 'passed',
      mode: 'required',
      headSha: HEAD,
      testedHeadSha: HEAD,
      qaRunId: qaRuns()[0]!.id,
      environmentId: environments()[0]!.id,
    });
    expect(parseFinalizeQaOutcome(storedWhenParked)?.status).toBe('passed');
    expect(phases().filter((p) => p === 'qa' || p === 'tasks')).toEqual(['tasks', 'qa']);
    expect(automationHook).toHaveBeenCalledTimes(1);
    await expectNothingLeft();
  });

  it('does not use up the active-time budget', async () => {
    await finalize({ deps: { budgetSeconds: 1 } });
    expect(latest()).toMatchObject({ status: 'ready_to_push', active_seconds_consumed: 0 });
  });
});

describe('projects without a QA stage', () => {
  it('looks nothing up when the setting is off', async () => {
    const never = () => {
      throw new Error('called');
    };
    const seams = {
      environments: never,
      readPreviewConfig: never,
      preparePlan: never,
      launch: never,
      git: never,
    } as unknown as Partial<FinalizeQaSeams>;
    await finalize({ qa: { mode: 'off', maxCases: 3 }, seams });
    expect(latest()).toMatchObject({ status: 'ready_to_push', qa_outcome: null });
    expect(phases()).not.toContain('qa');
    expect(automationHook).toHaveBeenCalledTimes(1);
  });

  it('records why QA was skipped, and lets automation go on', async () => {
    await finalize({ seams: { readPreviewConfig: async () => null } });
    expect(outcome()).toMatchObject({ status: 'skipped', reasonCode: 'no_environment' });
    expect(automationHook).toHaveBeenCalledTimes(1);
    expect(environments()).toEqual([]);
  });

  it('does not take unreadable preview settings for a choice', async () => {
    const readPreviewConfig = async () => {
      throw new Error('deploy.yaml: bad indentation');
    };
    await finalize({ seams: { readPreviewConfig } });
    expect(outcome()).toMatchObject({
      status: 'not_verified',
      reasonCode: 'preview_config_unreadable',
    });
    expect(automationHook).not.toHaveBeenCalled();
  });

  it('skips a review-only run without showing the phase', async () => {
    await finalize({ runMode: 'review' });
    expect(outcome()).toMatchObject({ status: 'skipped', reasonCode: 'review_only_run' });
    expect(phases()).not.toContain('qa');
    expect(environments()).toEqual([]);
  });
});

const qaNotes = () =>
  (
    getDb()
      .prepare(
        `SELECT content FROM messages WHERE session_id = ? AND (content LIKE 'Finalize QA%' OR content LIKE '%phase=qa%')`,
      )
      .all(sessionId) as { content: string }[]
  ).map((m) => m.content);

describe('what an outcome does to automation', () => {
  it.each([
    ['failed', ['pass', 'fail'], 'cases_failed', 'failed', 'nothing is pushed'],
    ['failed', ['needs_change', 'blocked'], 'cases_failed', 'failed', 'nothing is pushed'],
    [
      'not_verified',
      ['pass', 'blocked'],
      'cases_blocked',
      'ready_to_push',
      'nothing is pushed or merged automatically',
    ],
  ] as const)('%s for %j', async (status, verdicts, reasonCode, end, note) => {
    qaAgent = (run) => answer(run, [...verdicts]);
    // No fix rounds: failures are only reported.
    await finalize({ qa: { mode: 'required', maxFixRounds: 0 } });
    expect(latest().status).toBe(end);
    expect(outcome()).toMatchObject({ status, reasonCode });
    expect(automationHook).not.toHaveBeenCalled();
    expect(qaNotes()).toEqual([expect.stringContaining(note)]);

    // The same result in advisory mode holds nothing back.
    clearRuns();
    await finalize({ qa: { mode: 'advisory', maxFixRounds: 0 } });
    expect(dispatchFix).not.toHaveBeenCalled();
    expect(outcome()).toMatchObject({ status, mode: 'advisory' });
    expect(automationHook).toHaveBeenCalledTimes(1);
  });

  it('fails closed when a required result cannot be stored, and only then', async () => {
    getDb().exec(`CREATE TRIGGER no_qa_outcome BEFORE UPDATE OF qa_outcome ON finalize_runs
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await finalize({ qa: { mode: 'advisory' } })).toMatchObject({ kind: 'ready_to_push' });
    clearRuns();
    expect(await finalize()).toMatchObject({ kind: 'failed', status: 'infra_error' });
    expect(runs().map((r) => r.status)).not.toContain('ready_to_push');
    await expectNothingLeft();
  });
});

describe('the environment', () => {
  it('is replaced once when the machine is lost', async () => {
    boots = [down('lost', 'spot'), READY];
    await finalize();
    expect(environments().map((e) => e.attempt)).toEqual([1, 2]);
    expect(outcome()?.status).toBe('passed');
    await expectNothingLeft();
  });

  it('is not verified when it is lost again', async () => {
    boots = [down('lost', 'spot')];
    await finalize();
    expect(environments()).toHaveLength(2);
    expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: 'environment_lost' });
  });

  it('fails the change when the app does not start', async () => {
    boots = [down('failed', 'migrate exited with 1')];
    await finalize();
    expect(environments()).toHaveLength(1);
    expect(outcome()).toMatchObject({ status: 'failed', reasonCode: 'environment_failed' });
    expect(outcome()!.reason).toContain('migrate exited with 1');
  });

  it('distrusts verdicts from a machine that died under the test', async () => {
    let first = true;
    qaAgent = (run) => {
      if (!first) return answer(run, ['pass', 'pass']);
      first = false;
      boots = [down('lost', 'spot'), READY];
      answer(run, ['fail', 'blocked']);
    };
    await finalize();
    expect(qaRuns()).toHaveLength(2);
    expect(outcome()?.status).toBe('passed');
    await expectNothingLeft();
  });

  it.each([
    ['a failure', ['fail', 'needs_change'], 30],
    ['a failure and then silence', ['fail'], 1],
  ] as const)('is never the change at fault when both machines die after %s', async (...args) => {
    const [, verdicts, timeoutMinutes] = args;
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) =>
      real(fn, ms === 60_000 ? 30 : ms)) as typeof setTimeout);
    boots = [READY, READY];
    let tests = 0;
    qaAgent = (run) => {
      boots[tests++] = down('lost', 'spot');
      answer(run, [...verdicts]);
    };
    await finalize({ qa: { mode: 'required', timeoutMinutes } });
    expect(qaRuns()).toHaveLength(2);
    expect(outcome()).toMatchObject({
      status: 'not_verified',
      reasonCode: 'environment_lost',
      qaRunId: qaRuns()[1]!.id,
    });
    await expectNothingLeft();
  });

  it('is a new one in every round, each with its own replacement', async () => {
    process.env.FINALIZE_MAX_SAME_SHA_RERUNS = '5';
    dispatchFix.mockResolvedValue({ outcome: 'turn_ended', messageId: 'm' });
    // Two red rounds at one commit, then a green one that loses its first machine.
    boots = [READY, READY, down('lost', 'spot'), READY];
    let round = 0;
    const checks = async () => {
      round += 1;
      if (round === 3) return STEPS_OK;
      await vi.waitFor(() => expect(environments()[round - 1]?.status).toBe('ready'));
      return STEPS_RED;
    };
    try {
      await finalize({ checks });
    } finally {
      delete process.env.FINALIZE_MAX_SAME_SHA_RERUNS;
    }
    expect(environments().map((e) => [e.headSha, e.attempt])).toEqual(
      [1, 2, 3, 4].map((n) => [HEAD, n]),
    );
    expect(outcome()).toMatchObject({ status: 'passed', round: 3 });
    expect(qaRuns()).toHaveLength(1);
    await expectNothingLeft();
  });

  it('is cancelled when there turns out to be nothing to test', async () => {
    getDb().exec('DELETE FROM qa_plans');
    boots = [BOOTING];
    runGit.mockImplementation(async (args: string[]) => {
      if (args[0] === 'merge-base') return { stdout: BASE };
      if (args.includes('--raw')) return { stdout: ':100644 100644 1 2 M\0README.md\0' };
      return { stdout: '' };
    });
    await finalize();
    expect(outcome()).toMatchObject({
      status: 'nothing_to_test',
      reason: 'Only documentation changed.',
    });
    expect(automationHook).toHaveBeenCalledTimes(1);
    await expectNothingLeft();
  });
});

describe('a failed round goes back to the session', () => {
  const commit = () => (head = randomUUID().replaceAll('-', '').padEnd(40, '0'));
  /** What the session agent does with its fix turn; default: commit. */
  const fixTurns = (...turns: Array<() => unknown>) => {
    let n = 0;
    dispatchFix.mockImplementation(async () => {
      const turn = turns[Math.min(n++, turns.length - 1)] ?? commit;
      const result = await turn();
      return typeof result === 'object' && result
        ? result
        : { outcome: 'turn_ended', messageId: 'm' };
    });
  };
  const sent = () => dispatchFix.mock.calls.map(([, opts]) => opts);
  const failing = (run: QaRunRow) => answer(run, ['pass', 'fail']);

  it('fails, is fixed with a commit, passes, and is ready to push', async () => {
    let endTurn!: (outcome: 'turn_ended') => void;
    const spawned: string[] = [];
    let round = 0;
    qaAgent = (run) => answer(run, round++ === 0 ? ['pass', 'fail'] : ['pass', 'pass']);
    const cards = () =>
      (getDb().prepare('SELECT COUNT(*) AS n FROM kanban_cards').get() as { n: number }).n;
    const before = cards();
    await finalize({
      deps: {
        dispatchFixMessage: undefined,
        turnEnd: {
          subscribe: (_id, onEnd) => {
            endTurn = onEnd;
            return () => undefined;
          },
        },
        spawnFixTurn: async ({ body }) => {
          spawned.push(body);
          expect(latest()).toMatchObject({ status: 'dispatching', phase: 'qa' });
          expect(environments()[0]!.cleanup).not.toBe('none');
          commit();
          setTimeout(() => endTurn('turn_ended'), 0);
          return { spawned: true };
        },
      },
    });

    expect(latest()).toMatchObject({ status: 'ready_to_push', validated_head_sha: head });
    expect(outcome()).toMatchObject({ status: 'passed', headSha: head, round: 2, fixRounds: 1 });
    expect(automationHook).toHaveBeenCalledTimes(1);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toContain(`1 of 2 QA cases failed at commit ${HEAD.slice(0, 12)}`);
    expect(spawned[0]).toContain('QA fix round 1 of 3');
    expect(spawned[0]).toContain('Case 2: "Move a card" (failed)');
    expect(spawned[0]).not.toContain('Case 1: "Add a card"');
    // The session shows the same text.
    expect(qaNotes()).toEqual([spawned[0]]);

    // The same plan again on the new commit, the failed case first.
    const [first, second] = qaRuns();
    expect(second).toMatchObject({ plan_id: first!.plan_id, head_sha: head, scope: 'full' });
    const seeds = handleChat.mock.calls.map(([, m]) => m.content);
    expect(seeds).toHaveLength(2);
    expect(seeds[0]!.indexOf('Add a card')).toBeLessThan(seeds[0]!.indexOf('Move a card'));
    expect(seeds[1]!.indexOf('Move a card')).toBeLessThan(seeds[1]!.indexOf('Add a card'));

    // Neither finding cards nor a rerun of the plan on its own.
    expect(cards()).toBe(before);
    expect(evaluateQaAutoRerun(first!.plan_id)).toMatchObject({ kind: 'idle' });
    await expectNothingLeft();
  });

  it.each([
    ['required', 'failed', 0],
    ['advisory', 'ready_to_push', 1],
  ] as const)('%s mode ends %s once the rounds are used up', async (mode, status, pushes) => {
    fixTurns(commit);
    qaAgent = failing;
    await finalize({ qa: { mode, maxFixRounds: 2 } });
    expect(sent()).toHaveLength(2);
    expect(qaRuns()).toHaveLength(3);
    expect(latest().status).toBe(status);
    if (mode === 'required') expect(latest().failure_reason).toBe('qa_failed');
    expect(automationHook).toHaveBeenCalledTimes(pushes);
    expect(outcome()).toMatchObject({ status: 'failed', headSha: head, fixRounds: 2 });
    expect(qaNotes()).toEqual([
      expect.stringMatching(/failed after 2 fix rounds\. 1 of 2 cases failed: Move a card\./),
    ]);
    const note = qaPrNote(latest(), head);
    expect(note).toContain('after 2 fix rounds');
    expect(note).toContain('Move a card');
    await expectNothingLeft();
  });

  it('counts the rounds over infrastructure retries', async () => {
    fixTurns(commit);
    qaAgent = failing;
    let checks = 0;
    await finalize({
      qa: { mode: 'advisory', maxFixRounds: 2 },
      checks: async () => {
        checks += 1;
        if (checks === 2) throw new Error('runner gone');
        return STEPS_OK;
      },
    });
    expect(runs()).toHaveLength(2);
    expect(sent().map((o) => o.trigger.qa.fixRound)).toEqual([1, 2]);
    expect(latest().status).toBe('ready_to_push');
  });

  it('sends the failing step and the real error when the app does not start', async () => {
    boots = [down('failed', '"Migrate" failed (exit 1).'), READY];
    bootLog = [
      '==> Build',
      'Error: from an earlier step',
      '==> Migrate',
      'applying 0042_add_owner',
      "Error: column 'owner' does not exist",
      ...Array.from({ length: 100 }, (_, i) => `db | checkpoint ${i}`),
    ];
    fixTurns(commit);
    await finalize();
    expect(latest().status).toBe('ready_to_push');
    expect(sent()).toHaveLength(1);
    const body = composeDispatchBody(sent()[0].trigger);
    expect(body).toContain('the app did not start');
    expect(body).toContain('no QA case ran');
    expect(body).toContain('Failing step:\n> Migrate');
    expect(body.indexOf("> Error: column 'owner' does not exist")).toBeGreaterThan(0);
    expect(body.indexOf("> Error: column 'owner'")).toBeLessThan(body.indexOf('Last lines'));
    expect(body).toContain('checkpoint 99');
    expect(body).not.toContain('from an earlier step');
  });

  describe('advisory mode never fails the run over the fix turn', () => {
    const quiet = () => undefined;
    it.each([
      ['makes no commit', quiet],
      ['never starts', () => ({ outcome: 'spawn_failed', messageId: 'm' })],
      ['stalls', () => ({ outcome: 'stalled_no_response', messageId: 'm' })],
      [
        'cannot be sent',
        () => {
          throw new Error('disk full');
        },
      ],
    ] as const)('when it %s', async (_why, turn) => {
      fixTurns(turn);
      qaAgent = failing;
      await finalize({ qa: { mode: 'advisory' }, deps: { maxFixRedispatches: 0 } });
      expect(sent()).toHaveLength(1);
      expect(sent()[0].parkOnStall).toBe(false);
      expect(latest()).toMatchObject({ status: 'ready_to_push', validated_head_sha: HEAD });
      expect(outcome()).toMatchObject({ status: 'failed', fixRounds: 1 });
      expect(automationHook).toHaveBeenCalledTimes(1);
      expect(qaRuns()).toHaveLength(1);
    });

    it('asks once for work the turn left uncommitted', async () => {
      let round = 0;
      qaAgent = (run) => answer(run, round++ === 0 ? ['pass', 'fail'] : ['pass', 'pass']);
      fixTurns(quiet, commit);
      await finalize({
        qa: { mode: 'advisory' },
        deps: { resolveUncommittedChanges: async () => ({ dirty: true, summary: [' M a.ts'] }) },
      });
      expect(sent()[1].bodyOverride).toContain('Commit these changes');
      expect(sent()[1].bodyOverride).not.toContain('fix_no_progress');
      expect(outcome()).toMatchObject({ status: 'passed', headSha: head, fixRounds: 1 });
    });

    it('starts a new active-time window for the new commit', async () => {
      let round = 0;
      qaAgent = (run) => answer(run, round++ === 0 ? ['pass', 'fail'] : ['pass', 'pass']);
      fixTurns(() => {
        getStmts().updateFinalizeRunActiveSeconds.run(5000, latest().id);
        commit();
      });
      await finalize({ qa: { mode: 'advisory' }, deps: { budgetSeconds: 60 } });
      expect(latest().status).toBe('ready_to_push');
    });
  });

  it('leaves a required run without a commit to the no-progress guard', async () => {
    fixTurns(() => undefined);
    qaAgent = failing;
    await finalize();
    expect(latest()).toMatchObject({ status: 'failed', failure_reason: 'fix_no_progress' });
  });

  it.each(['required', 'advisory'] as const)('Stop during the fix turn, %s', async (mode) => {
    const { signal, abort } = createFinalizeRunSignal();
    fixTurns(() => {
      abort();
      return { outcome: 'cancelled', messageId: 'm' };
    });
    qaAgent = failing;
    expect((await finalize({ qa: { mode }, signal })).kind).toBe('cancelled');
    expect(automationHook).not.toHaveBeenCalled();
    await expectNothingLeft();
  });

  it('ends the run when a person stops the fix turn itself', async () => {
    fixTurns(() => ({
      outcome: 'spawn_failed',
      messageId: 'm',
      terminationReason: 'user_cancel',
    }));
    qaAgent = failing;
    await finalize({ qa: { mode: 'advisory' } });
    expect(latest()).toMatchObject({ status: 'failed', failure_reason: 'dispatch_failure' });
  });
});

describe('every way out stops what the round started', () => {
  const never = () => new Promise<never>(() => {});

  it('the QA agent hangs past the time limit', async () => {
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) =>
      real(fn, ms === 60_000 ? 30 : ms)) as typeof setTimeout);
    qaAgent = (run) => answer(run, ['pass']);
    await finalize({ qa: { mode: 'required', timeoutMinutes: 1 } });
    expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: 'timeout' });
    expect(handleCancel).toHaveBeenCalledWith(qaRuns()[0]!.session_id);
    await expectNothingLeft();
  });

  it('a drafting turn chat never accepts or refuses', async () => {
    getDb().exec('DELETE FROM qa_plans');
    boots = [BOOTING];
    runGit.mockImplementation(async (args: string[]) => ({
      stdout: args.includes('--raw') ? ':100644 100644 1 2 M\0src/a.ts\0' : BASE,
    }));
    handleChat.mockImplementationOnce(() => never());
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) =>
      real(fn, ms === PLAN_LIMIT_MS ? 50 : ms)) as typeof setTimeout);
    expect((await finalize({ qa: { mode: 'advisory' } })).kind).toBe('ready_to_push');
    expect(handleChat).toHaveBeenCalledTimes(1);
    expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: 'timeout' });
    expect(qaSessions()).toHaveLength(1);
    expect(handleCancel).toHaveBeenCalledWith(qaSessions()[0]!.id);
    await expectNothingLeft();
  });

  it('a failure seen before the time limit still counts', async () => {
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) =>
      real(fn, ms === 60_000 ? 30 : ms)) as typeof setTimeout);
    qaAgent = (run) => answer(run, ['fail']);
    await finalize({ qa: { mode: 'advisory', timeoutMinutes: 1 } });
    expect(outcome()?.status).toBe('failed');
  });

  it('Stop while the app boots', async () => {
    boots = [BOOTING];
    const { signal, abort } = createFinalizeRunSignal();
    const done = finalize({ signal });
    await vi.waitFor(() => expect(environments()[0]?.launchedAt).toBeTruthy());
    abort();
    expect((await done).kind).toBe('cancelled');
    expect(environments()[0]).toMatchObject({ status: 'stopped', stopReason: 'cancelled' });
    await expectNothingLeft();
  });

  it('Stop while the QA agent tests', async () => {
    const { signal, abort } = createFinalizeRunSignal();
    qaAgent = () => abort();
    expect((await finalize({ signal })).kind).toBe('cancelled');
    expect(qaRuns()[0]!.status).toBe('cancelled');
    expect(handleCancel).toHaveBeenCalledWith(qaRuns()[0]!.session_id);
    expect(automationHook).not.toHaveBeenCalled();
    await expectNothingLeft();
  });

  it('an exception in the stage', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const launch = async () => {
      throw new Error('boom');
    };
    await finalize({ qa: { mode: 'advisory' }, seams: { launch } });
    expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: 'error' });
    expect(automationHook).toHaveBeenCalledTimes(1);
    await expectNothingLeft();
  });

  it('checks that fail, before the fix turn starts', async () => {
    dispatchFix.mockImplementationOnce(async () => {
      expect(environments()[0]!.cleanup).not.toBe('none');
      expect(outcome()).toMatchObject({ reasonCode: 'round_ended' });
      head = 'c'.repeat(40);
      return { outcome: 'turn_ended', messageId: 'm' };
    });
    let round = 0;
    const checks = async () => {
      if (++round > 1) return STEPS_OK;
      await vi.waitFor(() => expect(environments()[0]?.status).toBe('ready'));
      return STEPS_RED;
    };
    await finalize({ checks });
    expect(runs()).toHaveLength(1);
    expect(outcome()).toMatchObject({ status: 'passed', headSha: head, round: 2 });
    expect(qaRuns()).toHaveLength(1);
    await expectNothingLeft();
  });

  it('a terminal during the checks, with the drafting turn still going', async () => {
    getDb().exec('DELETE FROM qa_plans');
    boots = [BOOTING];
    runGit.mockImplementation(async (args: string[]) => ({
      stdout: args.includes('--raw') ? ':100644 100644 1 2 M\0src/a.ts\0' : BASE,
    }));
    const checks = async () => {
      await vi.waitFor(() => expect(qaSessions()).toHaveLength(1));
      throw new Error('runner gone');
    };
    process.env.FINALIZE_MAX_INFRA_RETRY_GENERATIONS = '1';
    try {
      expect((await finalize({ checks })).kind).toBe('failed');
    } finally {
      delete process.env.FINALIZE_MAX_INFRA_RETRY_GENERATIONS;
    }
    expect(handleCancel).toHaveBeenCalled();
    await expectNothingLeft();
  });

  it('a Hub restart: the usual interrupted-run path leaves nothing going', async () => {
    const { signal, abort } = createFinalizeRunSignal();
    let testing!: () => void;
    const started = new Promise<void>((r) => (testing = r));
    qaAgent = () => testing();
    // The old process's orchestrator never hears back.
    const lost = finalize({ signal, seams: { waitForRun: never } });
    await started;
    const [qaRun] = qaRuns();
    expect(latest()).toMatchObject({ status: 'running', phase: 'qa' });

    // A leftover queued step, and hours without progress: still not stuck.
    getDb().prepare('UPDATE finalize_runs SET started_at = 1, phase_changed_at = 1').run();
    getDb()
      .prepare(
        `INSERT INTO finalize_run_steps (run_id, step_index, name, state) VALUES (?, 0, 's', 'queued')`,
      )
      .run(latest().id);
    const sweep = await runStuckRunReaper({ stmts: getStmts(), broadcast, isLive: () => true });
    expect(sweep.reaped).toEqual([]);

    unbindQaEnvironmentRun(qaRun!.id, qaRun!.session_id);
    expect(failStuckFinalizeRunsOnBoot(getStmts()).map((r) => r.runId)).toEqual([latest().id]);
    await environmentService().reconcile();
    createQaEnvironmentRunRecovery(routeDeps as unknown as QaRunFinishedDeps, () => [
      { orgId: 'org', handle: currentDbHandle(), error: null },
    ])();
    expect(latest()).toMatchObject({ status: 'infra_error', phase: null });
    expect(environments()[0]!.cleanup).toBe('done');
    expect(qaRuns()[0]!.status).toBe('failed');
    expect(qaSessions()[0]!.deleted_at).not.toBeNull();
    expect(outcome()?.status).toBe('not_verified');

    abort();
    await lost;
  });
});

describe('launch refusals are never the change at fault', () => {
  it.each(['org_changed', 'environment_unavailable'] as const)('%s', async (code) => {
    const launch: typeof launchQaRun = async () => ({ ok: false, status: 409, code, error: 'No.' });
    await finalize({ seams: { launch } });
    expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: code });
    await expectNothingLeft();
  });
});

describe('a pass after the base moved', () => {
  const NEW_BASE = 'd'.repeat(40);
  const NEW_HEAD = 'e'.repeat(40);
  const git = (branchDiff: (h: string) => string, moved: string) => () => async (args: string[]) =>
    args.includes('--name-only') ? moved : branchDiff(args.at(-1)!);
  const same = () => ':100644 100644 1 2 M\0src/a.ts\0';

  async function rebaseAfterQa(seam: FinalizeQaSeams['git']): Promise<void> {
    // Clear before QA, moved while it ran.
    holder.drift = [CLEAR, STALE];
    qaAgent = (run) => {
      answer(run, ['pass', 'pass']);
      head = NEW_HEAD;
      baseSha = NEW_BASE;
    };
    const resolveHeadSha = vi.fn(async () => head);
    // The gate after QA must still see the validated commit.
    resolveHeadSha
      .mockResolvedValueOnce(HEAD)
      .mockResolvedValueOnce(HEAD)
      .mockResolvedValueOnce(HEAD);
    await finalize({ seams: { git: seam }, deps: { resolveHeadSha } });
  }

  it('is kept when only a rebase lies between', async () => {
    await rebaseAfterQa(git(same, 'src/other.ts\0'));
    expect(qaRuns()).toHaveLength(1);
    expect(outcome()).toMatchObject({
      status: 'passed',
      headSha: NEW_HEAD,
      testedHeadSha: HEAD,
      qaRunId: qaRuns()[0]!.id,
    });
    expect(automationHook).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the branch diff changed', git((h) => `${h}\0src/a.ts\0`, 'src/other.ts\0')],
    ['the base touched the same file', git(same, 'src/a.ts\0')],
  ])('is tested again when %s', async (_why, seam) => {
    await rebaseAfterQa(seam);
    expect(qaRuns()).toHaveLength(2);
    expect(outcome()).toMatchObject({ status: 'passed', testedHeadSha: NEW_HEAD });
  });

  it('is not tested when the base had moved already', async () => {
    holder.drift = [STALE, STALE];
    const resolveHeadSha = vi.fn(async () => NEW_HEAD);
    resolveHeadSha
      .mockResolvedValueOnce(HEAD)
      .mockResolvedValueOnce(HEAD)
      .mockResolvedValueOnce(HEAD);
    await finalize({ deps: { resolveHeadSha } });
    expect(qaRuns()).toHaveLength(1);
    expect(outcome()).toMatchObject({ headSha: NEW_HEAD, round: 2 });
  });

  it('is reused by an automatic run of the session, but not when a person runs it', async () => {
    await finalize();
    getDb().prepare(`UPDATE qa_plans SET approved_at = '2020-01-01 00:00:00'`).run();
    head = NEW_HEAD;
    baseSha = NEW_BASE;
    const seams = { git: git(same, 'src/other.ts\0') };
    await finalize({ seams, triggerSource: 'agent_block' });
    expect(outcome()).toMatchObject({ testedHeadSha: HEAD, headSha: NEW_HEAD });
    head = 'f'.repeat(40);
    await finalize({ seams });
    expect(outcome()).toMatchObject({ testedHeadSha: head });
  });
});

describe('judgeQaResults', () => {
  const cases = [{ id: '1', title: 'One' }];
  it('needs a verdict for every case', () => {
    expect(judgeQaResults({ cases, results: [], runStatus: 'passed' }).status).toBe('not_verified');
  });
  it('does not blame the change when a person cancels the QA run', () => {
    expect(judgeQaResults({ cases, results: [], runStatus: 'cancelled' })).toMatchObject({
      status: 'not_verified',
      reasonCode: 'run_cancelled',
    });
  });
});
