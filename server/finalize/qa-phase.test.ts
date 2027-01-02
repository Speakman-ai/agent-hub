/**
 * The QA stage end to end: the real orchestrator, stage, environment service,
 * plan source and QA run launch on a real database. Only git, the machine the
 * environment boots on and the agents' chat turns are fakes.
 */
import '../test/setup.js';
import { randomUUID } from 'crypto';
import { mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetBrowserRegistryForTests,
  incrementBrowserToolOpEntered,
  notifyBrowserToolOpEnded,
} from '../browser.js';
import {
  acceptanceCaseTargetForSession,
  approveAcceptanceCases,
  editAcceptanceCases,
} from '../card-acceptance-cases.js';
import { getDb, getStmts, initDb } from '../db.js';
import { insertOldQaData, oldQaColumns } from '../test/old-qa-data.js';
import { createReleasedDatabase } from '../test/released-database.js';
import { createQaEnvironmentRunRecovery, waitForQaRun } from '../qa-environment-runs.js';
import { currentDbHandle } from '../db.js';
import {
  createQaEnvironment,
  finalizeQaCredentials,
  updateQaEnvironment,
} from '../qa-environments.js';
import {
  QA_LOGIN_RETRY_MS,
  noteAccountLogin,
  qaLoginBlock,
  refusedQaLogins,
  reportQaSignIn,
} from '../qa-logins.js';
import { QA_LOGIN_SCHEMA } from '../qa-login-schema.js';
import { noteTypedText } from '../qa-run-credentials.js';
import { launchQaRun } from '../qa-run-launch.js';
import { listVideoParts } from '../qa-run-video-store.js';
import { fakePage, fakeWebm, openFakeBrowser } from '../qa-run-video.testkit.js';
import { unbindQaEnvironmentRun } from '../qa-run-preview-target.js';
import {
  addQaCase,
  approveQaPlan,
  cancelQaRun,
  completeQaRunIfCovered,
  qaRunCaseIds,
  recordQaResult,
  recordRemainingQaResults,
} from '../qa-status.js';
import { getOrCreateBoard } from '../routes/board.js';
import { __setSecretCryptoKeyFilePathForTests, encryptSecret } from '../secret-crypto.js';
import { loadQaReport } from './qa-report.js';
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
import {
  isFinalizeQaHubFault,
  parseFinalizeQaOutcome,
  type FinalizeQaSettings,
} from '../../shared/utils/finalizeQa.js';
import { failStuckFinalizeRunsOnBoot } from './boot-recovery.js';
import { listQaHistory, loadQaHistoryDetail } from './qa-history.js';
import { composeDispatchBody } from './fix-dispatch.js';
import { loadFinalizeQaReport } from './qa-fix-findings.js';
import {
  runFinalize,
  setReadyToPushAutomationHook,
  type OrchestratorDeps,
  type OrchestratorOutcome,
} from './orchestrator.js';
import {
  finalizeQaRoundView,
  parseFinalizeQaRoundMetadata,
  type FinalizeQaProgress,
} from '../../shared/utils/finalizeQaProgress.js';
import { qaPrNote } from './qa-outcome.js';
import {
  isFinalizeQaRunSession,
  loadFinalizeQaProgress,
  watchableQaSession,
} from './qa-progress.js';
import { createQaEnvironmentSlots } from './qa-environment-slots.js';
import { createQaEnvironmentStore, type QaEnvironment } from './qa-environment-store.js';
import { createQaEnvironmentService, type QaEnvironmentService } from './qa-environment.js';
import {
  beginFinalizeQa,
  PLAN_LIMIT_MS,
  type FinalizeQaDeps,
  type FinalizeQaSeams,
} from './qa-phase.js';
import { prepareFinalizeQaPlan } from './qa-plan-source.js';
import { listQaFixOpenFindings } from './qa-fix-open-findings.js';
import { recordReviewRound } from './review-history.js';
import { lateFindingNote, deferredFindingNote } from './late-finding-note.js';
import { runChain } from './late-finding-follow-up.js';
import { createFinalizeRunSignal } from './run-abort-registry.js';
import { runStuckRunReaper } from './stuck-run-reaper.js';
import type { StepRunResult } from './step-runner.js';

const holder = vi.hoisted(() => ({
  service: null as unknown,
  drift: [] as unknown[],
  /** Jobs each push gate finds due on a base that merges cleanly. */
  cleanMergeJobs: [] as (string[] | null)[],
  /** What the QA browser recorded: null when nothing was. */
  requests: null as unknown[] | null,
}));
vi.mock('../browser-devtools.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../browser-devtools.js')>()),
  recordedPreviewTraffic: () =>
    holder.requests && {
      requests: holder.requests,
      consoleErrors: [],
      readBody: async (id: number) =>
        (holder.requests as Array<{ id: number; body?: string }>).find((r) => r.id === id)?.body ??
        null,
    },
}));
/** Every file of a run's video is complete before its environment goes. */
const finishVideos = vi.hoisted(() => vi.fn(async (_ids: ReadonlyArray<string | null>) => {}));
vi.mock('../qa-run-video.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../qa-run-video.js')>()),
  finishQaRunVideos: finishVideos,
}));
vi.mock('./qa-environment-setup.js', () => ({ finalizeQaEnvironments: () => holder.service }));
vi.mock('./qa-fix-findings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./qa-fix-findings.js')>();
  return { ...actual, loadFinalizeQaReport: vi.fn(actual.loadFinalizeQaReport) };
});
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
vi.mock('./clean-merge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./clean-merge.js')>()),
  planCleanMergeJobs: async () => holder.cleanMergeJobs.shift() ?? null,
}));
vi.mock('./drift-carry-over.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./drift-carry-over.js')>();
  type Args = Parameters<typeof actual.judgeCarryOver>[0];
  return {
    ...actual,
    judgeCarryOver: async (args: Args) =>
      args.cleanMergeJobs
        ? { kind: 'judged', action: { kind: 'rerun_fast', keeps: () => true, detail: '' } }
        : actual.judgeCarryOver(args),
  };
});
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

/** The `preview:` settings at the commit; null tests the dev server instead. */
let preview: { compose: string; steps: Array<{ name: string; run: string }> } | null;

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

function environmentService(
  live: Array<{ orgId: string; projectId: string }> = [],
): QaEnvironmentService {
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
    resolvers: {
      preview: async () => ({ spec: { steps: [] } as never, env: {} }),
      dev_server: async () => ({ spec: { steps: [] } as never, env: {} }),
    },
    orgId: 'org',
    slots: createQaEnvironmentSlots({
      live: () => live,
      limits: () => ({ perProject: 1, perHub: 20, waitMs: 60_000 }),
    }),
    pollMs: 1,
    launchSettleMs: 5,
    log: () => {},
  });
}

/** Acceptance cases approved before the build, on the card of the session. */
function approveCases(...titles: string[]): void {
  const target = acceptanceCaseTargetForSession(sessionId, 'proj');
  editAcceptanceCases({}, target, {
    cases: titles.map((title) => ({ title, steps: '1. Go', expected: 'Shown' })),
  });
  approveAcceptanceCases({}, target, { approver: { by: 'user', userId: 'u' } });
}

let planId: string;
/** The real thing, for a run that already has its cases while their plan is there. */
const plannedCases: FinalizeQaSeams['preparePlan'] = (deps, req) => {
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO finalize_qa_plans
         (family_run_id, project_id, session_id, status, source, plan_id, head_sha)
       SELECT ?, 'proj', ?, 'plan', 'agent', id, ? FROM qa_plans WHERE id = ?`,
    )
    .run(runChain(getStmts(), req.runId)[0]!, req.sessionId, req.headSha, planId);
  return prepareFinalizeQaPlan(deps, req);
};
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

/** A second attempt at the cases that failed. */
const isRecheck = (run: QaRunRow) => run.scope === 'failed_only';

/**
 * Record `verdicts` in case order, as the agent does through the API. A second
 * attempt covers fewer cases; it records the ones in its scope.
 */
function answer(run: QaRunRow, verdicts: readonly QaVerdict[], actual = 'Seen.'): void {
  const cases = getStmts().listQaCasesByPlan.all(run.plan_id);
  const scope = qaRunCaseIds(run);
  verdicts.forEach((verdict, i) => {
    if (scope.includes(cases[i]!.id)) recordQaResult(run.id, cases[i]!.id, { verdict, actual });
  });
  completeQaRunIfCovered(run.id);
  events.push('qa_done');
}

/** One list of verdicts per tested round, the same in both attempts; the last one repeats. */
function rounds(...lists: QaVerdict[][]): (run: QaRunRow) => void {
  let n = -1;
  return (run) => {
    if (!isRecheck(run)) n += 1;
    answer(run, lists[Math.min(n, lists.length - 1)]!);
  };
}

interface Options {
  qa?: FinalizeQaSettings;
  runMode?: FinalizeRunMode;
  continueRunId?: string;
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
        readPreviewConfig: async () => preview as never,
        waitForRun: (id, opts) => waitForQaRun(id, { ...opts, pollMs: 2 }),
        preparePlan: plannedCases,
        closeBrowser,
        progressIntervalMs: 1,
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
    ...(o.continueRunId ? { continueRunId: o.continueRunId, attempt: 2 } : {}),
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
/** Without the second attempts. */
const qaTests = () => qaRuns().filter((run) => !isRecheck(run));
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

/** The session, its card and its drafted cases, in the database that is open. */
function seedChange(): void {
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
  // Stored for each run before it asks, so most tests need no drafting turn.
  planId = randomUUID();
  s.insertQaPlan.run(planId, 'proj', 'finalize', 'Finalize QA', '', cardId, null);
  addQaCase(planId, { title: 'Add a card', steps: '1. Go', expected: 'Shown' });
  addQaCase(planId, { title: 'Move a card', steps: '1. Go', expected: 'Moved' });
  approveQaPlan(planId);
}

beforeEach(() => {
  vi.clearAllMocks();
  getDb().exec(
    `DELETE FROM qa_environments; DELETE FROM qa_account_logins; DELETE FROM finalize_qa_plans; DELETE FROM qa_plans; DELETE FROM finalize_qa_environments;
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
  seedChange();

  baseSha = BASE;
  head = HEAD;
  boots = [READY];
  preview = { compose: 'docker-compose.yml', steps: [] };
  bootLog = [];
  events = [];
  holder.drift = [];
  holder.cleanMergeJobs = [];
  holder.requests = null;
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

  it('completes the video of its QA run before the environment is stopped', async () => {
    let stopped: boolean | null = null;
    finishVideos.mockImplementationOnce(async (ids) => {
      expect(ids).toContain(qaRuns()[0]!.id);
      await new Promise((resolve) => setTimeout(resolve, 20));
      stopped = events.includes('teardown') || environments()[0]!.cleanup !== 'none';
    });
    await finalize();
    expect(stopped).toBe(false);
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

  describe('an admin stop is not verified: never a fault, never replaced', () => {
    const stopFirst = () =>
      void (holder.service as QaEnvironmentService).stop(environments()[0]!.id, 'stopped_by_admin');
    const expectStopped = async () => {
      expect(environments()).toHaveLength(1);
      expect(outcome()).toMatchObject({
        status: 'not_verified',
        reasonCode: 'environment_stopped',
      });
      expect(latest().status).toBe('ready_to_push');
      expect(dispatchFix).not.toHaveBeenCalled();
      await expectNothingLeft();
    };

    it('while it waits for a slot', async () => {
      holder.service = environmentService([{ orgId: 'org', projectId: 'proj' }]);
      const done = finalize();
      await vi.waitFor(() => expect(environments()[0]?.waitingReason).toContain('slot'));
      stopFirst();
      await done;
      await expectStopped();
    });

    it('while the app boots', async () => {
      boots = [BOOTING];
      const done = finalize();
      await vi.waitFor(() => expect(environments()[0]?.status).toBe('starting'));
      stopFirst();
      await done;
      await expectStopped();
    });

    it('while it is ready and the checks still run', async () => {
      await finalize({
        checks: async () => {
          await vi.waitFor(() => expect(environments()[0]?.status).toBe('ready'));
          stopFirst();
          return STEPS_OK;
        },
      });
      expect(qaRuns()).toEqual([]);
      await expectStopped();
    });

    it.each(['advisory', 'required'] as const)('under a failing test, %s', async (mode) => {
      qaAgent = (run) => {
        stopFirst();
        answer(run, ['fail', 'fail']);
      };
      await finalize({ qa: { mode } });
      await expectStopped();
      expect(qaRuns()).toHaveLength(1);
    });

    it('with its QA run cancelled at the same time', async () => {
      qaAgent = (run) => {
        stopFirst();
        cancelQaRun(run.id);
      };
      await finalize();
      await expectStopped();
      expect(handleCancel).toHaveBeenCalledWith(qaRuns()[0]!.session_id);
    });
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
    qaAgent = rounds(['pass', 'fail'], ['pass', 'pass']);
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
    expect(spawned[0]).toContain('Case 2: "Move a card"\n');
    expect(spawned[0]).not.toContain('Case 1: "Add a card"');
    // The session shows the same text.
    expect(qaNotes()).toEqual([spawned[0]]);

    // The same plan again on the new commit, the failed case first.
    const [first, second] = qaTests();
    expect(second).toMatchObject({ plan_id: first!.plan_id, head_sha: head, scope: 'full' });
    const seeds = handleChat.mock.calls
      .map(([, m]) => m.content)
      .filter((seed) => !seed.includes('### Second attempt'));
    expect(seeds).toHaveLength(2);
    expect(seeds[0]!.indexOf('Add a card')).toBeLessThan(seeds[0]!.indexOf('Move a card'));
    expect(seeds[1]!.indexOf('Move a card')).toBeLessThan(seeds[1]!.indexOf('Add a card'));

    // The findings go back to the session, not to the board.
    expect(cards()).toBe(before);
    await expectNothingLeft();
  });

  it('passes open late findings through both QA turns, removing the one fixed in the first', async () => {
    const db = getDb();
    const stmts = getStmts();
    const late = {
      file_path: 'server/cards.ts',
      line_start: 12,
      line_end: 12,
      body: `**[5/10]** Archived cards still count toward the limit.${lateFindingNote(1)}`,
    };
    let reviewed = false;
    qaAgent = rounds(['pass', 'fail'], ['pass', 'fail'], ['pass', 'pass']);
    fixTurns(commit);
    const read = vi.fn((args: Parameters<typeof listQaFixOpenFindings>[1]) =>
      listQaFixOpenFindings(
        {
          db,
          stmts,
          runGit: async () => ({
            stdout:
              head === HEAD
                ? ''
                : 'diff --git a/server/cards.ts b/server/cards.ts\n--- a/server/cards.ts\n+++ b/server/cards.ts\n@@ -12 +12 @@\n-fixed\n+broken\n',
            stderr: '',
          }),
        },
        args,
      ),
    );
    await finalize({
      deps: {
        listQaFixOpenFindings: read,
        runReviewerDispatch: vi.fn(async (_deps, opts) => {
          if (!reviewed) {
            recordReviewRound(stmts, {
              runId: opts.runId,
              projectId: project.id,
              cardId: card.id,
              sessionId,
              loopRound: 1,
              headSha: HEAD,
              verdict: 'approved',
              findings: [
                late,
                {
                  ...late,
                  body: `Other work.${deferredFindingNote({ title: 'Other card', path: '/other' })}`,
                },
              ],
            });
            reviewed = true;
          }
          return {
            kind: 'success' as const,
            verdict: 'approved' as const,
            threadCount: 1,
            activeSecondsBilled: 0,
          };
        }),
      },
    });
    expect(sent()).toHaveLength(2);
    const [first, second] = sent().map((opts) => composeDispatchBody(opts.trigger));
    expect(first).toContain(late.body);
    expect(first).not.toContain('Other work.');
    expect(second).toContain('Move a card');
    expect(second).not.toMatch(/Archived cards still|Reviewer notes|Not blocking/);
    expect(read.mock.calls.map(([args]) => args.headSha)).toEqual([HEAD, expect.any(String)]);
    expect(read.mock.calls[1]![0].headSha).not.toBe(HEAD);
    expect(outcome()).toMatchObject({ status: 'passed', fixRounds: 2 });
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
    expect(qaTests()).toHaveLength(3);
    expect(latest().status).toBe(status);
    if (mode === 'required') expect(latest().failure_reason).toBe('qa_failed');
    expect(automationHook).toHaveBeenCalledTimes(pushes);
    expect(outcome()).toMatchObject({ status: 'failed', headSha: head, fixRounds: 2 });
    expect(qaNotes()).toEqual([
      expect.stringMatching(/failed after 2 fix rounds\. 1 of 2 cases failed: Move a card\./),
    ]);
    const note = qaPrNote(getStmts(), latest(), head);
    expect(note).toContain('after 2 fix rounds');
    expect(note).toContain('Move a card');
    expect(note).not.toContain('](');
    const { planId, qaRunId, recheckQaRunId } = outcome()!;
    const link = vi.fn(({ runId }: { runId: string }) => `https://hub/${runId}`);
    expect(qaPrNote(getStmts(), latest(), head, link)).toMatch(
      `Watch video: [First try](https://hub/${qaRunId}), [Second try](https://hub/${recheckQaRunId})`,
    );
    expect(link).toHaveBeenCalledWith({ planId, runId: qaRunId });
    expect(
      qaPrNote(getStmts(), latest(), head, (to) => (to.runId === qaRunId ? '/x' : null)),
    ).toMatch(/\n\n\[First try\]\(\/x\)$/);
    await expectNothingLeft();
  });

  it('names a failing case that was approved before the build, and runs it first', async () => {
    approveCases('Pay with a card');
    fixTurns(commit);
    qaAgent = rounds(['fail'], ['pass']);
    await finalize({
      qa: { mode: 'required', maxCases: 1 },
      seams: { preparePlan: prepareFinalizeQaPlan },
    });
    expect(sent()).toHaveLength(1);
    expect(composeDispatchBody(sent()[0]!.trigger)).toContain(
      'Case 1: "Pay with a card"\nThis case was approved before the build.',
    );
    expect(outcome()).toMatchObject({ status: 'passed', fixRounds: 1 });
    expect(qaTests().map((r) => r.plan_id)).toEqual([outcome()!.planId, outcome()!.planId]);
  });

  it('keeps the cases of a finished round when a later one adds to the plan', async () => {
    approveCases('Pay with a card');
    qaAgent = rounds(['pass']);
    await finalize({
      qa: { mode: 'required', maxCases: 1 },
      seams: { preparePlan: prepareFinalizeQaPlan },
    });
    const run = latest();
    const titles = () =>
      loadFinalizeQaProgress(currentDbHandle(), run)!.cases.map((c) => `${c.number} ${c.title}`);
    expect(titles()).toEqual(['1 Pay with a card']);
    const plan = outcome()!.planId!;
    getStmts().insertQaCase.run(randomUUID(), plan, 1, 'Added for a later fix', '1. Go', 'Shown');
    expect(titles()).toEqual(['1 Pay with a card']);

    // Before a round is tested, all planned cases show.
    getDb()
      .prepare('UPDATE finalize_runs SET qa_outcome = ? WHERE id = ?')
      .run(
        JSON.stringify({
          ...{ status: 'not_verified', reasonCode: 'in_progress', mode: 'required', round: 2 },
          ...{ headSha: head, recordedAt: Date.now() + 1000 },
        }),
        run.id,
      );
    expect(loadFinalizeQaProgress(currentDbHandle(), latest())!.cases.map((c) => c.title)).toEqual([
      'Pay with a card',
      'Added for a later fix',
    ]);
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
      expect(qaTests()).toHaveLength(1);
    });

    it('asks once for work the turn left uncommitted', async () => {
      qaAgent = rounds(['pass', 'fail'], ['pass', 'pass']);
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
      qaAgent = rounds(['pass', 'fail'], ['pass', 'pass']);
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

describe('a failing case is tried again before it counts', () => {
  it('fail then pass is flaky: shown, not sent back, and does not hold the push', async () => {
    qaAgent = (run) =>
      isRecheck(run)
        ? answer(run, ['pass', 'pass'], 'Worked.')
        : answer(run, ['pass', 'fail'], 'Broken.');
    await finalize();
    expect(dispatchFix).not.toHaveBeenCalled();
    expect(latest().status).toBe('ready_to_push');
    expect(automationHook).toHaveBeenCalledTimes(1);

    const [first, second] = qaRuns();
    expect(outcome()).toMatchObject({
      status: 'passed',
      reasonCode: 'flaky',
      qaRunId: first!.id,
      recheckQaRunId: second!.id,
    });
    expect(outcome()!.cases).toEqual([
      expect.objectContaining({ number: 1, result: 'passed' }),
      expect.objectContaining({
        number: 2,
        title: 'Move a card',
        result: 'flaky',
        attempts: [
          { qaRunId: first!.id, verdict: 'fail' },
          { qaRunId: second!.id, verdict: 'pass' },
        ],
      }),
    ]);
    expect(qaNotes()).toEqual([
      'Finalize QA passed. Failed once and passed when tried again: Move a card.',
    ]);

    // Same environment, another session, and only the case that failed. It is
    // not told the first verdict.
    expect(environments()).toHaveLength(1);
    expect(second!.finalize_environment_id).toBe(first!.finalize_environment_id);
    expect(second!.session_id).not.toBe(first!.session_id);
    const seed = handleChat.mock.calls[1]![1].content;
    expect(seed).toContain('Move a card');
    expect(seed).not.toContain('Add a card');
    expect(seed).not.toMatch(/Broken|did not pass|failed/);
    expect(seed).toContain('new names and new records');

    // Nothing of the first attempt is overwritten.
    const report = loadFinalizeQaReport(currentDbHandle(), latest());
    expect(report.cases[1]).toMatchObject({
      result: 'flaky',
      verdict: 'pass',
      actual: 'Worked.',
      attempts: [{ actual: 'Broken.' }, { actual: 'Worked.' }],
    });
    await expectNothingLeft();
  });

  it.each([true, false])(
    'says QA is broken when its engine keeps failing, recheck %s',
    async (late) => {
      const error = 'The AI engine of the QA agent failed 3 times in a row. The last error: boom';
      qaAgent = (run) => {
        if (late && !isRecheck(run)) return answer(run, ['fail', 'pass']);
        getDb().prepare('UPDATE qa_runs SET agent_error = ? WHERE id = ?').run(error, run.id);
        answer(run, late ? ['blocked'] : ['pass', 'blocked'], error);
      };
      await finalize();
      expect(dispatchFix).not.toHaveBeenCalled();
      expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: 'qa_agent_failed' });
      expect(outcome()!.reason).toContain(error);
      expect(outcome()!.reason).not.toContain('Could not be tested');
      expect(isFinalizeQaHubFault(outcome()!)).toBe(true);
      expect(qaNotes()).toEqual([expect.stringContaining('Finalize QA itself is broken.')]);
    },
  );

  it('keeps a confirmed failure and says that QA broke before the other recheck', async () => {
    const error = 'The AI engine of the QA agent failed 3 times in a row. The last error: boom';
    qaAgent = (run) => {
      if (!isRecheck(run)) return answer(run, ['fail', 'fail']);
      getDb().prepare('UPDATE qa_runs SET agent_error = ? WHERE id = ?').run(error, run.id);
      answer(run, ['fail', 'blocked']);
    };
    await finalize({ qa: { mode: 'required', maxFixRounds: 0 } });
    expect(outcome()).toMatchObject({
      ...{ status: 'failed', reasonCode: 'cases_failed', qaFault: error },
      reason: expect.stringContaining(`An error inside Agent Hub then stopped QA`),
      cases: [{ result: 'failed' }, { result: 'not_verified', reasonCode: 'recheck_blocked' }],
    });
  });

  it('a failure with no second verdict does not blame the change', async () => {
    qaAgent = (run) => answer(run, isRecheck(run) ? ['blocked'] : ['fail', 'pass']);
    await finalize();
    expect(dispatchFix).not.toHaveBeenCalled();
    expect(latest().status).toBe('ready_to_push');
    expect(automationHook).not.toHaveBeenCalled();
    expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: 'failure_unconfirmed' });
    expect(outcome()!.cases![0]).toMatchObject({ reasonCode: 'recheck_blocked' });
  });

  it('starts over when the machine dies during the second attempt', async () => {
    let died = false;
    qaAgent = (run) => {
      if (died) return answer(run, ['pass', 'pass']);
      if (isRecheck(run)) {
        died = true;
        boots = [down('lost', 'spot'), READY];
      }
      answer(run, ['fail', 'pass']);
    };
    await finalize();
    expect(qaRuns().map((r) => r.scope)).toEqual(['full', 'failed_only', 'full']);
    expect(outcome()).toMatchObject({ status: 'passed', reasonCode: null, recheckQaRunId: null });
    await expectNothingLeft();
  });
});

describe('disputed findings', () => {
  const commit = () => (head = randomUUID().replaceAll('-', '').padEnd(40, '0'));
  const say = (role: string, content: string): string => {
    const id = randomUUID();
    getStmts().addMessage.run(id, sessionId, role, content, ...Array(7).fill(null));
    return id;
  };
  const dispute = (n: number, reason = 'Sorted on purpose.') =>
    `<agenthub:qa-dispute>${JSON.stringify({ disputes: [{ case: n, reason }] })}</agenthub:qa-dispute>`;
  /** One fix turn per entry; the last one repeats. */
  const replies = (...turns: Array<{ text?: string; commit?: boolean }>) => {
    let n = 0;
    dispatchFix.mockImplementation(async () => {
      const turn = turns[Math.min(n++, turns.length - 1)]!;
      const messageId = say('user', 'fix it');
      if (turn.text) say('assistant', turn.text);
      if (turn.commit) commit();
      return { outcome: 'turn_ended', messageId };
    });
  };
  const checks = vi.fn(async () => STEPS_OK);
  const seedOf = (run: QaRunRow) =>
    handleChat.mock.calls.find(([, m]) => m.sessionId === run.session_id)![1].content;

  it.each(['required', 'advisory'] as const)('withdrawn, %s: passes', async (mode) => {
    replies({ text: dispute(2) });
    qaAgent = (run) =>
      qaTests().length === 1
        ? answer(run, ['pass', 'fail'], 'The list is unsorted.')
        : answer(run, ['pass', 'pass'], 'Right, it is sorted by date.');
    await finalize({ qa: { mode }, checks });

    expect(outcome()).toMatchObject({ status: 'passed', reasonCode: 'withdrawn', fixRounds: 1 });
    expect(outcome()!.cases![1]).toMatchObject({
      result: 'withdrawn',
      dispute: {
        finding: 'The list is unsorted.',
        reason: 'Sorted on purpose.',
        answer: 'Right, it is sorted by date.',
      },
    });
    expect(automationHook).toHaveBeenCalledTimes(1);
    // Straight back to QA, on a new environment at the same commit.
    expect(checks).toHaveBeenCalledTimes(1);
    expect(environments().map((e) => e.headSha)).toEqual([HEAD, HEAD]);
    expect(outcome()!.round).toBe(1);

    const seed = seedOf(qaTests()[1]!);
    expect(seed).toContain('> The list is unsorted.');
    expect(seed).toContain('> Sorted on purpose.');
    expect(seed.indexOf('Sorted on purpose.')).toBeLessThan(seed.indexOf('Add a card'));
    await expectNothingLeft();
  });

  it('upheld, required: ends as disputed with both sides, for a person', async () => {
    replies({ text: dispute(2) });
    qaAgent = (run) => answer(run, ['pass', 'fail'], 'Still unsorted.');
    const result = await finalize();
    expect(result).toMatchObject({ kind: 'failed', status: 'disputed' });
    expect(latest()).toMatchObject({ status: 'disputed', failure_reason: 'qa_disputed' });
    expect(dispatchFix).toHaveBeenCalledTimes(1);
    expect(automationHook).not.toHaveBeenCalled();
    expect(outcome()!.cases![1]!.result).toBe('upheld');
    const [note] = qaNotes();
    expect(note).toContain('Agent: Sorted on purpose.');
    expect(note).toContain('QA: Still unsorted.');
    expect(note).toContain('push anyway');
    expect(qaNotes()).toHaveLength(1);
    // The second attempt saw the argument too.
    expect(seedOf(qaRuns().at(-1)!)).toContain('> Sorted on purpose.');
    await expectNothingLeft();
  });

  it('upheld, advisory: goes to the push gate with the disagreement on record', async () => {
    replies({ text: dispute(2, 'Sorted on purpose, @ana.') });
    qaAgent = (run) => answer(run, ['pass', 'fail'], 'Still unsorted.');
    await finalize({ qa: { mode: 'advisory' } });
    expect(latest().status).toBe('ready_to_push');
    expect(automationHook).toHaveBeenCalledTimes(1);
    expect(dispatchFix).toHaveBeenCalledTimes(1);
    for (const text of [qaNotes()[0], qaPrNote(getStmts(), latest(), head)]) {
      expect(text).toContain('Agent: Sorted on purpose');
      expect(text).toContain('QA: Still unsorted.');
    }
    expect(qaPrNote(getStmts(), latest(), head)).not.toContain('@ana');
  });

  it('still expects the findings that are not disputed to be fixed', async () => {
    replies({ text: dispute(2) }, { commit: true });
    qaAgent = (run) =>
      answer(run, head === HEAD ? ['fail', 'fail'] : ['pass', 'fail'], '[upholds dispute] No.');
    await finalize({ qa: { mode: 'advisory' }, checks });
    const bodies = dispatchFix.mock.calls.map(([, o]) => composeDispatchBody(o.trigger));
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toContain('1 of 2 QA cases failed');
    expect(bodies[1]).toMatch(/QA upheld them[^]*> Case 2/);
    expect(outcome()).toMatchObject({ status: 'failed', headSha: head });
    expect(outcome()!.cases!.map((c) => c.result)).toEqual(['passed', 'upheld']);
    expect(latest().status).toBe('ready_to_push');
  });

  it('a commit next to a dispute takes the normal loop, and QA still sees the argument', async () => {
    replies({ text: dispute(2), commit: true });
    qaAgent = rounds(['fail', 'fail'], ['pass', 'pass']);
    checks.mockClear();
    await finalize({ checks });
    expect(checks).toHaveBeenCalledTimes(2);
    expect(seedOf(qaTests()[1]!)).toContain('> Sorted on purpose.');
    expect(outcome()!.cases!.map((c) => c.result)).toEqual(['passed', 'withdrawn']);
  });

  it('a new problem in a disputed case at a new commit is an ordinary failure', async () => {
    replies({ text: dispute(2), commit: true }, { commit: true });
    qaAgent = rounds(['pass', 'fail'], ['pass', 'fail'], ['pass', 'pass']);
    await finalize();
    expect(dispatchFix).toHaveBeenCalledTimes(2);
    expect(latest().status).toBe('ready_to_push');
  });

  it('cannot go on past the fix rounds', async () => {
    replies({ text: dispute(1) });
    // The other case keeps failing, and nobody fixes it.
    qaAgent = (run) => answer(run, ['fail', 'fail']);
    await finalize({ qa: { mode: 'advisory', maxFixRounds: 2 } });
    expect(dispatchFix).toHaveBeenCalledTimes(2);
    expect(latest().status).toBe('ready_to_push');
  });

  it.each([
    ['a case that did not fail', dispute(1)],
    ['nothing', 'I looked at it.'],
    ['a file, as for a review finding', dispute(2).replaceAll('qa-dispute', 'review-dispute')],
  ])('a turn that disputes %s and commits nothing gets the no-progress guard', async (_w, text) => {
    replies({ text });
    qaAgent = (run) => answer(run, ['pass', 'fail']);
    await finalize();
    expect(latest()).toMatchObject({ status: 'failed', failure_reason: 'fix_no_progress' });
  });

  it('asks for work left uncommitted next to a dispute, then tests the commit', async () => {
    replies({ text: dispute(2) }, { commit: true });
    qaAgent = rounds(['fail', 'fail'], ['pass', 'pass']);
    await finalize({
      deps: { resolveUncommittedChanges: async () => ({ dirty: true, summary: [' M a.ts'] }) },
    });
    expect(dispatchFix.mock.calls[1]![1].bodyOverride).toContain('Commit these changes');
    expect(outcome()).toMatchObject({ status: 'passed', headSha: head });
  });

  it('does not ship a commit that lands while the dispute is tested', async () => {
    replies({ text: dispute(2) });
    qaAgent = (run) => {
      if (qaTests().length === 2) commit();
      answer(run, qaTests().length === 1 ? ['pass', 'fail'] : ['pass', 'pass']);
    };
    checks.mockClear();
    await finalize({ checks });
    expect(checks.mock.calls.length).toBeGreaterThan(1);
    expect(latest()).toMatchObject({ status: 'ready_to_push', validated_head_sha: head });
    expect(outcome()!.headSha).toBe(head);
  });

  it('Stop while the dispute is tested', async () => {
    const { signal, abort } = createFinalizeRunSignal();
    replies({ text: dispute(2) });
    qaAgent = (run) => (qaTests().length === 2 ? abort() : answer(run, ['pass', 'fail']));
    expect((await finalize({ signal })).kind).toBe('cancelled');
    await expectNothingLeft();
  });
});

describe('missing test data', () => {
  const commit = () => (head = randomUUID().replaceAll('-', '').padEnd(40, '0'));
  const NEEDS = 'A card archived last year by another user.';
  /** What each tested commit has for the second case; the last one repeats. */
  const second = (...states: Array<'missing' | QaVerdict>) => {
    let n = -1;
    qaAgent = (run) => {
      if (!isRecheck(run)) n += 1;
      const state = states[Math.min(n, states.length - 1)]!;
      if (state === 'missing') return report(run);
      answer(run, ['pass', state]);
    };
  };
  const report = (run: QaRunRow, first: QaVerdict = 'pass', actual = 'The archive is empty.') => {
    const [one, two] = getStmts().listQaCasesByPlan.all(run.plan_id);
    const scope = qaRunCaseIds(run);
    if (scope.includes(one!.id)) recordQaResult(run.id, one!.id, { verdict: first });
    if (scope.includes(two!.id)) {
      const blockedReason = 'missing_test_data' as const;
      const result = { verdict: 'blocked' as const, blockedReason, missingData: NEEDS, actual };
      recordQaResult(run.id, two!.id, result);
    }
    completeQaRunIfCovered(run.id);
  };
  const say = (role: string, content: string): string => {
    const id = randomUUID();
    getStmts().addMessage.run(id, sessionId, role, content, ...Array(7).fill(null));
    return id;
  };
  /** The session agent's turns; the last one repeats. */
  const turns = (...list: Array<() => string | void>) => {
    let n = 0;
    dispatchFix.mockImplementation(async () => {
      const messageId = say('user', 'the message');
      const reply = list[Math.min(n++, list.length - 1)]!();
      if (reply) say('assistant', reply);
      return { outcome: 'turn_ended', messageId };
    });
  };
  const seedCommit = () => void commit();
  const bodies = () => dispatchFix.mock.calls.map(([, o]) => composeDispatchBody(o.trigger));
  const views = () =>
    (getStmts().getMessages.all(sessionId) as Array<{ metadata: string | null }>)
      .map((m) => parseFinalizeQaRoundMetadata(m.metadata))
      .filter((p): p is FinalizeQaProgress => p !== null)
      .map(finalizeQaRoundView);
  const disputed = `<agenthub:qa-dispute>${JSON.stringify({
    disputes: [{ case: 2, reason: 'Card 17 is archived.' }],
  })}</agenthub:qa-dispute>`;

  it.each(['required', 'advisory'] as const)(
    '%s: is asked for, added in a commit, and passes',
    async (mode) => {
      preview = { compose: 'dc.yml', steps: [{ name: 'restore', run: './restore.sh' }] };
      second('missing', 'pass');
      turns(seedCommit);
      await finalize({ qa: { mode } });

      expect(bodies()).toHaveLength(1);
      expect(bodies()[0]).toContain('test data is missing for 1 of 2 QA cases');
      expect(bodies()[0]).toContain('QA fix round 1 of 3');
      expect(bodies()[0]).toContain(`> ${NEEDS}`);
      expect(bodies()[0]).toContain('> restore: ./restore.sh');
      expect(bodies()[0]).toContain('runs after the restore');

      expect(outcome()).toMatchObject({ status: 'passed', headSha: head, fixRounds: 1 });
      expect(latest().status).toBe('ready_to_push');
      expect(automationHook).toHaveBeenCalledTimes(1);
      // One attempt per commit, and the case without data goes first the next time.
      expect(qaRuns().map((r) => r.scope)).toEqual(['full', 'full']);
      const seed = handleChat.mock.calls.at(-1)![1].content;
      expect(seed.indexOf('Move a card')).toBeLessThan(seed.indexOf('Add a card'));
      expect(seed).toContain('--blocked-reason missing_test_data');

      const [asked, passed] = views();
      expect(asked).toMatchObject({
        headline: 'Test data is missing for 1 of 2 cases',
        tone: 'warn',
        reason: expect.stringContaining(NEEDS.replace(/\.$/, '')),
        consequence: 'Sent to the agent to add the missing test data (fix round 1 of 3).',
      });
      expect(asked!.cases[1]!.label).toBe('Not tested: test data is missing');
      expect(passed!.headline).toBe('All 2 cases passed');
      await expectNothingLeft();
    },
  );

  describe('that the draft already found missing', () => {
    /** The second case was drafted knowing that the seed lacks its data. */
    const drafted = () =>
      getDb()
        .prepare('UPDATE qa_cases SET missing_data = ? WHERE plan_id = ? AND position = 1')
        .run(NEEDS, planId);
    /** Checks that end once the session had its turn. */
    const checksUntilAsked = async () => {
      await vi.waitFor(() => expect(dispatchFix).toHaveBeenCalled());
      return STEPS_OK;
    };
    const askedEarly = () =>
      dispatchFix.mock.calls.map(([, o]) => (o.trigger.testData ? 'early' : 'after QA'));

    it('is asked for while the checks run, and only the commit that adds it is tested', async () => {
      drafted();
      second('pass');
      turns(() => {
        events.push('data added');
        commit();
      });
      await finalize({ checks: checksUntilAsked });

      expect(askedEarly()).toEqual(['early']);
      expect(bodies()[0]).toContain('CI is still running');
      expect(bodies()[0]).toContain(`> ${NEEDS}`);
      expect(events.indexOf('data added')).toBeLessThan(events.indexOf('checks_done'));
      expect(qaTests().map((r) => r.head_sha)).toEqual([head]);
      // Counts as no QA fix round: QA has not found anything yet.
      expect(outcome()).toMatchObject({ status: 'passed', headSha: head, fixRounds: 0 });
      await expectNothingLeft();
    });

    it('is still not verified when nobody added it, and is asked for early only once', async () => {
      drafted();
      second('missing');
      turns(() => 'I cannot add that.');
      await finalize({ checks: checksUntilAsked });

      expect(askedEarly()).toEqual(['early', 'after QA']);
      expect(outcome()).toMatchObject({
        status: 'not_verified',
        reasonCode: 'missing_test_data',
      });
      expect(automationHook).not.toHaveBeenCalled();
      await expectNothingLeft();
    });

    it('is not asked for when the checks end first', async () => {
      drafted();
      second('pass');
      let drafting!: () => void;
      const draftDone = new Promise<void>((r) => (drafting = r));
      await finalize({
        checks: async () => {
          setTimeout(drafting, 20);
          return STEPS_OK;
        },
        seams: {
          preparePlan: async (...args) => {
            await draftDone;
            return plannedCases(...args);
          },
        },
      });
      expect(dispatchFix).not.toHaveBeenCalled();
      expect(outcome()!.status).toBe('passed');
    });
  });

  it.each([
    ['required', 0],
    ['advisory', 1],
  ] as const)('%s: still missing after the last round is not verified', async (mode, pushes) => {
    second('missing');
    turns(seedCommit);
    await finalize({ qa: { mode, maxFixRounds: 2 } });
    expect(bodies()).toHaveLength(2);
    expect(latest()).toMatchObject({ status: 'ready_to_push', failure_reason: null });
    expect(outcome()).toMatchObject({
      status: 'not_verified',
      reasonCode: 'missing_test_data',
      headSha: head,
      fixRounds: 2,
    });
    expect(automationHook).toHaveBeenCalledTimes(pushes);
    const note = qaPrNote(getStmts(), latest(), head)!;
    expect(note).toContain('Test data is missing for 1 of 2 cases');
    expect(note).toContain('after 2 fix rounds');
    expect(note).toContain('Move a card: Not tested: test data is missing');
    expect(note).not.toMatch(/failed/i);
  });

  it.each(['required', 'advisory'] as const)(
    '%s: a turn that adds nothing does not fail the run',
    async (mode) => {
      for (const turn of [
        async () => ({ outcome: 'turn_ended', messageId: 'm' }),
        async () => ({ outcome: 'stalled_no_response', messageId: 'm' }),
        async () => {
          throw new Error('disk full');
        },
      ]) {
        clearRuns();
        automationHook.mockClear();
        second('missing');
        dispatchFix.mockImplementation(turn);
        await finalize({ qa: { mode } });
        expect(latest()).toMatchObject({ status: 'ready_to_push', validated_head_sha: HEAD });
        expect(outcome()).toMatchObject({ status: 'not_verified', fixRounds: 1 });
        expect(automationHook).toHaveBeenCalledTimes(mode === 'required' ? 0 : 1);
      }
      expect(dispatchFix.mock.calls.every(([, o]) => o.parkOnStall === false)).toBe(true);
    },
  );

  it.each([
    ['required', 'missing', 'ready_to_push', 0],
    ['advisory', 'missing', 'ready_to_push', 1],
    ['required', 'fail', 'failed', 0],
  ] as const)(
    '%s, %s: results that cannot be read end the run only after a failure',
    async (mode, state, status, pushes) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(loadFinalizeQaReport).mockImplementationOnce(() => {
        throw new Error('disk I/O error');
      });
      second(state);
      await finalize({ qa: { mode } });
      expect(dispatchFix).not.toHaveBeenCalled();
      expect(latest()).toMatchObject({
        status,
        failure_reason: status === 'failed' ? 'qa_failed' : null,
      });
      expect(outcome()!.status).toBe(state === 'missing' ? 'not_verified' : 'failed');
      expect(automationHook).toHaveBeenCalledTimes(pushes);
    },
  );

  it('goes out with a real failure in one message, and a later failure still counts', async () => {
    qaAgent = (run) => report(run, 'fail');
    turns(seedCommit);
    await finalize({ qa: { mode: 'required', maxFixRounds: 1 } });
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toMatch(/1 of 2 QA cases failed, and test data is missing for 1 more/);
    expect(bodies()[0]).toMatch(/PART 1[^]*Case 1[^]*PART 2[^]*Case 2/);
    expect(views()[0]!.consequence).toMatch(/fix what failed and add the missing test data/);
    expect(latest()).toMatchObject({ status: 'failed', failure_reason: 'qa_failed' });
    expect(outcome()!.cases!.map((c) => c.reasonCode)).toEqual([null, 'missing_test_data']);
  });

  it('spends no round when only a person can give the project a seed command', async () => {
    preview = null;
    project = { ...project, prEnv: { devServer: { startCommand: 'npm start' } } } as never;
    second('missing');
    await finalize();
    expect(dispatchFix).not.toHaveBeenCalled();
    expect(latest().status).toBe('ready_to_push');
    expect(automationHook).not.toHaveBeenCalled();
    expect(outcome()).toMatchObject({ status: 'not_verified', fixRounds: 0 });
    expect(outcome()!.reason).toContain('only an Admin can set one');
    expect(views()[0]!.reason).toContain('Set "Seed command"');
  });

  describe('the agent says the data is there', () => {
    it('QA finds it: tested again at the same commit', async () => {
      second('missing', 'pass');
      turns(() => disputed);
      const checks = vi.fn(async () => STEPS_OK);
      await finalize({ checks });
      expect(checks).toHaveBeenCalledTimes(1);
      expect(outcome()!.cases![1]).toMatchObject({
        result: 'withdrawn',
        dispute: { finding: NEEDS, reason: 'Card 17 is archived.' },
      });
      const seed = handleChat.mock.calls.at(-1)![1].content;
      expect(seed).toContain('could not test this case because test data was missing');
      expect(seed).toContain('> Card 17 is archived.');
      expect(automationHook).toHaveBeenCalledTimes(1);
    });

    it('QA finds it and the app is wrong: an ordinary failure, not an upheld dispute', async () => {
      second('missing', 'fail', 'pass');
      turns(() => disputed, seedCommit);
      await finalize();
      expect(bodies()).toHaveLength(2);
      expect(bodies()[1]).toContain('1 of 2 QA cases failed');
      expect(outcome()!.status).toBe('passed');
    });

    it.each([
      ['required', 0],
      ['advisory', 1],
    ] as const)('%s, still missing: left to a person, and never ends the run', async (mode, n) => {
      second('missing');
      turns(() => disputed);
      await finalize({ qa: { mode } });
      expect(bodies()).toHaveLength(1);
      expect(latest()).toMatchObject({ status: 'ready_to_push', failure_reason: null });
      expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: 'missing_test_data' });
      expect(outcome()!.cases![1]).toMatchObject({
        reasonCode: 'missing_data_disputed',
        dispute: { reason: 'Card 17 is archived.', answer: 'The archive is empty.' },
      });
      expect(automationHook).toHaveBeenCalledTimes(n);
    });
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

  describe('with its video being recorded', () => {
    const video = fakeWebm(5000);
    let dataDir: string;
    let recorder: typeof import('../qa-run-video.js');

    beforeEach(async () => {
      dataDir = mkdtempSync(path.join(tmpdir(), 'ah-qa-phase-video-'));
      recorder = await vi.importActual('../qa-run-video.js');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      finishVideos.mockImplementation(async (ids) => {
        await recorder.finishQaRunVideos(ids);
        events.push('video_done');
      });
      recorder.installQaRunVideo({
        config: {
          dataDir,
          artifactsBucket: null,
          artifactsBucketRegion: null,
          qaVideoRetentionDays: 30,
        },
        limits: { stopMs: 50, recoverMs: 0, closeMs: 200 },
      });
    });
    afterEach(async () => {
      await recorder.__waitForQaRunVideosForTests();
      recorder.__resetQaRunVideoForTests();
      __resetBrowserRegistryForTests();
      finishVideos.mockReset();
    });

    /** The agent opens the app, which is recorded from then on. */
    const openApp = (run: QaRunRow, stop?: 'hangs') => {
      const id = `preview:${run.session_id}`;
      openFakeBrowser(id, fakePage({ stop }));
      incrementBrowserToolOpEntered(id);
      notifyBrowserToolOpEnded(id);
    };
    const storedFiles = (runId: string) =>
      listVideoParts(currentDbHandle(), runId)
        .filter((p) => p.status === 'stored')
        .map((p) => readFileSync(path.join(dataDir, 'artifacts', p.storage_key!)));
    const oneMinuteTakes = (ms: number) => {
      const real = globalThis.setTimeout;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, t?: number) =>
        real(fn, t === 60_000 ? ms : t)) as typeof setTimeout);
    };

    it.each([undefined, 'hangs'] as const)(
      'keeps it when QA times out, and ends the same when stopping it %s',
      async (stop) => {
        oneMinuteTakes(40);
        qaAgent = (run) => {
          openApp(run, stop);
          answer(run, ['pass']);
        };
        const begun = performance.now();
        await finalize({ qa: { mode: 'required', timeoutMinutes: 1 } });
        expect(performance.now() - begun).toBeLessThan(3000);
        expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: 'timeout' });
        await expectNothingLeft();
        expect(events.indexOf('video_done')).toBeLessThan(events.indexOf('teardown'));
        expect(storedFiles(qaRuns()[0]!.id)).toEqual(stop ? [] : [video]);
      },
    );

    it.each([undefined, 'hangs'] as const)(
      'keeps it when both environments are lost, and ends the same when stopping it %s',
      async (stop) => {
        oneMinuteTakes(40);
        boots = [READY, READY];
        let tests = 0;
        qaAgent = (run) => {
          openApp(run, stop);
          boots[tests++] = down('lost', 'spot');
          answer(run, ['fail']);
        };
        const begun = performance.now();
        await finalize({ qa: { mode: 'required', timeoutMinutes: 1 } });
        expect(performance.now() - begun).toBeLessThan(3000);
        expect(outcome()).toMatchObject({
          status: 'not_verified',
          reasonCode: 'environment_lost',
        });
        await expectNothingLeft();
        await recorder.__waitForQaRunVideosForTests();
        expect(qaRuns()).toHaveLength(2);
        for (const run of qaRuns()) expect(storedFiles(run.id)).toEqual(stop ? [] : [video]);
      },
    );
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

  it.each([
    ['during the first attempt', (run: QaRunRow) => answer(run, ['fail'])],
    [
      'before the second attempt answers',
      (run: QaRunRow) => void (isRecheck(run) || answer(run, ['fail', 'pass'])),
    ],
  ])('a failure seen when time runs out %s is not confirmed', async (_when, agent) => {
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) =>
      real(fn, ms === 60_000 ? 60 : ms)) as typeof setTimeout);
    qaAgent = agent;
    await finalize({ qa: { mode: 'required', timeoutMinutes: 1 } });
    expect(dispatchFix).not.toHaveBeenCalled();
    expect(latest().status).toBe('ready_to_push');
    expect(automationHook).not.toHaveBeenCalled();
    expect(outcome()).toMatchObject({
      status: 'not_verified',
      reasonCode: 'timeout',
      reason: expect.stringContaining('no second attempt confirmed it: Add a card.'),
    });
    expect(outcome()!.cases![0]).toMatchObject({
      result: 'not_verified',
      reasonCode: 'not_rechecked',
    });
    await expectNothingLeft();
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
    const said = JSON.stringify(getStmts().getMessages.all(sessionId));
    for (const text of [said, qaPrNote(getStmts(), latest(), head)!]) {
      expect(text).toContain('QA itself is broken');
      expect(text).toContain('not a fault in this change');
      expect(text).toContain('The error: boom');
      expect(text).not.toMatch(/could not (verify|check) this/);
    }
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
    createQaEnvironmentRunRecovery(routeDeps, () => [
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

  it.each([
    ['a pass', { mode: 'required' }, 'pass', 'passed'],
    [
      'a failure nothing more is done about',
      { mode: 'advisory', maxFixRounds: 0 },
      'fail',
      'failed',
    ],
  ] as const)(
    '%s stands in a round that only runs the short clean-merge jobs',
    async (_name, qa, verdict, status) => {
      holder.cleanMergeJobs = [['lists']];
      qaAgent = rounds([verdict, verdict]);
      let round = 0;
      const runRebasePhase = vi.fn(async () => {
        round += 1;
        if (round === 2) {
          head = NEW_HEAD;
          baseSha = NEW_BASE;
        }
        return { kind: 'success', rebaseKind: 'clean' };
      }) as never;
      await finalize({ qa, deps: { runRebasePhase } });
      expect(round).toBe(2);
      // One test and, after a failure, its recheck; none for the new commit.
      expect(qaRuns()).toHaveLength(verdict === 'fail' ? 2 : 1);
      expect(dispatchFix).not.toHaveBeenCalled();
      expect(outcome()).toMatchObject({ status, headSha: NEW_HEAD, testedHeadSha: HEAD });
      expect(automationHook).toHaveBeenCalledTimes(1);
    },
  );

  describe('in a run that goes on from a parked one', () => {
    /** Parks a run, then continues it on a base that gained a clean change. */
    async function continueParked(then: QaVerdict, meanwhile = () => {}): Promise<number> {
      const qa = { mode: 'required', maxFixRounds: 1 } as const;
      await finalize({ qa });
      // The stubbed review leaves the row alone.
      getStmts().updateFinalizeRunReviewerVerdict.run('approved', latest().id);
      const before = qaRuns().length;
      meanwhile();
      qaAgent = rounds([then, then]);
      holder.cleanMergeJobs = [['lists']];
      const runRebasePhase = vi.fn(async () => {
        head = NEW_HEAD;
        baseSha = NEW_BASE;
        return { kind: 'success', rebaseKind: 'clean' };
      }) as never;
      const runReviewerDispatch = vi.fn();
      const first = latest().id;
      await finalize({
        ...{ qa, continueRunId: first },
        deps: { runRebasePhase, runReviewerDispatch: runReviewerDispatch as never },
      });
      expect(runReviewerDispatch).not.toHaveBeenCalled();
      return qaRuns().length - before;
    }

    it('keeps the pass, also when a person started it', async () => {
      expect(await continueParked('fail')).toBe(0);
      expect(dispatchFix).not.toHaveBeenCalled();
      expect(outcome()).toMatchObject({ status: 'passed', headSha: NEW_HEAD, testedHeadSha: HEAD });
      expect(latest().status).toBe('ready_to_push');
    });

    it('tests cases approved since, and sends a failure to the session', async () => {
      const tested = await continueParked('fail', () => {
        approveCases('Pay with a card');
        const later = new Date(Date.now() + 60_000).toISOString().slice(0, 19).replace('T', ' ');
        getDb().prepare("UPDATE qa_plans SET decided_at = ? WHERE kind = 'card'").run(later);
      });
      expect(tested).toBeGreaterThan(0);
      expect(dispatchFix).toHaveBeenCalledTimes(1);
    });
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
    head = NEW_HEAD;
    baseSha = NEW_BASE;
    const seams = { git: git(same, 'src/other.ts\0') };
    await finalize({ seams, triggerSource: 'agent_block' });
    expect(outcome()).toMatchObject({ testedHeadSha: HEAD, headSha: NEW_HEAD });
    head = 'f'.repeat(40);
    await finalize({ seams });
    expect(outcome()).toMatchObject({ testedHeadSha: head });
  });

  describe('with cases approved before the build', () => {
    const options = {
      qa: { mode: 'required', maxCases: 1 },
      seams: { git: git(same, 'src/other.ts\0'), preparePlan: prepareFinalizeQaPlan },
    } as const;
    const progress = () => loadFinalizeQaProgress(currentDbHandle(), latest())!;

    it.each(['user', 'auto'] as const)(
      'a run that reuses the pass shows them, and who approved: %s',
      async (by) => {
        approveCases('Pay with a card');
        getDb().prepare("UPDATE qa_plans SET decided_by = ? WHERE kind = 'card'").run(by);
        qaAgent = rounds(['pass']);
        await finalize(options);
        const tested = progress();
        expect(tested.plan).toMatchObject({ source: 'card_plan', approvedBy: by });

        head = NEW_HEAD;
        baseSha = NEW_BASE;
        await finalize({ ...options, triggerSource: 'agent_block' });
        expect(qaRuns()).toHaveLength(1);
        expect(outcome()).toMatchObject({ reasonCode: 'kept_after_rebase', headSha: NEW_HEAD });
        expect(progress().plan).toEqual(tested.plan);
        expect(progress().cases).toEqual(tested.cases);
        expect(progress().cases.map((c) => c.origin)).toEqual(['approved']);

        const reader = { all: true, userId: null } as never;
        const detail = loadQaHistoryDetail(currentDbHandle(), reader, 'proj', latest().id)!;
        expect(detail.rounds).toHaveLength(1);
        expect(detail.rounds[0]!.progress).toMatchObject({
          plan: tested.plan,
          cases: [{ title: 'Pay with a card', origin: 'approved' }],
        });
        expect(finalizeQaRoundView(detail.rounds[0]!.progress).stages).toEqual([
          expect.objectContaining({
            text: '1 case approved before the build',
            detail: expect.stringContaining(
              by === 'user' ? 'Approved by a person.' : 'Approved automatically.',
            ),
          }),
        ]);
      },
    );

    it('describes the reused plan, not the one the run made for an earlier round', async () => {
      approveCases('Pay with a card');
      qaAgent = rounds(['pass']);
      await finalize(options);
      const tested = progress();
      getDb()
        .prepare(
          `INSERT INTO finalize_qa_plans (family_run_id, project_id, status, source, plan_id, head_sha)
           VALUES ('other', 'proj', 'plan', 'agent', ?, ?)`,
        )
        .run(planId, HEAD);
      const run = { ...latest(), id: 'other', retry_of_run_id: null };
      expect(loadFinalizeQaProgress(currentDbHandle(), run)!.plan).toEqual(tested.plan);
    });

    it('are run when they were approved after the pass, which is then not reused', async () => {
      await finalize();
      getDb().exec("UPDATE qa_plans SET created_at = datetime('now', '-1 hour')");
      approveCases('Pay with a card');
      head = NEW_HEAD;
      baseSha = NEW_BASE;
      qaAgent = rounds(['pass']);
      await finalize({ ...options, triggerSource: 'agent_block' });
      expect(qaRuns()).toHaveLength(2);
      expect(outcome()).toMatchObject({ status: 'passed', testedHeadSha: NEW_HEAD });
      expect(progress()).toMatchObject({
        plan: { source: 'card_plan', approvedBy: 'user' },
        cases: [{ title: 'Pay with a card', origin: 'approved' }],
      });
    });
  });
});

describe('what people see of a round', () => {
  const blocks = () =>
    (
      getDb()
        .prepare(`SELECT metadata FROM messages WHERE session_id = ? ORDER BY rowid`)
        .all(sessionId) as { metadata: string | null }[]
    ).flatMap(({ metadata }) => parseFinalizeQaRoundMetadata(metadata) ?? []);
  const sentProgress = () =>
    broadcast.mock.calls
      .map(([e]) => e)
      .filter((e) => e.type === 'finalize_qa_progress')
      .map((e) => e.progress as FinalizeQaProgress);
  const load = () => loadFinalizeQaProgress(currentDbHandle(), latest());
  const pause = (ms = 15) => new Promise((r) => setTimeout(r, ms));

  it('sends start-up, drafting and each verdict as it happens, and a reload reads the same', async () => {
    let release!: () => void;
    const checks = () => new Promise<StepRunResult>((r) => (release = () => r(STEPS_OK)));
    const middle: { reload?: FinalizeQaProgress | null; watch?: string | null; qa?: string } = {};
    qaAgent = async (run) => {
      const cases = getStmts().listQaCasesByPlan.all(run.plan_id);
      recordQaResult(run.id, cases[0]!.id, { verdict: 'pass', actual: 'Seen.' });
      await pause();
      middle.reload = load();
      middle.watch = watchableQaSession(currentDbHandle(), sessionId);
      middle.qa = run.session_id!;
      answer(run, ['pass', 'pass']);
    };
    const running = finalize({ checks });
    await vi.waitFor(() =>
      expect(sentProgress().at(-1)).toMatchObject({
        active: true,
        waitingForChecks: true,
        environment: { status: 'ready' },
        plan: { state: 'ready' },
      }),
    );
    release();
    await running;

    expect(middle.reload).toMatchObject({ active: true, waitingForChecks: false, watchable: true });
    expect(middle.reload!.cases.map((c) => c.attempts.map((a) => a.verdict))).toEqual([
      ['pass'],
      [null],
    ]);
    expect(sentProgress()).toContainEqual(middle.reload);
    expect(middle.watch).toBe(middle.qa);
    expect(isFinalizeQaRunSession(currentDbHandle(), middle.qa!)).toBe(true);
    expect(isFinalizeQaRunSession(currentDbHandle(), sessionId)).toBe(false);

    expect(watchableQaSession(currentDbHandle(), sessionId)).toBeNull();
    expect(sentProgress().at(-1)).toMatchObject({ active: false, outcome: { status: 'passed' } });
    expect(blocks()).toHaveLength(1);
    expect(blocks()[0]).toMatchObject({ round: 1, followUp: { kind: 'none' } });
    expect(qaPrNote(getStmts(), latest(), head)).toMatch(
      /^## QA\nAll 2 cases passed on a{12}: Add a card; Move a card\.$/,
    );
  });

  it('leaves one block per round, each with its own result', async () => {
    dispatchFix.mockImplementation(async () => {
      head = randomUUID().replaceAll('-', '').padEnd(40, '0');
      return { outcome: 'turn_ended', messageId: 'm' };
    });
    qaAgent = rounds(['pass', 'fail'], ['pass', 'pass']);
    await finalize();
    expect(
      blocks().map((b) => [b.round, b.followUp!.kind, finalizeQaRoundView(b).headline]),
    ).toEqual([
      [1, 'fix', '1 of 2 cases failed'],
      [2, 'none', 'All 2 cases passed'],
    ]);
    expect(blocks()[0]!.cases[1]!.attempts.map((a) => a.verdict)).toEqual(['fail', 'fail']);
  });

  it('shows a round the CI checks ended as cancelled', async () => {
    let n = 0;
    dispatchFix.mockImplementation(async () => {
      head = randomUUID().replaceAll('-', '').padEnd(40, '0');
      return { outcome: 'turn_ended', messageId: 'm' };
    });
    await finalize({ checks: async () => (n++ === 0 ? STEPS_RED : STEPS_OK) });
    const [first, second] = blocks().map(finalizeQaRoundView);
    expect(first).toMatchObject({ headline: 'QA cancelled', title: 'QA · round 1' });
    expect(first!.reason).toMatch(/CI checks failed/);
    expect(second).toMatchObject({ headline: 'All 2 cases passed', title: 'QA · round 2' });
  });

  it('says a required failure held the push, and does not repeat it as a note', async () => {
    qaAgent = (run) => answer(run, ['pass', 'fail']);
    await finalize({ qa: { mode: 'required', maxFixRounds: 0 } });
    expect(finalizeQaRoundView(blocks()[0]!).consequence).toMatch(/nothing was pushed/);
    // The panel, which has no message, says the same after the run.
    expect(finalizeQaRoundView(load()!).consequence).toMatch(/nothing was pushed/);
    const note = getDb()
      .prepare(`SELECT metadata FROM messages WHERE metadata LIKE '%"finalize_qa_outcome"%'`)
      .get() as { metadata: string };
    expect(JSON.parse(note.metadata).coveredByRound).toBe(true);
    expect(qaPrNote(getStmts(), latest(), head)).toContain('- Move a card: Failed twice');
  });

  it('says a skip once, and nothing at all with QA off', async () => {
    await finalize({ seams: { readPreviewConfig: async () => null } });
    expect(blocks().map((b) => finalizeQaRoundView(b).quiet)).toEqual([true]);
    getDb().exec('DELETE FROM messages');
    clearRuns();
    broadcast.mockClear();
    await finalize({ qa: { mode: 'off' } });
    expect(blocks()).toEqual([]);
    expect(sentProgress()).toEqual([]);
    expect(load()).toBeNull();
  });

  it("keeps the checks run's cases in the summary when the review runs on its own after it", async () => {
    const emitRunSummary = vi.fn();
    const deps = { emitRunSummary: emitRunSummary as never };
    await finalize({ runMode: 'checks', deps });
    expect(emitRunSummary).not.toHaveBeenCalled();
    await finalize({ runMode: 'review', deps });
    expect(outcome()).toMatchObject({ status: 'skipped' });
    expect(emitRunSummary).toHaveBeenCalledTimes(1);
    const { qaOutcome } = emitRunSummary.mock.calls[0]![1];
    expect(qaOutcome).toMatchObject({ status: 'passed', headSha: HEAD });
    expect(qaOutcome.cases).toHaveLength(2);
  });
});

describe('test accounts that cannot sign in', () => {
  const PASSWORD = 'hunter2-secret';
  let ids: Record<string, string>;
  let environmentId: string;
  const save = (...labels: string[]) => {
    const env = createQaEnvironment('proj', {
      name: 'Finalize QA',
      purpose: 'finalize',
      accounts: labels.map((label) => ({ label, username: `u-${label}`, password: PASSWORD })),
    });
    environmentId = env.id;
    ids = Object.fromEntries(env.accounts.map((a) => [a.label, a.id]));
    return env;
  };
  /** What an earlier run found out about the account. */
  const known = (label: string, refused: string | null) =>
    noteAccountLogin(
      'proj',
      {
        accountId: ids[label]!,
        refused,
        credentials: finalizeQaCredentials('proj').get(ids[label]!)!,
      },
      { runId: null, at: 1 },
    );
  const casesOf = (run: QaRunRow) => getStmts().listQaCasesByPlan.all(run.plan_id);
  const report = (
    run: QaRunRow,
    label: string,
    result: 'signed_in' | 'refused' | 'broken',
    now?: () => number,
  ) =>
    reportQaSignIn(
      getStmts().getQaRun.get(run.id)!,
      {
        accountId: ids[label]!,
        result,
        ...(result === 'signed_in' ? {} : { message: `User not found (${PASSWORD})` }),
      },
      now,
    );
  const blocked = (label: string, reason: 'login_refused' | 'login_broken' = 'login_refused') => ({
    verdict: 'blocked' as const,
    actual: 'Stayed on the login page.',
    blockedReason: reason,
    accountId: ids[label]!,
  });
  /** A login answer in the QA browser's record. */
  let recordId = 0;
  const loginAnswers = (status: number, body = '') => {
    recordId += 1;
    holder.requests = [
      ...(holder.requests ?? []),
      {
        id: recordId,
        kind: 'network',
        method: 'POST',
        url: 'http://10.0.0.4:32111/api/login',
        status,
        requestHeaders: {},
        responseHeaders: {},
        redirects: [],
        failure: null,
        body,
      },
    ];
  };
  /** The QA agent's work; a rejection fails the test instead of hanging it. */
  let trouble: unknown;
  const agent = (work: (run: QaRunRow) => Promise<void>) => {
    trouble = null;
    qaAgent = (run) =>
      void work(run).then(
        () => completeQaRunIfCovered(run.id),
        (err: unknown) => {
          trouble = err;
          cancelQaRun(run.id);
        },
      );
  };
  const noteText = () => qaPrNote(getStmts(), latest(), head)!;

  it.each([
    ['required', 0],
    ['advisory', 1],
  ] as const)(
    '%s: all refused ends the run at once, and never asks the agent for a fix',
    async (mode, pushes) => {
      save('Admin', 'Clerk', 'Driver', 'Client');
      agent(async (run) => {
        loginAnswers(404, '{"error":"user not found"}');
        for (const label of ['Admin', 'Clerk', 'Driver']) await report(run, label, 'refused');
        recordRemainingQaResults(run.id, casesOf(run)[0]!.id, blocked('Admin'));
      });
      await finalize({ qa: { mode } });
      expect(trouble).toBeNull();

      expect(qaRuns()).toHaveLength(1);
      expect(dispatchFix).not.toHaveBeenCalled();
      expect(automationHook).toHaveBeenCalledTimes(pushes);
      expect(latest().status).toBe('ready_to_push');
      expect(outcome()).toMatchObject({
        status: 'not_verified',
        reasonCode: 'login_refused',
        fixRounds: 0,
        cases: [
          { reasonCode: 'login_refused', account: 'Admin' },
          { reasonCode: 'login_refused', account: 'Admin' },
        ],
      });
      expect(noteText()).toContain('QA could not sign in: 2 of 2 cases not tested');
      expect(noteText()).toContain('Add a card: Not tested: QA could not sign in as "Admin"');
      const said = JSON.stringify(getStmts().getMessages.all(sessionId));
      expect(said).toContain('QA could not sign in as');
      expect(said + noteText() + latest().qa_outcome).not.toContain(PASSWORD);
      expect(refusedQaLogins('proj').map((l) => l.label)).toEqual(['Admin', 'Clerk', 'Driver']);
      expect(JSON.stringify(refusedQaLogins('proj'))).not.toContain(PASSWORD);
      await expectNothingLeft();
    },
  );

  it('goes on with another account, and still records the refusal', async () => {
    save('Admin', 'Clerk');
    agent(async (run) => {
      await report(run, 'Admin', 'refused');
      const [one, two] = casesOf(run);
      expect(() =>
        recordQaResult(run.id, one!.id, { ...blocked('Admin'), otherAccountIds: [ids.Clerk!] }),
      ).toThrow(/"Clerk" was not reported/);
      expect(() =>
        recordQaResult(run.id, one!.id, {
          verdict: 'blocked',
          blockedReason: 'missing_test_data',
          missingData: 'The Admin user.',
        }),
      ).toThrow(/login_refused/);
      await report(run, 'Clerk', 'signed_in');
      recordQaResult(run.id, one!.id, { verdict: 'pass' });
      expect(() => recordRemainingQaResults(run.id, two!.id, blocked('Admin'))).toThrow(
        /An account signed in/,
      );
      recordQaResult(run.id, two!.id, blocked('Admin'));
    });
    await finalize();
    expect(trouble).toBeNull();
    expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: 'login_refused' });
    expect(outcome()!.cases!.map((c) => c.result)).toEqual(['passed', 'not_verified']);
    expect(outcome()!.reason).toContain('so 1 of 2 cases were not tested');
    expect(refusedQaLogins('proj').map((l) => l.label)).toEqual(['Admin']);
    expect(dispatchFix).not.toHaveBeenCalled();
  });

  it('goes on when what is known about the logins cannot be stored', async () => {
    save('Admin');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    getDb().exec('DROP TABLE qa_run_credentials; DROP TABLE qa_account_logins');
    try {
      agent(async (run) => {
        noteTypedText(run.session_id!, 'Admin', []);
        noteTypedText(run.session_id!, 'Admin', []);
        await report(run, 'Admin', 'signed_in');
        for (const c of casesOf(run)) recordQaResult(run.id, c.id, { verdict: 'pass' });
      });
      await finalize();
      expect(trouble).toBeNull();
      expect(outcome()).toMatchObject({ status: 'passed' });
      const said = errors.mock.calls.map(([line]) => String(line));
      for (const what of ['the logins of a run', 'a typed login', 'the state of a test account']) {
        expect(said.filter((l) => l.startsWith(`[qa] storing ${what} failed`))).toHaveLength(1);
      }
    } finally {
      getDb().exec(QA_LOGIN_SCHEMA);
    }
  });

  it('does not go on when a verdict cannot be stored', async () => {
    save('Admin');
    getDb().exec(
      `CREATE TRIGGER no_verdicts BEFORE INSERT ON qa_results BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    try {
      agent(async (run) => {
        recordQaResult(run.id, casesOf(run)[0]!.id, { verdict: 'pass' });
      });
      await finalize();
      expect(String(trouble)).toContain('disk full');
      expect(outcome()).toMatchObject({ status: 'not_verified' });
    } finally {
      getDb().exec('DROP TRIGGER no_verdicts');
    }
  });

  /** Records against a run of its own, and says what became of it. */
  const inRun = async (work: (run: QaRunRow, caseId: string) => Promise<void>) => {
    agent(async (run) => {
      await work(run, casesOf(run)[0]!.id);
      answer(run, ['pass', 'pass']);
    });
    await finalize();
    expect(trouble).toBeNull();
  };
  /** An account whose login still fails with a server error after the second try. */
  const breakLogin = async (run: QaRunRow, label: string) => {
    const say = (now: number) => report(run, label, 'broken', () => now);
    loginAnswers(500);
    await expect(say(0)).rejects.toMatchObject({ code: 'login_retry' });
    loginAnswers(500);
    await say(QA_LOGIN_RETRY_MS);
  };
  const post = (run: QaRunRow, caseId: string, label: string, ...others: string[]) =>
    recordQaResult(run.id, caseId, {
      ...blocked(label),
      otherAccountIds: others.map((l) => ids[l]!),
    });

  it('takes the only account of a role as enough, however many others there are', async () => {
    save('Admin', 'Clerk');
    await inRun(async (run, caseId) => {
      await report(run, 'Admin', 'refused');
      expect(post(run, caseId, 'Admin')).toMatchObject({ verdict: 'blocked' });
    });
  });

  it('does not count an account with another role as an alternative', async () => {
    save('Admin', 'Second admin', 'Clerk');
    await inRun(async (run, caseId) => {
      await report(run, 'Clerk', 'signed_in');
      await report(run, 'Admin', 'refused');
      expect(() => post(run, caseId, 'Admin', 'Second admin')).toThrow(/was not reported/);
      await report(run, 'Second admin', 'refused');
      expect(post(run, caseId, 'Admin', 'Second admin')).toMatchObject({ verdict: 'blocked' });
      expect(() => post(run, caseId, 'Admin', 'Clerk')).toThrow(/"Clerk" signed in/);
      expect(() =>
        recordQaResult(run.id, caseId, { ...blocked('Admin'), otherAccountIds: ['acc_other'] }),
      ).toThrow(/not one of this project's/);
    });
  });

  it.each([
    ['worked before', true, 'fail'],
    ['never worked', false, 'blocked'],
  ] as const)(
    'follows the rule for a broken login when one of the accounts was not refused but broken: %s',
    async (_name, before, verdict) => {
      save('Admin', 'Second admin');
      if (before) known('Admin', null);
      await inRun(async (run, caseId) => {
        await report(run, 'Admin', 'refused');
        await breakLogin(run, 'Second admin');
        const result = post(run, caseId, 'Admin', 'Second admin');
        expect(result).toMatchObject({ verdict });
        expect(result.actual).toContain('POST /api/login answered 500');
        expect(qaLoginBlock(result)?.reason ?? null).toBe(before ? null : 'login_broken');
        // One nobody named says nothing about this case.
        expect(post(run, caseId, 'Admin')).toMatchObject({ verdict: 'blocked' });
      });
    },
  );

  it('wants a refusal of the login the account has now', async () => {
    save('Admin');
    await inRun(async (run, caseId) => {
      await report(run, 'Admin', 'refused');
      updateQaEnvironment('proj', environmentId, {
        accounts: [{ id: ids.Admin!, label: 'Admin', username: 'u-Admin', password: 'repaired' }],
      });
      for (const record of [recordQaResult, recordRemainingQaResults]) {
        expect(() => record(run.id, caseId, blocked('Admin'))).toThrow(/was changed/);
      }
    });
  });

  describe('for all remaining cases', () => {
    const everyone = ['Admin', 'Clerk', 'Driver', ...Array.from({ length: 41 }, (_, i) => `U${i}`)];

    it('needs the main account and three refusals, not all 44 accounts', async () => {
      save(...everyone);
      await inRun(async (run, caseId) => {
        const all = () => recordRemainingQaResults(run.id, caseId, blocked('Clerk'));
        for (const label of ['Clerk', 'Driver', 'U7']) await report(run, label, 'refused');
        expect(all).toThrow(/Try the main account "Admin"/);
        await report(run, 'Admin', 'refused');
        expect(all()).toHaveLength(2);
      });
    });

    it('counts an account once, however often it is named', async () => {
      save('Admin', 'Clerk', 'Driver');
      await inRun(async (run, caseId) => {
        const all = (...others: string[]) =>
          recordRemainingQaResults(run.id, caseId, {
            ...blocked('Admin'),
            otherAccountIds: others.map((l) => ids[l]!),
          });
        await report(run, 'Admin', 'refused');
        expect(() => all('Admin', 'Admin')).toThrow(/Only 1 /);
        await report(run, 'Clerk', 'refused');
        expect(() => all('Clerk')).toThrow(/Only 2 /);
        expect(() => all('Clerk', 'Clerk', 'Admin')).toThrow(/Only 2 /);
        await report(run, 'Driver', 'refused');
        expect(all('Clerk')).toHaveLength(2);
      });
    });

    it('counts refusals only, and an account still to be tried again is not one', async () => {
      save(...everyone);
      known('Admin', null);
      await inRun(async (run, caseId) => {
        const all = () => recordRemainingQaResults(run.id, caseId, blocked('Admin'));
        const verdicts = () =>
          getStmts()
            .listQaResultsByRun.all(run.id)
            .map((r) => r.verdict);
        await report(run, 'Admin', 'refused');
        expect(all).toThrow(/Only 1 /);
        loginAnswers(500);
        await expect(report(run, 'Clerk', 'broken', () => 0)).rejects.toThrow();
        loginAnswers(404, 'User not found');
        await report(run, 'Driver', 'refused');
        await report(run, 'U1', 'refused');
        expect(all).toThrow(/"Clerk" was not reported/);
        loginAnswers(500);
        await report(run, 'Clerk', 'broken', () => QA_LOGIN_RETRY_MS);
        // The login worked before, so what broke it is a failure of the change.
        expect(all()).toHaveLength(2);
        expect(verdicts()).toEqual(['fail', 'fail']);
      });
    });
  });

  it('refuses a report that names no account of the project, or none that was tried', async () => {
    save('Admin');
    const said: string[] = [];
    agent(async (run) => {
      const [one] = casesOf(run);
      const attempt = (fn: () => unknown) => {
        try {
          fn();
        } catch (err) {
          said.push((err as { code: string }).code);
        }
      };
      attempt(() => recordQaResult(run.id, one!.id, blocked('Admin')));
      attempt(() =>
        recordQaResult(run.id, one!.id, { ...blocked('Admin'), accountId: 'acc_other' }),
      );
      attempt(() => recordQaResult(run.id, one!.id, { ...blocked('Admin'), accountId: undefined }));
      answer(run, ['pass', 'pass']);
    });
    await finalize();
    expect(said).toEqual(['login_not_reported', 'unknown_account', 'unknown_account']);
  });

  it('is tried again while the app starts, and an account that works then is not blamed', async () => {
    save('Admin');
    agent(async (run) => {
      loginAnswers(503);
      await expect(
        reportQaSignIn(getStmts().getQaRun.get(run.id)!, {
          accountId: ids.Admin!,
          result: 'refused',
          message: 'Service unavailable',
        }),
      ).rejects.toMatchObject({ code: 'login_retry' });
      await report(run, 'Admin', 'signed_in');
      answer(run, ['pass', 'pass']);
    });
    await finalize();
    expect(trouble).toBeNull();
    expect(outcome()).toMatchObject({ status: 'passed' });
    expect(refusedQaLogins('proj')).toEqual([]);
  });

  it('does not take a server error for a refusal, whatever the page says', async () => {
    save('Admin');
    known('Admin', null);
    agent(async (run) => {
      loginAnswers(503);
      const say = () =>
        reportQaSignIn(getStmts().getQaRun.get(run.id)!, {
          accountId: ids.Admin!,
          result: 'refused',
          message: 'Invalid credentials',
        });
      await expect(say()).rejects.toMatchObject({ code: 'login_retry' });
      // Said again without another attempt.
      await expect(say()).rejects.toMatchObject({ code: 'login_retry' });
      expect(refusedQaLogins('proj')).toEqual([]);
      loginAnswers(404, '{"error":"user not found"}');
      await say();
      expect(refusedQaLogins('proj')).toHaveLength(1);
      answer(run, ['pass', 'pass']);
    });
    await finalize();
    expect(trouble).toBeNull();
  });

  const breaks = (message = 'Internal Server Error') =>
    agent(async (run) => {
      const say = (now: number) =>
        reportQaSignIn(
          getStmts().getQaRun.get(run.id)!,
          { accountId: ids.Admin!, result: 'broken', message },
          () => now,
        );
      loginAnswers(500);
      await expect(say(0)).rejects.toMatchObject({ code: 'login_retry' });
      await expect(say(1000)).rejects.toMatchObject({ code: 'login_retry' });
      loginAnswers(500);
      await say(QA_LOGIN_RETRY_MS);
      const [first] = qaRunCaseIds(run);
      recordRemainingQaResults(run.id, first!, blocked('Admin', 'login_broken'));
    });

  it.each(['Internal Server Error', 'Invalid credentials'])(
    'a login that breaks where it worked before is a failure of the change: %s',
    async (message) => {
      save('Admin');
      known('Admin', null);
      breaks(message);
      await finalize();
      expect(trouble).toBeNull();
      // Confirmed by a second QA session, like any failure.
      expect(qaRuns().map((r) => r.scope)).toEqual(['full', 'failed_only']);
      expect(outcome()).toMatchObject({ status: 'failed', reasonCode: 'cases_failed' });
      expect(dispatchFix).toHaveBeenCalledTimes(1);
      const body = composeDispatchBody(dispatchFix.mock.calls[0]![1].trigger);
      expect(body).toContain('POST /api/login answered 500');
      expect(refusedQaLogins('proj')).toEqual([]);
    },
  );

  it('a login page that never worked is not blamed on the change', async () => {
    save('Admin');
    breaks();
    await finalize();
    expect(trouble).toBeNull();
    expect(outcome()).toMatchObject({ status: 'not_verified', reasonCode: 'login_broken' });
    expect(outcome()!.reason).toContain('may be the environment');
    expect(dispatchFix).not.toHaveBeenCalled();
  });

  it('does not take a refusal for a broken login', async () => {
    save('Admin');
    known('Admin', null);
    agent(async (run) => {
      loginAnswers(401);
      await expect(
        reportQaSignIn(getStmts().getQaRun.get(run.id)!, {
          accountId: ids.Admin!,
          result: 'broken',
          message: 'It does not work',
        }),
      ).rejects.toMatchObject({ code: 'login_was_refused' });
      answer(run, ['pass', 'pass']);
    });
    await finalize();
    expect(trouble).toBeNull();
  });

  it('forgets a refusal when the account signs in, or its login is changed', async () => {
    save('Admin');
    const [admin] = [ids.Admin!];
    const refuse = () => known('Admin', 'No.');
    refuse();
    expect(refusedQaLogins('proj')).toHaveLength(1);
    agent(async (run) => {
      await report(run, 'Admin', 'signed_in');
      answer(run, ['pass', 'pass']);
    });
    await finalize();
    expect(refusedQaLogins('proj')).toEqual([]);

    refuse();
    const edit = (patch: object) =>
      updateQaEnvironment('proj', environmentId, {
        accounts: [{ id: admin, label: 'Admin', username: 'u-Admin', ...patch }],
      });
    edit({ notes: 'The boss' });
    expect(refusedQaLogins('proj')).toHaveLength(1);
    edit({ username: 'admin@example.com' });
    expect(refusedQaLogins('proj')).toEqual([]);
  });

  it('tells the agent how to report, and what is not a failure', async () => {
    save('Admin', 'Clerk');
    await finalize();
    const seed = handleChat.mock.calls.at(-1)![1].content;
    expect(seed).toContain(`**Admin** (main account), id \`${ids.Admin}\``);
    expect(seed).toMatch(/qa\.sh login \S+ \S+ --account/);
    expect(seed).toContain('--all-remaining');
    expect(seed).not.toContain(PASSWORD);
  });
});

describe('a database upgraded from the newest release', () => {
  let current: string;
  beforeAll(() => {
    current = path.dirname(getDb().name);
  });
  afterEach(() => initDb(current));

  it.each<[string, (db: Database.Database) => unknown]>([
    ['as it was released', () => {}],
    [
      'with rows of QA against deployed servers',
      (db) => {
        insertOldQaData(db, {
          deployedPasswordEnc: encryptSecret('old-pw'),
          finalizePasswordEnc: encryptSecret('new-pw'),
          textWithPasswords: 'old-pw',
          evidence: {},
        });
        // No browser was open for these.
        db.exec('UPDATE qa_runs SET session_id = NULL');
      },
    ],
    [
      'with a qa_run_credentials from an unmerged version',
      (db) =>
        db.exec(`DROP TABLE qa_run_credentials;
       CREATE TABLE qa_run_credentials (
         run_id      TEXT NOT NULL REFERENCES qa_runs(id) ON DELETE CASCADE,
         account_id  TEXT NOT NULL,
         username    TEXT NOT NULL,
         credentials TEXT NOT NULL,
         PRIMARY KEY (run_id, account_id)
       );`),
    ],
  ])('takes a failing round, its fix turn and a passing one: %s', async (_what, damage) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const complaints = [
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
    ];
    const dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-upgrade-'));
    createReleasedDatabase(dir, damage);
    initDb(dir);
    expect(oldQaColumns(getDb())).toEqual([]);
    seedChange();
    holder.service = environmentService();
    const { accounts } = createQaEnvironment('proj', {
      name: 'Finalize QA',
      purpose: 'finalize',
      accounts: [{ label: 'Admin', username: 'boss', password: 'hunter2' }],
    });

    let trouble: unknown = null;
    qaAgent = (run) => {
      void (async () => {
        noteTypedText(run.session_id!, 'boss', []);
        await reportQaSignIn(run, { accountId: accounts[0]!.id, result: 'signed_in' });
        answer(run, head === HEAD ? ['pass', 'fail'] : ['pass', 'pass']);
      })().catch((err: unknown) => {
        trouble = err;
        cancelQaRun(run.id);
      });
    };
    dispatchFix.mockImplementationOnce(async () => {
      head = 'c'.repeat(40);
      return { outcome: 'turn_ended', messageId: 'm' };
    });
    // The branch's own diff, whose one file differs from commit to commit.
    const git = () => async (args: string[]) =>
      `:100644 100644 ${'0'.repeat(40)} ${args.at(-1)} M\0src/board.ts\0`;
    expect((await finalize({ seams: { git } })).kind).toBe('ready_to_push');

    expect(trouble).toBeNull();
    expect(outcome()).toMatchObject({ status: 'passed', headSha: head, fixRounds: 1 });
    // Both attempts at the first commit, and the one at the second.
    expect(qaRuns().filter((r) => !/^(finalize|readiness)-run$/.test(r.id))).toHaveLength(3);
    // Storing these may fail without ending QA, so check that it did not.
    expect(getDb().prepare('SELECT given FROM qa_run_credentials').all()).toEqual(
      Array.from({ length: 3 }, () => ({ given: 'boss' })),
    );
    expect(getDb().prepare('SELECT signed_in_at FROM qa_account_logins').all()).toHaveLength(1);
    const rounds = `SELECT run_id FROM finalize_qa_rounds WHERE project_id = 'proj'`;
    expect(getDb().prepare(rounds).all()).toHaveLength(2);
    const everyone = { all: true, userId: null };
    const wanted = { projectId: 'proj', filter: 'all', limit: 10 } as const;
    const { entries } = listQaHistory(currentDbHandle(), everyone, wanted);
    expect(entries).toMatchObject([{ headline: 'All 2 cases passed', fixRounds: 1 }]);
    expect(
      loadQaHistoryDetail(currentDbHandle(), everyone, 'proj', entries[0]!.id)?.rounds,
    ).toHaveLength(2);
    // What the round and the fix left is enough for the report.
    expect(
      await loadQaReport(currentDbHandle(), everyone, { id: 'proj' } as Project, 7),
    ).toMatchObject({
      ...{ tested: 1, passed: 1, caught: 1, caughtUnchecked: 0, unsettled: 0 },
      ...{ startUp: { count: 2 }, testing: { count: 2 }, fixing: { count: 1 } },
      waited: { count: 1 },
      catches: [{ title: 'Move a card' }],
    });
    expect(complaints.flatMap((c) => c.mock.calls)).toEqual([]);
    await expectNothingLeft();
  });
});
