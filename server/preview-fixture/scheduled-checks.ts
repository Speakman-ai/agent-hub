/**
 * Runs of scheduled checks: one check that failed twice, with the one card that names
 * the tests, one that is running, and one that failed on the commit of a pull request
 * whose own CI passed.
 */
import { randomUUID } from 'crypto';
import config from '../config.js';
import { getDb, getStmts } from '../db.js';
import { createFinalizeStepLogStore } from '../finalize/finalize-log-store.js';
import {
  registerFinalizeRunAbort,
  unregisterFinalizeRunAbort,
} from '../finalize/run-abort-registry.js';
import { gitHostRepoPath } from '../git-host/repo-store.js';
import { recordCheckResult } from '../scheduled-checks/card.js';
import type { FinalizeRunRow } from '../types.js';
import { commit } from './collisions.js';
import type { HubRequest } from './seed.js';

const HEAD_SHA = 'e5f6'.repeat(10);
const CHECK = {
  id: 'future-clock',
  title: 'tests that fail on a later date',
  help: 'Give the test a fixed clock or a date relative to now.',
};
const FAILURES = [
  ['keeps the session until its date'],
  ['keeps the session until its date', 'invite is still valid'],
];

/** Written once. Returns false when it is there already. */
export async function seedFixtureScheduledCheck(projectId: string): Promise<boolean> {
  const stmts = getStmts();
  const runId = (n: number): string => `preview-fixture-${projectId}-scheduled-${n}`;
  if (stmts.getFinalizeRun.get(runId(0))) return false;
  const logStore = createFinalizeStepLogStore(config);
  for (const [n, tests] of FAILURES.entries()) {
    const sessionId = randomUUID();
    const name = `CI · scheduled/${CHECK.id} @ ${HEAD_SHA.slice(0, 8)}`;
    stmts.createSession.run(sessionId, 'ci-push', name, 'claude-code', 'none', 0, 0, 1);
    stmts.insertFinalizeRun.run(
      ...[runId(n), 'ci-push', sessionId, projectId, `scheduled/${CHECK.id}`, HEAD_SHA],
      ...[runId(n), 'queued', null, 'scheduled', null],
      ...['system', 'Agent Hub CI', 'ci@agent-hub.local', null],
      ...[Date.now() - (FAILURES.length - n) * 60_000, 'checks'],
    );
    const step = 'Tests under later clocks';
    stmts.upsertFinalizeRunStep.run(runId(n), 1, step, 'failed', 1, null, null, CHECK.id, '');
    stmts.beginFinalizeRunStepAttempt.run(runId(n), runId(n), 1);
    const lines = tests.map((test) => {
      const failed = { file: 'server/sample.test.ts', test, detail: '60 days ahead' };
      return { stream: 'stdout' as const, text: `::failed-test::${JSON.stringify(failed)}` };
    });
    const log = await logStore.write(
      runId(n),
      1,
      { lines, truncated: false, totalLines: lines.length },
      runId(n),
    );
    stmts.attachFinalizeRunStepLog.run(
      ...[log.storage_kind, log.storage_bucket, log.storage_region, log.key, log.lines, 0],
      ...[runId(n), 1, runId(n)],
    );
    stmts.failFinalizeRun.run('failed', 'checks_failed', runId(n));
    await recordCheckResult(
      { broadcast: () => {}, logStore },
      CHECK,
      stmts.getFinalizeRun.get(runId(n)) as FinalizeRunRow,
    );
  }
  return true;
}

interface SeededCiRun {
  runId: string;
  projectId: string;
  trigger: 'scheduled' | 'pr_push';
  branch: string;
  headSha: string;
  idempotencyKey: string;
  job: string;
  state: 'passed' | 'failed' | 'running';
  startedAt: number;
  endedAt: number | null;
}

/** A run with one job of one step, under a log session without an owner, as push CI has it. */
function insertCiRun(run: SeededCiRun): void {
  const stmts = getStmts();
  const sessionId = randomUUID();
  const name = `CI · ${run.branch} @ ${run.headSha.slice(0, 8)}`;
  stmts.createSession.run(sessionId, 'ci-push', name, 'claude-code', 'none', 0, 0, 1);
  const running = run.state === 'running';
  stmts.insertFinalizeRun.run(
    ...[run.runId, 'ci-push', sessionId, run.projectId, run.branch, run.headSha],
    ...[run.idempotencyKey, running ? 'running' : 'queued', running ? 'tasks' : null],
    ...[run.trigger, null, 'system', 'Agent Hub CI', 'ci@agent-hub.local', null],
    ...[run.startedAt, 'checks'],
  );
  const exitCode = { passed: 0, failed: 1, running: null }[run.state];
  const result = [run.state, exitCode, run.startedAt, run.endedAt];
  stmts.upsertFinalizeRunJob.run(run.runId, run.job, '', ...result, null);
  stmts.upsertFinalizeRunStep.run(run.runId, 1, `${run.job} / Run`, ...result, run.job, '');
  if (run.state === 'passed') stmts.failFinalizeRun.run('succeeded', null, run.runId);
  if (run.state === 'failed') stmts.failFinalizeRun.run('failed', 'checks_failed', run.runId);
}

/**
 * A scheduled run that goes on until someone stops it. Needed on every boot: the boot
 * sweep ends active runs. Its running step keeps the stuck-run reaper away. No runner
 * is behind it, so the end of its job after a stop is written here as a runner does:
 * failed, with the exit code of a killed step.
 */
export function seedFixtureRunningScheduledCheck(projectId: string): void {
  const db = getDb();
  const stmts = getStmts();
  const runId = `preview-fixture-${projectId}-scheduled-running`;
  const job = 'docs-links';
  const startedAt = Date.now();
  const old = stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined;
  if (old) {
    db.prepare('DELETE FROM finalize_run_steps WHERE run_id = ?').run(runId);
    db.prepare('DELETE FROM finalize_run_jobs WHERE run_id = ?').run(runId);
    db.prepare('DELETE FROM finalize_runs WHERE id = ?').run(runId);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(old.session_id);
  }
  insertCiRun({
    ...{ runId, projectId, trigger: 'scheduled', idempotencyKey: runId },
    ...{ branch: 'scheduled/docs-links', headSha: HEAD_SHA, job },
    ...{ state: 'running', startedAt, endedAt: null },
  });
  registerFinalizeRunAbort(runId, () => {
    const result = ['failed', 143, startedAt, Date.now()];
    stmts.upsertFinalizeRunStep.run(runId, 1, `${job} / Run`, ...result, job, '');
    stmts.upsertFinalizeRunJob.run(runId, job, '', ...result, null);
    unregisterFinalizeRunAbort(runId);
  });
}

const PULL = {
  headBranch: 'docs/scheduled-checks-guide',
  title: 'Add a guide to scheduled checks',
  body: 'Its CI passed. A scheduled check failed later on the same commit.',
};

/** Written once. Needs the hosted repo; returns false without it. */
export async function seedFixtureScheduledCheckOnPull(opts: {
  request: HubRequest;
  projectId: string;
}): Promise<boolean> {
  const { request, projectId } = opts;
  const base = `/api/projects/${encodeURIComponent(projectId)}`;
  const host = await request('GET', `${base}/git-host`);
  if (!(host.body as { enabled?: boolean }).enabled) return false;
  const runId = (kind: string): string => `preview-fixture-${projectId}-pull-${kind}`;
  if (getStmts().getFinalizeRun.get(runId('ci'))) return false;

  const headSha = await commit(
    gitHostRepoPath(projectId),
    `refs/heads/${PULL.headBranch}`,
    'refs/heads/main^0',
    PULL.title,
    { 'docs/guides/scheduled-checks.md': '# Scheduled checks\n\nThey run at night.\n' },
  );
  const now = Date.now();
  const minutesAgo = (n: number): number => now - n * 60_000;
  // Before the pull request opens, and under push CI's own key: the commit then
  // has its run, and opening starts none.
  insertCiRun({
    ...{ runId: runId('ci'), projectId, trigger: 'pr_push', branch: PULL.headBranch, headSha },
    ...{ idempotencyKey: `git-push|${projectId}|${headSha}`, job: 'checks' },
    ...{ state: 'passed', startedAt: minutesAgo(12), endedAt: minutesAgo(10) },
  });
  insertCiRun({
    ...{ runId: runId('scheduled'), projectId, trigger: 'scheduled', headSha },
    ...{ branch: 'scheduled/nightly-audit', idempotencyKey: runId('scheduled') },
    ...{ job: 'nightly-audit', state: 'failed' },
    ...{ startedAt: minutesAgo(5), endedAt: minutesAgo(4) },
  });
  const pull = await request('POST', `${base}/pulls`, { json: { ...PULL, baseBranch: 'main' } });
  if (pull.status !== 201) {
    throw new Error(`Preview fixture: opening "${PULL.title}": ${JSON.stringify(pull.body)}`);
  }
  return true;
}
