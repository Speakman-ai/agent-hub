/**
 * Project Tide Clock: sessions a Hub restart interrupted around a Finalize run,
 * written as the database has them while the Hub is down. At the end the Hub's
 * own startup recovery handles them, so what happens next is what a real restart
 * does. Each session's first message says what state it was in.
 *
 * The stand-in agent commits what is open when a finding asks for it
 * (`fake-agent-cli.sh`).
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import config from '../config.js';
import { getDb, getStmts } from '../db.js';
import { listInterruptedFinalizeRuns } from '../finalize/boot-recovery.js';
import { retriggerInterruptedFinalizeRunsOnBoot } from '../finalize/boot-retrigger.js';
import { composeDispatchBody } from '../finalize/fix-dispatch.js';
import { recordReviewRound } from '../finalize/review-history.js';
import {
  writeFinalizeRebaseResultTimeline,
  writeFinalizeReviewRoundTimeline,
  writeFinalizeRunStartedTimeline,
  writeFinalizeRunTerminalTimeline,
} from '../finalize/timeline-message.js';
import {
  reconcileOrphanedTasks,
  scheduleOrphanResumes,
  type OrphanResumeDeps,
  type OrphanedTaskDeps,
} from '../orphaned-tasks.js';
import { buildRunCancelledSystemMessage } from '../process-termination.js';
import { MAX_RESUME_ATTEMPTS } from '../resume-attempts.js';
import { buildRestartResumeNotice, buildRestartResumePrompt } from '../restart-resume-notice.js';
import { runsNotHeldByATurn, saveRestartResume } from '../restart-resumes.js';
import type { ReviewerThreadRow, RouteDeps, SessionRow } from '../types.js';
import { createCheckout } from './bulk/create-hub.js';
import { commit, git } from './collisions.js';
import { hostFixtureCheckout } from './repository.js';
import type { HubRequest } from './seed.js';

export const RESTART_PROJECT = {
  id: 'tide-clock',
  name: 'Tide Clock',
  color: '#0EA5E9',
  icon: '🌊',
};

/** One session per state, in the order of `RESTART_SESSIONS`. */
export const RESTART_SESSIONS = {
  openChanges: 'Show the next high tide',
  committed: 'Show the tide height in feet',
  inReview: 'Name the harbor in the header',
  inChecks: 'Round the tide times',
  cutOff: 'Warn before a spring tide',
  pushed: 'Show the moon phase',
  notResumable: 'Cache the tide table',
  twice: 'Print the week of tides',
  laterTurn: 'Sort the harbors by name',
} as const;
type Kind = keyof typeof RESTART_SESSIONS;

const ABOUT: Record<Kind, string> = {
  openChanges:
    'Sample: the Hub stopped in a Finalize fix turn with changes that are not committed. Finalize starts by itself here.',
  committed:
    'Sample: the Hub stopped in a Finalize fix turn with everything committed. This session is set to Build.',
  inReview: 'Sample: the Hub stopped while Finalize was in review. No agent turn was running.',
  inChecks: 'Sample: the Hub stopped while Finalize was in the checks. No agent turn was running.',
  cutOff:
    'Sample: the Hub stopped in a fix turn for three findings, and the saved message of that turn is cut off before the last one.',
  pushed:
    'Sample: the Hub stopped in a fix turn, and the change was pushed before the turn could be resumed.',
  notResumable: `Sample: the Hub stopped in a fix turn that restarts had interrupted ${MAX_RESUME_ATTEMPTS} times before. The limit is ${MAX_RESUME_ATTEMPTS} automatic resumes, and it is checked as soon as the Hub starts.`,
  twice: 'Sample: the Hub stopped in a fix turn, and stopped again while the resumed turn ran.',
  laterTurn:
    'Sample: the Hub stopped in a turn, and another turn ran after the restart before the first one could be resumed.',
};

/** Read by the stand-in agent. */
const COMMIT_REQUEST = 'Commit the open changes of this sample.';
const FINDINGS = [
  '**[7/10]** The page does not say which harbor the time is for.',
  `**[6/10]** The change is not committed yet. ${COMMIT_REQUEST}`,
  '**[6/10]** The page shows yesterday when the clock passes midnight.',
];
const FILE = 'docs/tides.md';

interface RecoveryDeps {
  routeDeps: RouteDeps;
  saveErrorMessage: OrphanedTaskDeps['saveErrorMessage'];
  resumeDeps: OrphanResumeDeps;
}

export async function seedFixtureRestartResumes(
  opts: { request: HubRequest; projectId?: string } & RecoveryDeps,
): Promise<void> {
  const { request } = opts;
  const projectId = opts.projectId ?? RESTART_PROJECT.id;
  const db = getDb();
  const stmts = getStmts();
  const timeline = { stmts, broadcast: () => {} };
  const call = async <T>(method: 'GET' | 'POST', url: string, json?: unknown): Promise<T> => {
    const res = await request(method, url, json === undefined ? undefined : { json });
    if (res.status >= 300) {
      throw new Error(
        `Preview fixture: ${method} ${url}: ${res.status} ${JSON.stringify(res.body)}`,
      );
    }
    return res.body as T;
  };

  const projects = await call<Array<{ id: string }>>('GET', '/api/projects');
  if (projects.some((p) => p.id === projectId)) return;
  const cwd = path.join(config.dataDir, 'fixture-checkouts', projectId);
  if (!existsSync(path.join(cwd, '.git'))) createCheckout(cwd, RESTART_PROJECT.name);
  await commit(cwd, 'refs/heads/main', 'refs/heads/main^0', 'Add CI', {
    '.agent-hub/ci.yaml':
      'version: 2\non: [finalize]\njobs:\n  lint:\n    runs-on: ubuntu-24.04\n    steps:\n      - name: Lint\n        run: npm run lint\n',
  });
  await git(cwd, ['reset', '--hard', '--quiet']);
  await call('POST', '/api/projects', {
    ...{ ...RESTART_PROJECT, id: projectId, cwd },
    commands: { install: 'true' },
  });
  const agentId = `${projectId}-dev`;
  for (const role of ['dev', 'reviewer']) {
    await call('POST', '/api/agents', {
      ...{ id: `${projectId}-${role}`, projectId, role, engine: 'claude-code' },
      name: `${RESTART_PROJECT.name} ${role === 'dev' ? 'Dev' : 'Reviewer'}`,
    });
  }
  await hostFixtureCheckout({ request, projectId });
  const board = await call<{ columns: Array<{ id: string; name: string }> }>(
    ...(['GET', `/api/projects/${projectId}/board`] as const),
  );
  const columnId = board.columns.find((c) => c.name === 'In Progress')!.id;
  const say = (sessionId: string, role: string, content: string, metadata?: object): string => {
    const id = randomUUID();
    const none = [null, null, null];
    const meta = metadata ? JSON.stringify(metadata) : null;
    stmts.addMessage.run(id, sessionId, role, content, ...none, meta, ...none);
    return id;
  };

  const sessionIds = new Set<string>();
  const startedAt = Date.now() - 10 * 60_000;
  for (const kind of Object.keys(RESTART_SESSIONS) as Kind[]) {
    const name = RESTART_SESSIONS[kind];
    const { id: sessionId } = await call<{ id: string }>(
      ...(['POST', `/api/agents/${agentId}/sessions`, { name }] as const),
    );
    sessionIds.add(sessionId);
    const { id: cardId } = await call<{ id: string }>(
      ...(['POST', `/api/projects/${projectId}/board/cards`] as const),
      { title: name, description: ABOUT[kind], column_id: columnId, session_id: sessionId },
    );
    await call('POST', `/api/sessions/${sessionId}/workspace/ensure`);
    const session = stmts.getSession.get(sessionId) as SessionRow;
    const { worktree_path: worktree, worktree_branch: branch } = session;
    if (!worktree || !branch) throw new Error(`Preview fixture: "${name}" has no worktree`);
    const file = path.join(worktree, FILE);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `# ${name}\n`);
    await git(worktree, ['add', '--', FILE]);
    await git(worktree, [
      ...['-c', 'user.name=Tide Clock Dev', '-c', 'user.email=dev@agent-hub.invalid'],
      ...['commit', '--quiet', '-m', name],
    ]);
    const headSha = await git(worktree, ['rev-parse', 'HEAD']);
    if (kind === 'openChanges' || kind === 'twice') {
      await writeFile(file, `# ${name}\n\nTimes are for the chosen harbor.\n`);
    }
    // At `review` nothing is pushed, so a sample stays as it ended.
    const level = kind === 'committed' || kind === 'cutOff' ? 'manual' : 'review';
    stmts.updateSessionFinalizeAutomation.run(level, sessionId);

    say(sessionId, 'user', ABOUT[kind]);
    if (kind === 'laterTurn') {
      const notice = say(sessionId, 'assistant', buildRestartResumeNotice());
      say(sessionId, 'user', 'Sort them by distance instead.');
      say(sessionId, 'assistant', 'The harbors are sorted by distance now.');
      saveRestartResume(stmts, {
        ...{ session_id: sessionId, agent_id: agentId, work: ABOUT[kind], run: null },
        content: buildRestartResumePrompt({ hasEngineSession: true }),
        ...{ notice_message_id: notice, state: 'waiting', interrupted_at: startedAt },
      });
      continue;
    }
    say(sessionId, 'assistant', 'The change is committed.');

    const insertRun = (status: string, phase: string, at: number): string => {
      const runId = randomUUID();
      stmts.insertFinalizeRun.run(
        ...[runId, cardId, sessionId, projectId, branch, headSha, runId, status, phase],
        ...['agent_block', worktree, session.owner_user_id ?? 'preview-fixture'],
        ...['Tide Clock Dev', 'dev@agent-hub.invalid', null, at, 'full'],
      );
      stmts.updateFinalizeRunLoopRound.run(1, runId);
      writeFinalizeRunStartedTimeline(timeline, {
        ...{ sessionId, runId, triggerSource: 'agent_block', headSha },
      });
      return runId;
    };
    const reviewing = kind === 'inReview';
    const checking = kind === 'inChecks';
    const runId = insertRun(
      reviewing ? 'reviewing' : checking ? 'running' : 'dispatching',
      checking ? 'tasks' : 'review',
      startedAt,
    );
    const at = { sessionId, runId, round: 1 };
    writeFinalizeRebaseResultTimeline(timeline, { ...at, ok: true, headSha });
    if (reviewing) continue;
    if (checking) {
      stmts.updateFinalizeRunReviewerVerdict.run('approved', runId);
      writeFinalizeReviewRoundTimeline(timeline, { ...at, verdict: 'approved', threads: [] });
      continue;
    }

    const findings = FINDINGS.map((body, i) => ({
      ...{ id: randomUUID(), body, file_path: FILE, line_start: i + 1, line_end: i + 1 },
    }));
    stmts.updateFinalizeRunReviewerVerdict.run('changes_requested', runId);
    recordReviewRound(stmts, {
      ...{ runId, projectId, cardId, sessionId, loopRound: 1, headSha },
      ...{ verdict: 'changes_requested', findings },
    });
    writeFinalizeReviewRoundTimeline(timeline, {
      ...{ ...at, verdict: 'changes_requested', threads: findings },
    });
    const whole = composeDispatchBody({
      reviewerVerdict: 'changes_requested',
      reviewerThreads: findings as unknown as ReviewerThreadRow[],
    });
    const body = kind === 'cutOff' ? whole.slice(0, whole.indexOf(FINDINGS[2]!)).trimEnd() : whole;
    say(sessionId, 'system', body, {
      ...{ kind: 'finalize_fix_dispatch', runId, cardId, projectId },
      ...{ triggerSource: 'agent_block', reviewerVerdict: 'changes_requested' },
      reviewerThreadCount: findings.length,
    });
    const cancelled = () =>
      say(sessionId, 'system', buildRunCancelledSystemMessage('server_shutdown'));
    cancelled();
    const held = { runId, sessionId, cardId, projectId, headSha };
    const content = buildRestartResumePrompt({
      ...{ hasEngineSession: false, forFinalize: true, taskPrompt: body },
    });

    if (kind === 'pushed' || kind === 'twice') {
      // An earlier boot swept the run and wrote the notice.
      db.prepare('UPDATE finalize_runs SET status = ?, failure_reason = ? WHERE id = ?').run(
        ...['infra_error', INTERRUPTED, runId],
      );
      const notice = say(sessionId, 'assistant', buildRestartResumeNotice());
      saveRestartResume(stmts, {
        ...{ session_id: sessionId, agent_id: agentId, content, work: body, run: held },
        ...{ notice_message_id: notice, interrupted_at: startedAt + 60_000 },
        state: kind === 'twice' ? 'started' : 'waiting',
      });
    }
    if (kind === 'pushed') {
      const pushedRun = insertRun('reviewing', 'review', startedAt + 120_000);
      writeFinalizeReviewRoundTimeline(timeline, {
        ...{ sessionId, runId: pushedRun, round: 1, verdict: 'approved', threads: [] },
      });
      db.prepare("UPDATE finalize_runs SET status = 'pushed', ended_at = ? WHERE id = ?").run(
        ...[startedAt + 180_000, pushedRun],
      );
      writeFinalizeRunTerminalTimeline(timeline, {
        ...{ sessionId, runId: pushedRun, status: 'pushed', failureReason: null },
      });
      continue;
    }
    if (kind === 'twice') {
      say(sessionId, 'user', content);
      cancelled();
    }
    const attempts = kind === 'notResumable' ? MAX_RESUME_ATTEMPTS : kind === 'twice' ? 1 : 0;
    for (let i = 0; i < attempts; i++) stmts.incrementSessionResumeAttempts.run(sessionId);
    const prompt = kind === 'twice' ? content : body;
    const task = [sessionId, randomUUID(), agentId, null, prompt, 'claude-code', session.model];
    stmts.insertActiveTask.run(...task);
  }
  recover(sessionIds, opts);
}

const INTERRUPTED = 'Finalize run interrupted (server restart or crash)';

/** The steps of a Hub start, for the samples alone: the other sessions are working. */
function recover(onlySessions: ReadonlySet<string>, deps: RecoveryDeps): void {
  const stmts = getStmts();
  const resumes = reconcileOrphanedTasks({
    ...{ stmts, onlySessions, saveErrorMessage: deps.saveErrorMessage },
    listKilledShells: () => [],
  });
  const runs = listInterruptedFinalizeRuns(stmts).filter((r) => onlySessions.has(r.sessionId));
  const sweep = getDb().prepare(
    `UPDATE finalize_runs SET status = 'infra_error', failure_reason = ?, phase = NULL, ended_at = ?
      WHERE id = ?`,
  );
  for (const run of runs) sweep.run(INTERRUPTED, Date.now(), run.runId);
  void retriggerInterruptedFinalizeRunsOnBoot(deps.routeDeps, runsNotHeldByATurn(stmts, runs));
  scheduleOrphanResumes(resumes, { ...deps.resumeDeps, onlySessions });
}
