import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getStmts } from '../db.js';
import type {
  FinalizeRunJobAttemptRow,
  FinalizeRunJobRow,
  KanbanCardRow,
  Project,
} from '../types.js';
import { parseCiConfig } from './ci-config.js';
import type { CiConfig } from './ci-config-jobs.js';
import { FIRST_JOBS_PATH, loadFirstJobs, parseFirstJobs, startFirstJobs } from './first-jobs.js';
import type { FixDispatchOptions } from './fix-dispatch.js';
import { runJobPhase } from './job-runner.js';
import { runFinalize, type OrchestratorDeps } from './orchestrator.js';
import type { ReviewerDispatchOutcome } from './reviewer-dispatch.js';
import { createFinalizeRunSignal } from './run-abort-registry.js';
import type { SpawnedStep, SpawnStepFn, StepRunResult } from './step-runner.js';
import type { RunnerBackend } from './runner-backend.js';

const CI = `
version: 2
on: [finalize]
jobs:
  build:
    runs-on: host
    retries: 0
    steps: [{ run: build }]
  rules:
    runs-on: host
    retries: 0
    steps: [{ run: rules }]
  tests:
    runs-on: host
    retries: 0
    steps: [{ run: tests }]
`;
const SETTING = 'version: 1\njobs: [rules]\n';
const OK: StepRunResult = { status: 'success', stepResults: [], activeSecondsBilled: 0 };

function config(text = CI): CiConfig {
  const parsed = parseCiConfig(text);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.config;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'first-jobs-'));
  mkdirSync(path.join(dir, '.agent-hub'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});
const setting = (text: string): void => writeFileSync(path.join(dir, FIRST_JOBS_PATH), text);

describe('the setting', () => {
  it('names each job once', () => {
    expect(parseFirstJobs('version: 1\njobs: [a, b, a]\n')).toEqual({ ok: true, jobs: ['a', 'b'] });
  });

  it.each(['jobs: [a]', 'version: 1\njobs: []', 'version: 1\njobs: [a]\nmore: 1', 'version: ['])(
    'is refused as %j',
    (text) => expect(parseFirstJobs(text).ok).toBe(false),
  );

  it('leaves out a job the CI config does not have, and says so', async () => {
    const warn = vi.fn();
    expect(await loadFirstJobs(dir, config(), warn)).toEqual(new Set());
    expect(warn).not.toHaveBeenCalled();
    setting('version: 1\njobs: [rules, typo]\n');
    expect(await loadFirstJobs(dir, config(), warn)).toEqual(new Set(['rules']));
    expect(warn.mock.calls[0]![0]).toContain('typo');
    setting('jobs: rules');
    expect(await loadFirstJobs(dir, config(), warn)).toEqual(new Set());
  });
});

describe('waiting for the first jobs', () => {
  type Run = Parameters<typeof startFirstJobs>[0]['run'];
  /** Runs until it is stopped; then it ends like the job runner does. */
  const untilStopped =
    (progress: 'waiting' | 'running', result: StepRunResult): Run =>
    ({ signal, onInstanceProgress }) =>
      new Promise((resolve) => {
        onInstanceProgress('rules', progress);
        signal.onAbort(() => resolve(result));
      });
  const start = (run: Run, more: object = {}) =>
    startFirstJobs({
      ...{ run, onFailed: vi.fn(), log: vi.fn(), runnerWaitMs: 20, pollMs: 5 },
      ...more,
    });

  it('gives a job up that gets no runner', async () => {
    expect(await start(untilStopped('waiting', OK)).settle()).toMatchObject({ result: null });
  });

  it('keeps a failure from before it gave the others up', async () => {
    const failed: StepRunResult = { ...OK, status: 'failure' };
    expect(await start(untilStopped('waiting', failed)).settle()).toMatchObject({
      result: failed,
    });
  });

  it('waits for a job that runs, however long it takes', async () => {
    let finish = (): void => {};
    const stage = start(
      ({ onInstanceProgress }) =>
        new Promise((resolve) => {
          onInstanceProgress('rules', 'waiting');
          onInstanceProgress('rules', 'running');
          finish = () => resolve(OK);
        }),
    );
    const settled = vi.fn();
    const result = stage.settle().then(settled);
    await new Promise((r) => setTimeout(r, 60));
    expect(settled).not.toHaveBeenCalled();
    finish();
    await result;
    expect(settled).toHaveBeenCalledWith({ result: OK, recovered: [] });
  });

  it('takes no result from a job that was stopped', async () => {
    const failed: StepRunResult = { ...OK, status: 'failure' };
    const run = createFinalizeRunSignal();
    const stage = start(untilStopped('running', failed), { signal: run.signal });
    run.abort();
    expect(await stage.settle()).toMatchObject({ result: null });
    const other = start(untilStopped('running', failed));
    await other.stop();
    expect(await other.settle()).toMatchObject({ result: null });
  });
});

const approved: ReviewerDispatchOutcome = {
  ...{ kind: 'success', verdict: 'approved', threadCount: 0, activeSecondsBilled: 0 },
};
const findings: ReviewerDispatchOutcome = { ...approved, verdict: 'changes_requested' };

interface Gate {
  open: () => void;
  wait: Promise<void>;
}
function gate(): Gate {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { open, wait };
}

/**
 * One Finalize run on the test database with the real job runner. Only the step
 * processes, the reviewer and the fix turns are scripted.
 */
function scenario(script: {
  /** Exit code of a step, by job and by how often it ran before. */
  exit?: (job: string, times: number) => number | Promise<number>;
  review?: (round: number) => ReviewerDispatchOutcome | Promise<ReviewerDispatchOutcome>;
  /** The commit at each round. By default every fix turn makes one. */
  head?: (fixes: number) => string;
  ci?: string;
  backend?: (spawnStep: SpawnStepFn) => object;
  signal?: ReturnType<typeof createFinalizeRunSignal>;
}) {
  const db = getDb();
  const stmts = getStmts();
  const id = randomUUID();
  const sessionId = `first-jobs-${id}`;
  stmts.createSession.run(sessionId, 'agent-x', 'First jobs', 'claude-code', 'opus', 0, 0, 1);
  /** What happened, in order. */
  const events: string[] = [];
  const fixes: FixDispatchOptions['trigger'][] = [];
  const times: Record<string, number> = {};
  let reviews = 0;
  let runId = '';
  const jobs = (): Record<string, string> =>
    Object.fromEntries(
      (stmts.listFinalizeRunJobsForRun.all(runId) as FinalizeRunJobRow[]).map((j) => [
        j.job_id,
        j.state,
      ]),
    );
  const blocks = (): Array<Record<string, unknown>> =>
    (
      db
        .prepare(
          "SELECT metadata FROM messages WHERE session_id = ? AND role = 'system' ORDER BY rowid",
        )
        .all(sessionId) as Array<{ metadata: string }>
    ).map((m) => JSON.parse(m.metadata) as Record<string, unknown>);

  const spawnStep = ({ step }: { step: { run: string } }): SpawnedStep => {
    const job = step.run;
    const before = times[job] ?? 0;
    times[job] = before + 1;
    events.push(`start ${job}`);
    let close: ((code: number | null) => void) | null = null;
    let code: number | null | undefined;
    const end = (c: number | null): void => {
      if (code !== undefined) return;
      code = c;
      events.push(`end ${job}`);
      close?.(c);
    };
    void Promise.resolve(script.exit?.(job, before) ?? 0).then(end);
    const child: SpawnedStep = {
      ...{ stdout: null, stderr: null },
      on(event: string, listener: (arg: never) => void) {
        if (event !== 'close') return child;
        close = listener as (c: number | null) => void;
        if (code !== undefined) close(code);
        return child;
      },
      kill: () => {
        end(null);
        return true;
      },
    };
    return child;
  };

  const deps = {
    config: { personalOAuth: null },
    stmts,
    broadcast: () => {},
    runReviewer: vi.fn(),
    turnEnd: { subscribe: () => () => {} },
    pushAndCreatePr: vi.fn(),
    dispatchAndWaitForTurnEnd: vi.fn(),
    resolveHeadSha: async () => script.head?.(fixes.length) ?? String(fixes.length + 1).repeat(40),
    resolveUncommittedChanges: async () => ({ dirty: false, summary: [] }),
    runRebasePhase: async () => {
      events.push('rebase');
      return {
        ...{ kind: 'success', rebaseKind: 'noop', requiredFix: false },
        ...{ conflictsDispatchedCount: 0, activeSecondsBilled: 0 },
      };
    },
    loadCiConfigFromFile: async () => ({ ok: true, config: config(script.ci) }),
    runReviewerDispatch: async () => {
      reviews += 1;
      events.push('review');
      const verdict = await (script.review?.(reviews) ?? approved);
      events.push('verdict');
      return verdict;
    },
    runJobPhase: ((d, o) =>
      runJobPhase(
        {
          ...d,
          spawnStep: spawnStep as never,
          ...(script.backend
            ? { runnerBackend: script.backend(spawnStep as never) as RunnerBackend }
            : {}),
        },
        o,
      )) as typeof runJobPhase,
    dispatchFixMessage: async (_deps: unknown, opts: FixDispatchOptions) => {
      events.push('fix');
      fixes.push(opts.trigger);
      return { outcome: 'turn_ended', messageId: 'm', activeSecondsBilled: 0 };
    },
    emitRunSummary: async () => null,
    transactional: <T>(fn: () => T) => fn(),
    log: () => {},
  } as unknown as OrchestratorDeps;

  const run = () =>
    runFinalize(deps, {
      card: { id: '', title: 'First jobs', session_id: sessionId } as KanbanCardRow,
      project: { id: 'first-jobs', name: 'p' } as Project,
      ...{ branch: `b-${id}`, headSha: '1'.repeat(40), baseBranch: 'main' },
      ...{ worktreePath: dir, sessionId, triggerSource: 'ui_button' },
      ...{ triggeredByUserId: 'u', authorName: 'T', authorEmail: 't@example.com' },
      ...(script.signal ? { signal: script.signal.signal } : {}),
      onRunCreated: (created) => (runId = created),
    });
  const attempts = (): string[] =>
    (stmts.listFinalizeRunJobAttemptsForRun.all(runId) as FinalizeRunJobAttemptRow[])
      .map((a) => `${a.round} ${a.job_id} ${a.state}`)
      .sort();
  const status = () =>
    stmts.getFinalizeRun.get(runId) as {
      status: string;
      phase: string | null;
      flake_recovered_jobs: string | null;
    };
  return { run, events, fixes, times, jobs, blocks, attempts, status };
}
const ofKind = (s: ReturnType<typeof scenario>, kind: string) =>
  s.blocks().filter((b) => b.kind === kind);

describe('a Finalize run with first jobs', () => {
  beforeEach(() => setting(SETTING));

  it('sends a failed first job back after the approval, without starting the long jobs', async () => {
    let left: Record<string, string> = {};
    const s = scenario({
      exit: (job, before) => (job === 'rules' && before === 0 ? 1 : 0),
      review: (round) => {
        if (round === 2) left = s.jobs();
        return approved;
      },
    });
    expect((await s.run()).kind).toBe('ready_to_push');
    expect(s.fixes).toHaveLength(1);
    expect(s.fixes[0]!.failedStep).toMatchObject({ jobId: 'rules', exitCode: 1 });
    expect(s.fixes[0]!.reviewerVerdict).toBe('approved');
    const beforeFix = s.events.slice(0, s.events.indexOf('fix'));
    expect(beforeFix).not.toContain('start build');
    expect(beforeFix).not.toContain('start tests');

    const [failed, passed] = ofKind(s, 'finalize_checks_round') as Array<{
      round: number;
      steps: Array<{ name: string; state: string }>;
    }>;
    expect(failed!.round).toBe(1);
    expect(failed!.steps.map((x) => x.state)).toEqual(['skipped', 'failed', 'skipped']);
    expect(passed!.steps.map((x) => x.state)).toEqual(['passed', 'passed', 'passed']);
    // The second round queues them again next to its review.
    expect(left).toMatchObject({ build: 'queued', tests: 'queued' });
    expect(s.attempts()).toEqual([
      '1 rules failed',
      '2 build passed',
      '2 rules passed',
      '2 tests passed',
    ]);
  });

  it('sends the failure and the review findings in one fix turn', async () => {
    const s = scenario({
      exit: (job, before) => (job === 'rules' && before === 0 ? 1 : 0),
      review: (round) => (round === 1 ? findings : approved),
    });
    expect((await s.run()).kind).toBe('ready_to_push');
    expect(s.fixes).toHaveLength(1);
    expect(s.fixes[0]).toMatchObject({
      failedStep: { jobId: 'rules' },
      reviewerVerdict: 'changes_requested',
    });
    expect(s.times).toEqual({ rules: 2, build: 1, tests: 1 });
  });

  it('keeps a pass for the checks round, which writes the only block', async () => {
    const s = scenario({});
    expect((await s.run()).kind).toBe('ready_to_push');
    expect(s.times).toEqual({ rules: 1, build: 1, tests: 1 });
    expect(s.events.indexOf('start rules')).toBeLessThan(s.events.indexOf('verdict'));
    expect(s.events.indexOf('verdict')).toBeLessThan(s.events.indexOf('start build'));
    expect(s.jobs()).toEqual({ rules: 'passed', build: 'passed', tests: 'passed' });
    expect(ofKind(s, 'finalize_checks_round')).toHaveLength(1);
    expect(s.attempts()).toEqual(['1 build passed', '1 rules passed', '1 tests passed']);
  });

  it('keeps a pass when the next round checks the same commit', async () => {
    const s = scenario({
      review: (round) => (round === 1 ? findings : approved),
      head: () => 'a'.repeat(40),
    });
    expect((await s.run()).kind).toBe('ready_to_push');
    expect(s.fixes).toHaveLength(1);
    expect(s.times).toEqual({ rules: 1, build: 1, tests: 1 });
    expect(s.attempts()).toEqual(['1 rules passed', '2 build passed', '2 tests passed']);
  });

  it('runs them again on a new commit', async () => {
    const s = scenario({ review: (round) => (round === 1 ? findings : approved) });
    expect((await s.run()).kind).toBe('ready_to_push');
    expect(s.fixes[0]!.failedStep).toBeUndefined();
    expect(s.times).toEqual({ rules: 2, build: 1, tests: 1 });
  });

  it('shows them next to the review, and waits for one that is still running', async () => {
    const rules = gate();
    const review = gate();
    const s = scenario({
      exit: async (job) => {
        if (job === 'rules') await rules.wait;
        return 0;
      },
      review: async () => {
        await review.wait;
        return approved;
      },
    });
    const done = s.run();
    await vi.waitFor(() => expect(s.events).toContain('review'));
    await vi.waitFor(() => expect(s.jobs().rules).toBe('running'));
    expect(s.status()).toMatchObject({ status: 'reviewing', phase: 'review' });
    expect(s.jobs()).toEqual({ rules: 'running', build: 'queued', tests: 'queued' });
    review.open();
    await vi.waitFor(() => expect(s.status()).toMatchObject({ status: 'running', phase: 'tasks' }));
    expect(s.jobs()).toEqual({ rules: 'running', build: 'queued', tests: 'queued' });
    expect(s.fixes).toHaveLength(0);
    rules.open();
    expect((await done).kind).toBe('ready_to_push');
    expect(s.times).toEqual({ rules: 1, build: 1, tests: 1 });
  });

  it('goes on to the checks when no runner could be had, without a fix turn', async () => {
    let refusals = 3;
    const s = scenario({
      ci: CI.replace('rules:\n    runs-on: host', 'rules:\n    runs-on: ubuntu-24.04'),
      backend: (spawnStep) => ({
        kind: 'remote',
        acquire: async () => {
          if (refusals-- > 0) throw new Error('no runner claimed the job');
          return { spawnStep, release: async () => {} };
        },
      }),
    });
    expect((await s.run()).kind).toBe('ready_to_push');
    expect(refusals).toBeLessThan(0);
    expect(s.fixes).toHaveLength(0);
    expect(s.times).toEqual({ rules: 1, build: 1, tests: 1 });
    expect(s.events.indexOf('verdict')).toBeLessThan(s.events.indexOf('start rules'));
  });

  it('sends only the findings when no runner could be had', async () => {
    const s = scenario({
      ci: CI.replace('rules:\n    runs-on: host', 'rules:\n    runs-on: ubuntu-24.04'),
      review: (round) => (round === 1 ? findings : approved),
      backend: (spawnStep) => ({
        kind: 'remote',
        acquire: async () => {
          if (s.fixes.length === 0) throw new Error('no runner claimed the job');
          return { spawnStep, release: async () => {} };
        },
      }),
    });
    expect((await s.run()).kind).toBe('ready_to_push');
    expect(s.fixes).toHaveLength(1);
    expect(s.fixes[0]!.failedStep).toBeUndefined();
    expect(s.attempts().filter((a) => a.startsWith('1 '))).toEqual([]);
  });

  it('remembers a pass on a retry when another first job got no runner', async () => {
    vi.stubEnv('FINALIZE_RETRY_RECOVERY_BLOCKS_PUSH', '1');
    setting('version: 1\njobs: [rules, build]\n');
    let refusals = 3;
    const s = scenario({
      ci: CI.replace(
        'rules:\n    runs-on: host\n    retries: 0',
        'rules:\n    runs-on: host\n    retries: 1',
      ).replace('build:\n    runs-on: host', 'build:\n    runs-on: ubuntu-24.04'),
      exit: (job, before) => (job === 'rules' && before === 0 ? 1 : 0),
      backend: (spawnStep) => ({
        kind: 'remote',
        acquire: async () => {
          if (refusals-- > 0) throw new Error('no runner claimed the job');
          return { spawnStep, release: async () => {} };
        },
      }),
    });
    try {
      expect((await s.run()).kind).toBe('ready_to_push');
    } finally {
      vi.unstubAllEnvs();
    }
    // Kept from the first stage, where it failed once before it passed.
    expect(s.times).toEqual({ rules: 2, build: 1, tests: 1 });
    expect(s.fixes).toHaveLength(0);
    expect(JSON.parse(s.status().flake_recovered_jobs ?? 'null')).toMatchObject({
      status: 'flake_recovered',
      jobs: [{ jobId: 'rules' }],
    });
  });

  it('starts every job after the approval without the setting', async () => {
    rmSync(path.join(dir, FIRST_JOBS_PATH));
    const s = scenario({
      exit: (job, before) => (job === 'rules' && before === 0 ? 1 : 0),
    });
    expect((await s.run()).kind).toBe('ready_to_push');
    expect(s.times).toEqual({ rules: 2, build: 2, tests: 2 });
    expect(s.events.indexOf('verdict')).toBeLessThan(
      Math.min(...['rules', 'build', 'tests'].map((j) => s.events.indexOf(`start ${j}`))),
    );
  });

  it('ends them when the run is stopped during the review', async () => {
    const signal = createFinalizeRunSignal();
    const s = scenario({
      signal,
      exit: () => new Promise(() => {}),
      review: async () => {
        await vi.waitFor(() => expect(s.events).toContain('start rules'));
        signal.abort();
        return approved;
      },
    });
    expect((await s.run()).kind).toBe('cancelled');
    expect(Object.values(s.jobs())).not.toContain('running');
    expect(Object.values(s.jobs())).not.toContain('queued');
  });

  it('ends them when the review fails', async () => {
    const s = scenario({
      exit: () => new Promise(() => {}),
      review: async () => {
        await vi.waitFor(() => expect(s.events).toContain('start rules'));
        return {
          ...{ kind: 'failed', failureReason: 'review_failed', detail: 'no verdict' },
          activeSecondsBilled: 0,
        } as ReviewerDispatchOutcome;
      },
    });
    expect((await s.run()).kind).toBe('failed');
    expect(Object.values(s.jobs())).not.toContain('running');
    expect(Object.values(s.jobs())).not.toContain('queued');
  });
});
