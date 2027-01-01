/**
 * Finalize runs with first jobs (finalize/first-jobs.ts), one session per thing
 * that can happen to them, and one in a project without the setting. The runs are
 * real ones with a scripted reviewer and scripted steps, each held where it is
 * worth looking at.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import config from '../config.js';
import { getDb, getStmts } from '../db.js';
import { createFinalizeStepLogStore } from '../finalize/finalize-log-store.js';
import { FIRST_JOBS_PATH } from '../finalize/first-jobs.js';
import { runJobPhase } from '../finalize/job-runner.js';
import { runFinalize, type OrchestratorDeps } from '../finalize/orchestrator.js';
import { runReviewerDispatch, type ReviewerRunResult } from '../finalize/reviewer-dispatch.js';
import type { RunnerBackend } from '../finalize/runner-backend.js';
import type { SpawnedStep, SpawnStepFn } from '../finalize/step-runner.js';
import type {
  FinalizeRunJobRow,
  FinalizeRunRow,
  KanbanCardRow,
  Project,
  SessionRow,
} from '../types.js';
import { FIRST_JOBS_SAMPLES, type FirstJobsSample } from './fixture.js';
import { fixtureAgentId } from './seed.js';

type JobEnd = 'passes' | 'fails' | 'runs on' | 'gets no runner';

interface Script {
  /** Does the project name `rules` in its setting? */
  setting: boolean;
  review: 'approves' | 'finds something' | 'runs on';
  jobs: { rules: JobEnd; build: JobEnd; tests: JobEnd };
  /** Where the run stays. */
  status: FinalizeRunRow['status'];
  states: Record<string, string>;
}

const DONE = { build: 'passes', tests: 'passes' } as const;
const NOT_STARTED = { build: 'skipped', tests: 'skipped' };
const WAITING = { build: 'queued', tests: 'queued' };

const SCRIPTS: Record<FirstJobsSample, Script> = {
  failed: {
    ...{ setting: true, review: 'approves', jobs: { rules: 'fails', ...DONE } },
    ...{ status: 'dispatching', states: { rules: 'failed', ...NOT_STARTED } },
  },
  failedWithFindings: {
    ...{ setting: true, review: 'finds something', jobs: { rules: 'fails', ...DONE } },
    ...{ status: 'dispatching', states: { rules: 'failed', ...NOT_STARTED } },
  },
  passed: {
    ...{ setting: true, review: 'approves', jobs: { rules: 'passes', ...DONE } },
    ...{ status: 'ready_to_push', states: { rules: 'passed', build: 'passed', tests: 'passed' } },
  },
  besideReview: {
    ...{ setting: true, review: 'runs on', jobs: { rules: 'runs on', ...DONE } },
    ...{ status: 'reviewing', states: { rules: 'running', ...WAITING } },
  },
  outlastsReview: {
    ...{ setting: true, review: 'approves', jobs: { rules: 'runs on', ...DONE } },
    ...{ status: 'running', states: { rules: 'running', ...WAITING } },
  },
  withoutSetting: {
    ...{ setting: false, review: 'approves' },
    jobs: { rules: 'passes', build: 'passes', tests: 'fails' },
    ...{ status: 'dispatching', states: { rules: 'passed', build: 'passed', tests: 'failed' } },
  },
  // `tests` runs on, or the Hub would end a run in which nothing happens.
  noRunner: {
    ...{ setting: true, review: 'approves' },
    jobs: { rules: 'gets no runner', build: 'passes', tests: 'runs on' },
    ...{ status: 'running', states: { rules: 'running', build: 'passed', tests: 'running' } },
  },
};

const OUTPUT: Record<string, { passes: string[]; fails: string[] }> = {
  rules: {
    passes: ['Every Git command goes through the helper.', 'Tests  12 passed (12)'],
    fails: [
      'FAIL  rules/git-callers.test.ts > every Git command goes through the helper',
      'AssertionError: server/export.ts starts Git directly',
      'Tests  1 failed | 11 passed (12)',
    ],
  },
  build: { passes: ['Built in 41 seconds.'], fails: ['Build failed.'] },
  tests: {
    passes: ['Tests  5120 passed (5120)'],
    fails: [
      'FAIL  export.test.ts > leaves out archived cards',
      'AssertionError: expected 4 to be 3',
      'Tests  1 failed | 5119 passed (5120)',
    ],
  },
};

const FINDING: ReviewerRunResult = {
  verdict: 'changes_requested',
  threads: [
    {
      ...{ file_path: 'server/export.ts', line_start: 12, line_end: 12 },
      body: 'The export still contains archived cards: the filter runs before they are loaded.',
    },
  ],
};

const never = <T>(): Promise<T> => new Promise(() => {});

function ciYaml(script: Script): string {
  const job = (id: 'rules' | 'build' | 'tests') => {
    // Only a job in a container asks for a runner.
    const runsOn = script.jobs[id] === 'gets no runner' ? 'ubuntu-24.04' : 'host';
    return `  ${id}:\n    runs-on: ${runsOn}\n    retries: 0\n    steps:\n      - name: Run ${id}\n        run: ${id}\n`;
  };
  return `version: 2\non: [finalize]\njobs:\n${job('build')}${job('rules')}${job('tests')}`;
}

/** Runs one session's Finalize up to where its script holds it. */
async function startRun(projectId: string, session: SessionRow, script: Script): Promise<void> {
  const db = getDb();
  const stmts = getStmts();
  const dir = mkdtempSync(path.join(tmpdir(), 'fixture-first-jobs-'));
  mkdirSync(path.join(dir, '.agent-hub'));
  writeFileSync(path.join(dir, '.agent-hub/ci.yaml'), ciYaml(script));
  if (script.setting) writeFileSync(path.join(dir, FIRST_JOBS_PATH), 'version: 1\njobs: [rules]\n');

  const spawnStep = (({ step }: { step: { run: string } }) => {
    const end = script.jobs[step.run as keyof Script['jobs']];
    const fails = end === 'fails';
    const lines = end === 'runs on' ? [] : OUTPUT[step.run]![fails ? 'fails' : 'passes'];
    const child: SpawnedStep = {
      stdout: Readable.from(lines.map((line) => `${line}\n`)),
      stderr: null,
      on(event: string, listener: (arg: never) => void) {
        if (event === 'close' && end !== 'runs on') {
          setTimeout(() => (listener as (code: number) => void)(fails ? 1 : 0), 20);
        }
        return child;
      },
      kill: () => true,
    };
    return child;
  }) as SpawnStepFn;
  let refused = 0;
  const noRunner = {
    kind: 'remote',
    // Refused next to the review. In the checks round the job waits for one.
    acquire: () =>
      ++refused <= 3 ? Promise.reject(new Error('no runner claimed the job')) : never(),
  } as unknown as RunnerBackend;

  const headSha = 'c3d4'.repeat(10);
  const deps: OrchestratorDeps = {
    config: { personalOAuth: null },
    ...{ stmts, broadcast: () => {}, log: () => {} },
    logStore: createFinalizeStepLogStore(config),
    // A fix turn stays under way.
    turnEnd: { subscribe: () => () => {} },
    pushAndCreatePr: never,
    dispatchAndWaitForTurnEnd: never,
    resolveHeadSha: async () => headSha,
    resolveUncommittedChanges: async () => ({ dirty: false, summary: [] }),
    runRebasePhase: async () => ({
      ...{ kind: 'success', rebaseKind: 'noop', requiredFix: false },
      ...{ conflictsDispatchedCount: 0, activeSecondsBilled: 0 },
    }),
    runReviewer: async () => {
      if (script.review === 'runs on') return never();
      return script.review === 'approves' ? { verdict: 'approved', threads: [] } : FINDING;
    },
    runReviewerDispatch: (reviewDeps, opts) =>
      runReviewerDispatch(reviewDeps, {
        ...opts,
        inputs: {
          ...{ baseSha: 'b2c3'.repeat(10), headSha, changedFiles: ['server/export.ts'] },
          unifiedDiff: '',
        },
      }),
    runJobPhase: (phaseDeps, opts) =>
      runJobPhase({ ...phaseDeps, spawnStep, runnerBackend: noRunner }, opts),
    emitRunSummary: async () => null,
    transactional: (fn) => db.transaction(fn)(),
  };

  let runId = '';
  const ended = runFinalize(deps, {
    // No card, as in landing-runs.ts: the Hub re-runs only runs that have one.
    card: { id: '', title: session.name, session_id: session.id } as KanbanCardRow,
    project: { id: projectId, name: projectId, gitHost: 'agenthub' } as Project,
    ...{ branch: `fixture/first-jobs-${randomUUID()}`, headSha, baseBranch: 'main' },
    ...{ worktreePath: dir, sessionId: session.id, triggerSource: 'agent_block' },
    triggeredByUserId: session.owner_user_id ?? 'preview-fixture',
    ...{ authorName: 'Agent Hub Dev', authorEmail: 'dev@agent-hub.invalid' },
    onRunCreated: (id) => (runId = id),
  });
  let failure: unknown;
  ended.catch((err) => (failure = err));

  const state = () => ({
    status: (stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined)?.status,
    jobs: Object.fromEntries(
      (stmts.listFinalizeRunJobsForRun.all(runId) as FinalizeRunJobRow[]).map((j) => [
        j.job_id,
        j.state,
      ]),
    ),
  });
  const there = (): boolean => {
    const { status, jobs } = state();
    return (
      status === script.status &&
      Object.entries(script.states).every(([job, expected]) => jobs[job] === expected)
    );
  };
  const giveUpAt = Date.now() + 20_000;
  while (!there()) {
    if (failure || Date.now() > giveUpAt) {
      throw new Error(
        `Preview fixture: "${session.name}" ended at ${JSON.stringify(state())} ${String(failure ?? '')}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  rmSync(dir, { recursive: true, force: true });
}

/** Needed on every boot, since the boot sweep ends active runs. */
export async function seedFixtureFirstJobs(projectId: string): Promise<void> {
  const db = getDb();
  await Promise.all(
    FIRST_JOBS_SAMPLES.map(async ({ key, name }) => {
      const session = db
        .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
        .get(fixtureAgentId(projectId, 'dev'), name) as SessionRow | undefined;
      if (!session) throw new Error(`Preview fixture: no session "${name}"`);
      db.prepare("DELETE FROM messages WHERE session_id = ? AND role = 'system'").run(session.id);
      // So that the passed run waits for a person instead of pushing.
      getStmts().updateSessionFinalizeAutomation.run('manual', session.id);
      await startRun(projectId, session, SCRIPTS[key]);
    }),
  );
}
