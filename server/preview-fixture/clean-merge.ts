/**
 * What happens to a passed run when main gains a change that merges cleanly
 * (finalize/clean-merge.ts): two runs whose Push can be pressed, one in a repo
 * that names `clean_merge_jobs` and one in a repo that does not, the fix round
 * of a clash, and the note of a refused automatic push.
 *
 * The two runs are real: a worktree with one commit, a passed run on it, and a
 * hosted main that moved afterwards. The blocks go through the writers and the
 * search for the clashing change that a run uses, so they say what a run says.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import config from '../config.js';
import { getDb, getStmts } from '../db.js';
import { CLEAN_MERGE_UNCHECKED_ERROR } from '../finalize/clean-merge.js';
import { parseCiConfig } from '../finalize/ci-config.js';
import { expandJobInstances } from '../finalize/ci-config-jobs.js';
import { dispatchFixMessage } from '../finalize/fix-dispatch.js';
import { findLandedChanges } from '../finalize/landed-changes.js';
import { resolveMaxParkedRestarts, writeParkedRestartTimeline } from '../finalize/parked-run.js';
import {
  annotateFinalizeRebaseReusedJobs,
  writeFinalizeReadyToPushTimeline,
  writeFinalizeRebaseResultTimeline,
  writeFinalizeReviewRoundTimeline,
  writeFinalizeRunStartedTimeline,
  type FinalizeRebaseResultArgs,
} from '../finalize/timeline-message.js';
import { gitHostRepoPath } from '../git-host/repo-store.js';
import type { SessionRow } from '../types.js';
import { createCheckout } from './bulk/create-hub.js';
import { commit, fixtureMainBeforeItMoved, git } from './collisions.js';
import {
  CLEAN_MERGE_CLASH_SESSION_NAME,
  CLEAN_MERGE_PUSH_SESSION_NAME,
  CLEAN_MERGE_REFUSED_SESSION_NAME,
} from './fixture.js';
import { hostFixtureCheckout } from './repository.js';
import { fixtureAgentId, type HubRequest } from './seed.js';

/** Hosted, with CI but without `clean_merge_jobs`. */
export const NO_CLEAN_MERGE_JOBS_PROJECT = {
  id: 'paper-trail',
  name: 'Paper Trail',
  color: '#14B8A6',
  icon: '🧾',
};
export const NO_CLEAN_MERGE_JOBS_SESSION = 'Describe the export format';

const MAIN = 'refs/heads/main';
/** Set in the hosted repo once main declares the jobs, naming the commit that does. */
const DECLARED_REF = 'refs/agent-hub/preview-fixture/clean-merge';

const ciYaml = (jobs: string[]): string =>
  'version: 2\non: [finalize]\njobs:\n' +
  jobs
    .map(
      (job) =>
        `  ${job}:\n    runs-on: ubuntu-24.04\n    steps:\n` +
        `      - name: Run ${job}\n        run: npm run ${job}\n`,
    )
    .join('');

// `checks` was there before, and other fixture runs passed it.
const CI = ciYaml(['checks', 'lint', 'build', 'consistency']);
const DECLARED = {
  '.agent-hub/ci.yaml': CI,
  '.agent-hub/base-drift.yaml': 'version: 1\nclean_merge_jobs: [consistency]\n',
  'config/jobs.yaml': 'jobs:\n  - card-reminders\n',
  'config/schedules.yaml': 'card-reminders: hourly\n',
};
const LANDED_SUBJECT = 'Add the nightly export job';
// Put together here: the sample repo contains this file, and a name it already
// has is not one the landed change added.
const LANDED_JOB = ['nightly', 'export', 'sweep'].join('-');
const LANDED = { 'config/jobs.yaml': `jobs:\n  - ${LANDED_JOB}\n  - card-reminders\n` };

type Call = <T>(method: 'GET' | 'POST', url: string, json?: unknown) => Promise<T>;

function caller(request: HubRequest): Call {
  return async <T>(method: 'GET' | 'POST', url: string, json?: unknown) => {
    const res = await request(method, url, json === undefined ? undefined : { json });
    if (res.status >= 300) {
      throw new Error(
        `Preview fixture: ${method} ${url}: ${res.status} ${JSON.stringify(res.body)}`,
      );
    }
    return res.body as T;
  };
}

/**
 * One commit in the session's worktree, and a full run that passed on it. The
 * run has a card, since Push needs one; a restart leaves passed runs alone.
 */
async function passRun(opts: {
  call: Call;
  projectId: string;
  sessionId: string;
  cardId: string;
  ci: string;
  message: string;
  file: string;
  text: string;
}): Promise<void> {
  const { call, projectId, sessionId } = opts;
  const stmts = getStmts();
  await call('POST', `/api/sessions/${sessionId}/workspace/ensure`);
  const session = stmts.getSession.get(sessionId) as SessionRow;
  const { worktree_path: cwd, worktree_branch: branch } = session;
  if (!cwd || !branch) throw new Error(`Preview fixture: "${session.name}" has no worktree`);
  const baseSha = await git(cwd, ['rev-parse', 'HEAD']);
  await mkdir(path.dirname(path.join(cwd, opts.file)), { recursive: true });
  await writeFile(path.join(cwd, opts.file), opts.text);
  await git(cwd, ['add', '--', opts.file]);
  await git(cwd, [
    ...['-c', 'user.name=Agent Hub Dev', '-c', 'user.email=dev@agent-hub.invalid'],
    ...['commit', '--quiet', '-m', opts.message],
  ]);
  const headSha = await git(cwd, ['rev-parse', 'HEAD']);

  stmts.updateSessionFinalizeAutomation.run('manual', sessionId);
  const runId = randomUUID();
  const endedAt = Date.now();
  const startedAt = endedAt - 6 * 60_000;
  stmts.insertFinalizeRun.run(
    ...[runId, opts.cardId, sessionId, projectId, branch, headSha, runId, 'running', 'tasks'],
    ...['ui_button', cwd, session.owner_user_id ?? 'preview-fixture', 'Agent Hub Dev'],
    ...['dev@agent-hub.invalid', null, startedAt, 'full'],
  );
  stmts.updateFinalizeRunLoopRound.run(1, runId);
  stmts.updateFinalizeRunValidatedBaseSha.run(baseSha, runId);
  stmts.updateFinalizeRunReviewerVerdict.run('approved', runId);
  const parsed = parseCiConfig(opts.ci);
  if (!parsed.ok) throw new Error(`Preview fixture: ${parsed.error.message}`);
  let stepIndex = 0;
  for (const { jobId, matrixKey, steps } of expandJobInstances(parsed.config, {})) {
    const times = [startedAt + 120_000, startedAt + 240_000];
    stmts.upsertFinalizeRunJob.run(runId, jobId, matrixKey, 'passed', 0, ...times, null);
    stmts.upsertFinalizeRunJobAttempt.run(
      ...[runId, jobId, matrixKey, 1, 'passed', 0, headSha, times[1]],
    );
    for (const step of steps) {
      stepIndex += 1;
      // Named as the job runner names them, or it will not take the result over.
      const name = `${jobId} / ${matrixKey} / ${step.name}`;
      stmts.upsertFinalizeRunStep.run(
        ...[runId, stepIndex, name, 'passed', 0, ...times, jobId, matrixKey],
      );
    }
  }
  const timeline = { stmts, broadcast: () => {} };
  const at = { sessionId, runId, round: 1 };
  writeFinalizeRunStartedTimeline(timeline, { ...at, triggerSource: 'ui_button', headSha });
  writeFinalizeRebaseResultTimeline(timeline, { ...at, ok: true, headSha });
  writeFinalizeReviewRoundTimeline(timeline, { ...at, verdict: 'approved', threads: [] });
  writeFinalizeReadyToPushTimeline(timeline, {
    ...{ ...at, validatedHeadSha: headSha, host: 'agenthub' },
  });
  stmts.markFinalizeRunReadyToPush.run(headSha, runId);
}

/** A round 2 on the combined code that failed, and the message the session got. */
async function writeClash(opts: {
  projectId: string;
  sessionId: string;
  repo: string;
  fromSha: string;
  toSha: string;
}): Promise<void> {
  const { projectId, sessionId, repo, fromSha, toSha } = opts;
  const stmts = getStmts();
  const timeline = { stmts, broadcast: () => {} };
  const runId = `preview-fixture-${projectId}-clean-merge-clash`;
  const sha = (round: number) => `${round}d5e`.repeat(10);
  writeFinalizeRebaseResultTimeline(timeline, {
    ...{ sessionId, runId, round: 1, ok: true, headSha: sha(1) },
  });
  writeFinalizeReviewRoundTimeline(timeline, {
    ...{ sessionId, runId, round: 1, verdict: 'approved', threads: [] },
  });
  const rebase: FinalizeRebaseResultArgs = {
    ...{ sessionId, runId, round: 2, ok: true, headSha: sha(2) },
    ...{ reloopReason: 'clean_merge_check', approvalKept: true },
  };
  const messageId = writeFinalizeRebaseResultTimeline(timeline, rebase);
  if (messageId) {
    const reusedJobs = ['build', 'lint'];
    annotateFinalizeRebaseReusedJobs(timeline, { messageId, rebase, reusedJobs });
  }
  const outputTail = [
    'FAIL  config/jobs.test.ts > every background job has a schedule',
    `AssertionError: no schedule for: ${LANDED_JOB}`,
    'Tests  1 failed | 11 passed (12)',
  ];
  await dispatchFixMessage(
    {
      ...timeline,
      // The turn is over as soon as the message is there; no agent starts.
      turnEnd: {
        subscribe: (_sessionId, onTurnEnd) => {
          queueMicrotask(() => onTurnEnd('turn_ended'));
          return () => {};
        },
      },
      log: () => {},
    },
    {
      ...{ runId, sessionId, projectId, cardId: '', triggerSource: 'agent_block' },
      trigger: {
        failedStep: {
          ...{ phase: 'tasks', jobId: 'consistency', name: 'consistency /  / Run consistency' },
          ...{ exitCode: 1, outputTail },
        },
        cleanMergeClash: await findLandedChanges({
          ...{ worktreePath: repo, baseBranch: 'main', fromSha, toSha },
          failureOutput: outputTail.join('\n'),
        }),
      },
    },
  );
}

/** The project whose repo names no jobs. Its main moves once the run passed. */
async function seedUndeclared(request: HubRequest, projectId: string): Promise<void> {
  const call = caller(request);
  const { name, color, icon } = NO_CLEAN_MERGE_JOBS_PROJECT;
  const projects = await call<Array<{ id: string }>>('GET', '/api/projects');
  if (projects.some((p) => p.id === projectId)) return;
  const cwd = path.join(config.dataDir, 'fixture-checkouts', projectId);
  if (!existsSync(path.join(cwd, '.git'))) createCheckout(cwd, name);
  const ci = ciYaml(['lint', 'test']);
  await commit(cwd, MAIN, `${MAIN}^0`, 'Add CI', { '.agent-hub/ci.yaml': ci });
  // The checkout has main checked out, and the commit went past it.
  await git(cwd, ['reset', '--hard', '--quiet']);
  await call('POST', '/api/projects', {
    ...{ id: projectId, name, color, icon, cwd },
    commands: { install: 'true' },
  });
  const agentId = `${projectId}-dev`;
  await call('POST', '/api/agents', {
    ...{ id: agentId, projectId, name: `${name} Dev`, role: 'dev', engine: 'claude-code' },
  });
  await hostFixtureCheckout({ request, projectId });
  const session = { name: NO_CLEAN_MERGE_JOBS_SESSION };
  const { id: sessionId } = await call<{ id: string }>(
    ...(['POST', `/api/agents/${agentId}/sessions`, session] as const),
  );
  const board = await call<{ columns: Array<{ id: string; name: string }> }>(
    ...(['GET', `/api/projects/${projectId}/board`] as const),
  );
  const { id: cardId } = await call<{ id: string }>(
    'POST',
    `/api/projects/${projectId}/board/cards`,
    {
      title: NO_CLEAN_MERGE_JOBS_SESSION,
      description: 'Say which columns an export has.',
      column_id: board.columns.find((c) => c.name === 'In Progress')!.id,
      session_id: sessionId,
    },
  );
  await passRun({
    ...{ call, projectId, sessionId, cardId, ci, message: NO_CLEAN_MERGE_JOBS_SESSION },
    ...{ file: 'docs/export.md', text: '# Export\n\nOne row per receipt.\n' },
  });
  await commit(gitHostRepoPath(projectId), MAIN, `${MAIN}^0`, 'Add a changelog', {
    'CHANGELOG.md': '# Changelog\n',
  });
}

/** Written once. The first run needs the hosted repo of collisions.ts. */
export async function seedFixtureCleanMerge(opts: {
  request: HubRequest;
  projectId: string;
  /** Overrides the id of the second project (tests). */
  undeclaredProjectId?: string;
}): Promise<void> {
  const { request, projectId } = opts;
  const db = getDb();
  const sessionNamed = (name: string): string => {
    const row = db
      .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
      .get(fixtureAgentId(projectId, 'dev'), name) as { id: string } | undefined;
    if (!row) throw new Error(`Preview fixture: no session "${name}"`);
    return row.id;
  };

  const refused = sessionNamed(CLEAN_MERGE_REFUSED_SESSION_NAME);
  getStmts().updateSessionFinalizeAutomation.run('push', refused);
  if (!db.prepare("SELECT 1 FROM messages WHERE session_id = ? AND role = 'system'").get(refused)) {
    writeParkedRestartTimeline(
      { stmts: getStmts(), broadcast: () => {} },
      {
        sessionId: refused,
        runId: `preview-fixture-${projectId}-clean-merge-parked`,
        newRunId: `preview-fixture-${projectId}-clean-merge-next`,
        refusal: CLEAN_MERGE_UNCHECKED_ERROR,
        ...{ restart: 1, limit: resolveMaxParkedRestarts() },
      },
    );
  }

  if (!(await fixtureMainBeforeItMoved({ request, projectId }))) return;
  const repo = gitHostRepoPath(projectId);
  if (!(await git(repo, ['for-each-ref', DECLARED_REF]))) {
    const declares = 'Check the lists that must follow a rule';
    const fromSha = await commit(repo, MAIN, `${MAIN}^0`, declares, DECLARED);
    const sessionId = sessionNamed(CLEAN_MERGE_PUSH_SESSION_NAME);
    const card = db.prepare('SELECT id FROM kanban_cards WHERE session_id = ?').get(sessionId);
    await passRun({
      ...{ call: caller(request), projectId, sessionId, ci: CI },
      cardId: (card as { id: string }).id,
      message: CLEAN_MERGE_PUSH_SESSION_NAME,
      file: 'docs/guides/card-colors.md',
      text: '# Card colors\n\nA card has the color of its epic.\n',
    });
    const toSha = await commit(repo, MAIN, fromSha, LANDED_SUBJECT, LANDED);
    const clash = sessionNamed(CLEAN_MERGE_CLASH_SESSION_NAME);
    await writeClash({ projectId, sessionId: clash, repo, fromSha, toSha });
    await git(repo, ['update-ref', DECLARED_REF, fromSha]);
  }
  await seedUndeclared(request, opts.undeclaredProjectId ?? NO_CLEAN_MERGE_JOBS_PROJECT.id);
}
