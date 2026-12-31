import './test/setup.js';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentDbHandle, getDb, getStmts, initDb, openDbHandle } from './db.js';
import { agentActivity, scheduleAgentTurn } from './devtools/agent-activity.js';
import { createQaEnvironmentService } from './finalize/qa-environment.js';
import { createQaEnvironmentSlots } from './finalize/qa-environment-slots.js';
import { createQaEnvironmentStore } from './finalize/qa-environment-store.js';
import type {
  EnvironmentRunnerStatus,
  ManagedEnvironmentRunner,
} from './preview/pr-environment-runner.js';
import { resolvePreviewDriveOrigin, runPreviewReActStep } from './preview/preview-react.js';
import {
  createQaEnvironment,
  finalizeQaCredentials,
  listQaEnvironments,
  qaPasswordPlaceholder,
  qaStepGuard,
  updateQaEnvironment,
} from './qa-environments.js';
import {
  QA_ENGINE_RETRIES,
  QA_ENVIRONMENT_RUN_IDLE_MS,
  createQaEnvironmentRunRecovery,
  onQaEnvironmentRunTurnEnd,
  waitForQaRun,
  type QaEnvironmentRunDeps,
} from './qa-environment-runs.js';
import { launchQaRun, type QaRunLaunchDeps } from './qa-run-launch.js';
import {
  qaEnvironmentRunAnswer,
  resolveSessionPreviewTarget,
  runEnvironmentPreviewStep,
  unbindQaEnvironmentRun,
  type SessionPreviewTarget,
} from './qa-run-preview-target.js';
import { refusedQaLogins, reportQaSignIn } from './qa-logins.js';
import { qaRunCredentials } from './qa-run-credentials.js';
import {
  addQaCase,
  approveQaPlan,
  completeQaRunIfCovered,
  finishQaRun,
  qaRunCaseIds,
  recordQaResult,
  startQaRun,
} from './qa-status.js';
import { setActivePollerLookup } from './session-state.js';
import { beginTurnTail, endTurnTail } from './session-turn-tail.js';
import { __setSecretCryptoKeyFilePathForTests } from './secret-crypto.js';
import type { Agent, ChatMessage, Project } from './types.js';

vi.mock('./effective-model.js', () => ({
  resolveAgentSpawnEngineAndModel: () => ({ engine: 'claude-code', model: 'sonnet' }),
  resolveEffectiveModel: (_cfg: unknown, engine: string) => `${engine}-model`,
}));
const availableEngines = vi.hoisted(() => new Set<string>());
vi.mock('./engine-availability.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./engine-availability.js')>();
  return {
    ...actual,
    probeAllEngineAvailability: async () =>
      Object.fromEntries(
        actual.ALL_SUPPORTED_ENGINES.map((e) => [e, { available: availableEngines.has(e) }]),
      ),
  };
});
const holder = vi.hoisted(() => ({ service: null as unknown }));
vi.mock('./finalize/qa-environment-setup.js', () => ({
  finalizeQaEnvironments: () => holder.service,
}));
vi.mock('./preview/preview-react.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./preview/preview-react.js')>();
  return { ...actual, runPreviewReActStep: vi.fn(actual.runPreviewReActStep) };
});

const thisOrg = () => [{ orgId: 'a', handle: currentDbHandle(), error: null }];
const SHA = 'c'.repeat(40);
const ENV = 'env-1';
const project: Project = {
  id: 'proj',
  name: 'Proj',
  cwd: '/tmp/proj',
  ahw: '/tmp/proj-ahw',
  agents: [
    { id: 'proj-dev', name: 'Dev', role: 'dev' } as Agent,
    { id: 'proj-qa', name: 'QA', role: 'qa' } as Agent,
  ],
} as Project;

let runner: EnvironmentRunnerStatus;
const handleChat = vi.fn(async (_ws: unknown, msg: ChatMessage) => {
  msg._onUserMessagePersisted?.(msg._acceptTurn?.({ busy: false }) ?? true);
});
const activeProcesses = new Map<string, unknown>();
let shellArmed = false;
const deps = {
  findProject: (id: string) => (id === 'proj' ? project : null),
  broadcast: vi.fn(),
  handleChat,
  getDevServerRuntime: () => null,
  config: {},
  activeProcesses,
  getBackgroundShellRuntime: () => ({ hasArmedWatch: () => shellArmed }),
} as unknown as QaEnvironmentRunDeps & QaRunLaunchDeps;

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-env-runs-'));
  __setSecretCryptoKeyFilePathForTests(path.join(dir, 'key'));
  initDb(dir);
});

beforeEach(() => {
  vi.clearAllMocks();
  getDb().exec(
    'DELETE FROM qa_plans; DELETE FROM qa_environments; DELETE FROM finalize_qa_environments',
  );
  runner = { state: 'ready', upstream: { host: '10.0.0.4', port: 32111 }, detail: null };
  const store = createQaEnvironmentStore(getDb());
  holder.service = createQaEnvironmentService({
    store,
    runner: () =>
      ({
        kind: 'remote',
        status: async () => runner,
        readLogs: async (_ref: string, cursor: number) => ({ lines: [], cursor }),
        captureContainerLogs: async () => [],
        teardown: async () => ({ confirmed: true, detail: null }),
      }) as unknown as ManagedEnvironmentRunner,
    resolvers: {},
    orgId: 'org',
    slots: createQaEnvironmentSlots({ live: () => [] }),
    log: () => {},
  });
  store.insert({
    id: ENV,
    runId: 'frun',
    sessionId: null,
    projectId: 'proj',
    orgId: 'org',
    headSha: SHA,
    attempt: 1,
    source: 'preview',
    runnerKind: 'remote',
    runnerRef: 'ref',
    waitingReason: null,
    createdAt: Date.now(),
    deadlineAt: Date.now() + 3_600_000,
  });
  store.markReady(ENV, runner.upstream!, Date.now());
  store.appendLog(ENV, ['web | listening']);
});

afterEach(() => {
  vi.useRealTimers();
});

const service = () =>
  holder.service as ReturnType<typeof createQaEnvironmentService> & Record<string, never>;

function plan() {
  const id = `plan-${Math.random().toString(36).slice(2)}`;
  getStmts().insertQaPlan.run(id, 'proj', 'finalize', 'Checkout', '', null, null);
  const cases = [addQaCase(id, { title: 'Login' }), addQaCase(id, { title: 'Pay' })];
  return { plan: approveQaPlan(id), caseIds: cases.map((c) => c.id) };
}

async function launch(environmentId = ENV) {
  const p = plan();
  const res = await launchQaRun(deps, p.plan, {
    startedBy: null,
    ownerUserId: null,
    environmentId,
  });
  if (!res.ok) throw new Error(res.error);
  return { ...p, ...res, seed: handleChat.mock.calls.at(-1)![1].content as string };
}

function targetOf(sessionId: string) {
  return resolveSessionPreviewTarget({ stmts: getStmts(), sessionId, runtimes: [null] });
}
const environmentTargetOf = (sessionId: string) =>
  targetOf(sessionId) as Extract<SessionPreviewTarget, { kind: 'environment' }>;

describe('launching a run against an environment', () => {
  it('opens a hidden QA session for it, and marks it running', async () => {
    const { run, plan: p, caseIds, sessionId, agentId, seed } = await launch();
    expect(agentId).toBe('proj-qa');
    expect(run).toMatchObject({ status: 'running', scope: 'full', iteration: 1 });
    expect(run).toMatchObject({ session_id: sessionId, started_at: expect.any(String) });
    expect(qaRunCaseIds(run)).toEqual(caseIds);
    expect(getStmts().getQaPlan.get(p.id)!.status).toBe('in_progress');
    expect(seed).toContain(run.id);
    // Hidden like the docs agent's sessions: never listed in the sidebar.
    expect(getStmts().getSession.get(sessionId)).toMatchObject({
      agent_id: 'proj-qa',
      session_mode: 'qa',
      hidden: 1,
      name: '[QA run #1] Checkout',
    });
    expect(getStmts().getSessions.all('proj-qa')).toEqual([]);
    const events = vi.mocked(deps.broadcast).mock.calls.map(([e]) => e);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'qa_update', action: 'run_started', planId: p.id }),
    );
    expect(events.some((e) => e.type === 'session_created')).toBe(false);
  });

  it('cancels the run and drops the session when the seed is not accepted', async () => {
    handleChat.mockImplementationOnce(async (_ws, msg) => msg._onUserMessagePersisted?.(false));
    const p = plan();
    const opts = { startedBy: null, ownerUserId: null, environmentId: ENV };
    const res = await launchQaRun(deps, p.plan, opts);
    expect(res).toMatchObject({ ok: false, status: 502, code: 'spawn_failed' });
    const [run] = getStmts().listQaRunsByPlan.all(p.plan.id);
    expect(run).toMatchObject({ status: 'cancelled', session_id: null });
    // The plan is not stuck behind a phantom active run.
    expect(await launchQaRun(deps, p.plan, opts)).toMatchObject({
      ok: true,
      run: { iteration: 2 },
    });
  });

  it('refuses a project without a QA agent, without a run', async () => {
    const p = plan();
    const agents = project.agents;
    project.agents = [agents[0]!];
    try {
      const opts = { startedBy: null, ownerUserId: null, environmentId: ENV };
      expect(await launchQaRun(deps, p.plan, opts)).toMatchObject({ code: 'no_qa_agent' });
      expect(getStmts().listQaRunsByPlan.all(p.plan.id)).toEqual([]);
    } finally {
      project.agents = agents;
    }
  });

  it('stores the environment and tested commit, and pins the preview tool to it', async () => {
    const { run, sessionId } = await launch();
    expect(run).toMatchObject({
      status: 'running',
      finalize_environment_id: ENV,
      head_sha: SHA,
    });
    const target = targetOf(sessionId);
    expect(target.kind).toBe('environment');
    expect(resolvePreviewDriveOrigin(target.runtime, target.ownerSessionId)).toEqual({
      ok: true,
      origin: 'http://10.0.0.4:32111',
    });
  });

  it('seeds the commit, not the plan URL or the environment address', async () => {
    const { seed, caseIds } = await launch();
    expect(seed).toContain(SHA);
    for (const id of caseIds) expect(seed).toContain(id);
    expect(seed).not.toContain('staging.example.com');
    expect(seed).not.toContain('10.0.0.4');
    expect(seed).toContain('disposable environment');
    expect(seed).toContain('No test accounts are defined');
  });

  it('remembers the accounts as the agent was given them', async () => {
    const env = createQaEnvironment('proj', {
      name: 'Finalize',
      purpose: 'finalize',
      accounts: [{ label: 'Admin', username: 'given', password: 'pw' }],
    });
    const { id } = env.accounts[0]!;
    const given = finalizeQaCredentials('proj').get(id);
    const { run, seed } = await launch();
    expect(seed).toContain('given');
    updateQaEnvironment('proj', env.id, {
      accounts: [{ id, label: 'Admin', username: 'later' }],
    });
    expect(qaRunCredentials(run.id, 'proj', id)).toBe(given);
  });

  it('goes by a corrected username once the agent types it, and not before', async () => {
    const env = createQaEnvironment('proj', {
      name: 'Finalize',
      purpose: 'finalize',
      accounts: [{ label: 'Admin', username: 'admin', password: 'pw' }],
    });
    const { id } = env.accounts[0]!;
    const { run, sessionId } = await launch();
    const type = async (text: string, hostExit = 0) => {
      vi.mocked(runPreviewReActStep).mockResolvedValueOnce({
        markdown: '',
        hostExit,
        hostDetail: 'type',
      });
      const guard = qaStepGuard({
        sessionMode: 'qa',
        projectId: 'proj',
        op: 'type',
        text,
        environmentRun: true,
      });
      if (!guard.ok) throw new Error(guard.error);
      await runEnvironmentPreviewStep(
        sessionId,
        { op: 'type', target: '#field', text: guard.text },
        environmentTargetOf(sessionId),
        { typedLogins: guard.typed },
      );
    };
    const password = qaPasswordPlaceholder(id);
    const report = () =>
      reportQaSignIn(getStmts().getQaRun.get(run.id)!, {
        accountId: id,
        result: 'refused',
        message: 'User not found',
      });
    const post = () =>
      recordQaResult(run.id, qaRunCaseIds(run)[0]!, {
        verdict: 'blocked',
        blockedReason: 'login_refused',
        accountId: id,
      });
    await type('admin');
    await type(password);
    updateQaEnvironment('proj', env.id, { accounts: [{ id, label: 'Admin', username: 'boss' }] });

    // The old username with the password of now is still the old login.
    await type(password);
    await report();
    expect(refusedQaLogins('proj')).toEqual([]);
    expect(post).toThrow(/qa\.sh env list/);
    // Neither a step that failed nor another field is the new username.
    await type('boss', 1);
    await type('Acme');
    await type(password);
    await report();
    expect(refusedQaLogins('proj')).toEqual([]);

    // What `qa.sh env list` says now.
    const { username } = listQaEnvironments('proj')[0]!.accounts[0]!;
    await type(username);
    await type(password);
    await report();
    expect(refusedQaLogins('proj')).toMatchObject([{ label: 'Admin' }]);
    expect(post()).toMatchObject({ verdict: 'blocked' });

    // Back to the old one: that is an old attempt again.
    await type('admin');
    await type(password);
    expect(qaRunCredentials(run.id, 'proj', id)).not.toBe(finalizeQaCredentials('proj').get(id));
    // Also when only the username is typed again and the password still stands.
    await type('boss');
    expect(qaRunCredentials(run.id, 'proj', id)).toBe(finalizeQaCredentials('proj').get(id));
  });

  it('lists the test accounts with password placeholders', async () => {
    const fin = createQaEnvironment('proj', {
      name: 'Finalize',
      purpose: 'finalize',
      accounts: [{ label: 'Admin', username: 'seed-admin', password: 'seed-pw' }],
    });
    const { seed } = await launch();
    expect(seed).toContain('seed-admin');
    expect(seed).toContain(`{{qa-password:${fin.accounts[0].id}}}`);
    expect(seed).not.toContain('seed-pw');
    expect(seed).not.toContain('No test accounts are defined');
  });

  it.each<[string, () => void, RegExp]>([
    [
      'of another project',
      () => getDb().exec("UPDATE finalize_qa_environments SET project_id = 'other'"),
      /no Finalize QA environment/,
    ],
    [
      'still starting',
      () => getDb().exec("UPDATE finalize_qa_environments SET status = 'starting'"),
      /not ready/,
    ],
    [
      'that died since it became ready',
      () => (runner = { state: 'lost', upstream: null, detail: 'Spot reclaim.' }),
      /lost\. Spot reclaim/,
    ],
    [
      'past its deadline',
      () => getDb().exec('UPDATE finalize_qa_environments SET deadline_at = 1'),
      /deadline/,
    ],
    [
      'that nobody named',
      () => getDb().exec('DELETE FROM finalize_qa_environments'),
      /no Finalize QA environment/,
    ],
  ])('refuses an environment %s, without a run', async (_name, arrange, error) => {
    if (_name === 'still starting') runner = { state: 'starting', upstream: null, detail: null };
    arrange();
    const p = plan();
    const res = await launchQaRun(deps, p.plan, {
      startedBy: null,
      ownerUserId: null,
      environmentId: ENV,
    });
    expect(res).toMatchObject({
      ok: false,
      code: 'environment_unavailable',
      error: expect.stringMatching(error),
    });
    expect(getStmts().listQaRunsByPlan.all(p.plan.id)).toHaveLength(0);
  });
});

describe('the preview tool in an environment run', () => {
  const step = async (sessionId: string, op: string) =>
    runEnvironmentPreviewStep(sessionId, { op }, environmentTargetOf(sessionId), {
      typedLogins: [],
    });

  it('refuses start, and reads state and logs from the environment', async () => {
    const { sessionId } = await launch();
    expect(await step(sessionId, 'start')).toMatchObject({ hostDetail: 'start_refused' });
    expect((await step(sessionId, 'state')).markdown).toContain('"status": "ready"');
    expect((await step(sessionId, 'logs')).markdown).toContain('web | listening');
  });

  it('lists the ports of a multi-port app in state, and only then', async () => {
    const { sessionId } = await launch();
    expect((await step(sessionId, 'state')).markdown).not.toContain('"ports"');
    const ports = [{ port: 8000, label: 'api', path: '/api/sessions/x/preview/proxy/p/8000/' }];
    getDb()
      .prepare('UPDATE finalize_qa_environments SET ports = ? WHERE id = ?')
      .run(JSON.stringify(ports), ENV);
    expect((await step(sessionId, 'state')).markdown).toContain(ports[0].path);
  });

  it('keeps the browser it opens off the Hub, except for the environment', async () => {
    const { sessionId } = await launch();
    vi.mocked(runPreviewReActStep).mockClear();
    await step(sessionId, 'state');
    const { launchOpts } = vi.mocked(runPreviewReActStep).mock.calls[0][2];
    expect(launchOpts?.hubGuard?.allowedOrigin()).toBe('http://10.0.0.4:32111');
    await service().stop(ENV);
    expect(launchOpts?.hubGuard?.allowedOrigin()).toBe('');
  });

  it('reports a stopped environment on every op, and keeps its log readable', async () => {
    const { sessionId } = await launch();
    await service().stop(ENV, 'cancelled');
    for (const op of ['state', 'start', 'screenshot', 'navigate']) {
      const r = await step(sessionId, op);
      expect(r).toMatchObject({ hostExit: 2, hostDetail: 'environment_gone' });
      expect(r.markdown).toContain('`blocked`');
      expect(r.markdown).not.toContain('"op":"start"');
    }
    const logs = await step(sessionId, 'logs');
    expect(logs.markdown).toContain('web | listening');
    expect(logs.markdown).toContain('was stopped');
    // Inspection reads have no origin to read either.
    const t = targetOf(sessionId);
    expect(resolvePreviewDriveOrigin(t.runtime, t.ownerSessionId).ok).toBe(false);
  });

  it('blames the environment, not the app, when it dies under an op', async () => {
    const { sessionId } = await launch();
    vi.mocked(runPreviewReActStep).mockImplementationOnce(async () => {
      runner = { state: 'lost', upstream: null, detail: 'Spot reclaim.' };
      return { markdown: 'net::ERR_CONNECTION_REFUSED', hostExit: 1, hostDetail: 'click_failed' };
    });
    const r = await step(sessionId, 'click');
    expect(r.hostDetail).toBe('environment_gone');
    expect(r.markdown).toContain('Spot reclaim.');
  });

  it('never falls back to a session preview when the environment record is missing', async () => {
    const { sessionId } = await launch();
    getDb().exec('DELETE FROM finalize_qa_environments');
    expect(targetOf(sessionId).kind).toBe('environment');
    expect(await step(sessionId, 'navigate')).toMatchObject({ hostDetail: 'environment_gone' });
  });

  it('answers approvals itself and refuses every other browser', () => {
    expect(qaEnvironmentRunAnswer('approval')).toMatchObject({ hostExit: 0 });
    for (const tool of ['browser', 'chrome', 'devtools']) {
      expect(qaEnvironmentRunAnswer(tool)).toMatchObject({ hostExit: 2 });
    }
    expect(qaEnvironmentRunAnswer('preview')).toBeNull();
    expect(qaEnvironmentRunAnswer('wiki')).toBeNull();
  });
});

describe('ending an unattended run', () => {
  it('blocks the untested cases with the reason once the agent goes quiet', async () => {
    vi.useFakeTimers();
    const { run, sessionId, caseIds } = await launch();
    recordQaResult(run.id, caseIds[0], { verdict: 'pass' });
    await service().stop(ENV, 'cancelled');
    onQaEnvironmentRunTurnEnd(deps, sessionId);
    vi.advanceTimersByTime(QA_ENVIRONMENT_RUN_IDLE_MS);
    const { run: ended, results } = await waitForQaRun(run.id);
    expect(ended.status).toBe('failed');
    expect(results.map((r) => [r.case_id, r.verdict])).toEqual(
      expect.arrayContaining([
        [caseIds[0], 'pass'],
        [caseIds[1], 'blocked'],
      ]),
    );
    expect(results.find((r) => r.case_id === caseIds[1])!.actual).toContain('was stopped');
  });

  const statusOf = (runId: string) => getStmts().getQaRun.get(runId)!.status;
  const addMessage = (sessionId: string) =>
    getDb()
      .prepare("INSERT INTO messages (id, session_id, role, content) VALUES (?, ?, 'system', 'x')")
      .run(`m-${Math.random()}`, sessionId);

  // Each starts one kind of work that saves no message, and returns what ends it.
  it.each<[string, (sessionId: string) => () => void]>([
    ['a turn or its tool actions run', (id) => agentActivity.begin(id)],
    [
      'a retry is scheduled',
      (id) => {
        let started = false;
        scheduleAgentTurn(agentActivity, id, 10 * 60_000, () => (started = true));
        return () => expect(started).toBe(true);
      },
    ],
    [
      'a CLI is registered',
      (id) => {
        activeProcesses.set(id, {});
        return () => activeProcesses.delete(id);
      },
    ],
    [
      'the turn tail runs',
      (id) => {
        beginTurnTail(id);
        return () => endTurnTail(id);
      },
    ],
    [
      'a message is queued',
      (id) => {
        getStmts().enqueueMessage.run(`q-${id}`, id, 'proj-qa', 'go on', null, 1, 0);
        return () => getDb().prepare('DELETE FROM message_queue WHERE session_id = ?').run(id);
      },
    ],
    [
      'a watched background shell will wake it',
      () => {
        shellArmed = true;
        return () => (shellArmed = false);
      },
    ],
    [
      'a poller will wake it',
      (id) => {
        setActivePollerLookup((s) => ({ hasActivePoller: s === id, nextRunAt: null }));
        return () => setActivePollerLookup(null);
      },
    ],
  ])('keeps the run open while %s, and ends it once that is over', async (_name, begin) => {
    vi.useFakeTimers();
    const { run, sessionId } = await launch();
    onQaEnvironmentRunTurnEnd(deps, sessionId);
    const end = begin(sessionId);
    vi.advanceTimersByTime(10 * 60_000);
    expect(statusOf(run.id)).toBe('running');
    end();
    // The whole quiet period counts from the end of the work.
    vi.advanceTimersByTime(QA_ENVIRONMENT_RUN_IDLE_MS - 10_000);
    expect(statusOf(run.id)).toBe('running');
    vi.advanceTimersByTime(30_000);
    expect(statusOf(run.id)).toBe('failed');
    expect(getStmts().listQaResultsByRun.all(run.id)).toMatchObject([
      { verdict: 'blocked', actual: 'The QA agent stopped before testing this case.' },
      { verdict: 'blocked' },
    ]);
  });

  it('waits again after a new message, but still ends a run nobody goes on with', async () => {
    vi.useFakeTimers();
    const { run, sessionId } = await launch();
    onQaEnvironmentRunTurnEnd(deps, sessionId);
    vi.advanceTimersByTime(QA_ENVIRONMENT_RUN_IDLE_MS - 10_000);
    addMessage(sessionId);
    vi.advanceTimersByTime(QA_ENVIRONMENT_RUN_IDLE_MS - 10_000);
    expect(statusOf(run.id)).toBe('running');
    vi.advanceTimersByTime(20_000);
    expect(statusOf(run.id)).toBe('failed');
  });

  it('does not let a stuck agent hold the run once its environment is gone', async () => {
    vi.useFakeTimers();
    const { run, sessionId } = await launch();
    onQaEnvironmentRunTurnEnd(deps, sessionId);
    const release = agentActivity.begin(sessionId);
    vi.advanceTimersByTime(10 * 60_000);
    expect(statusOf(run.id)).toBe('running');
    await service().stop(ENV, 'deadline');
    vi.advanceTimersByTime(QA_ENVIRONMENT_RUN_IDLE_MS + 5_000);
    expect(statusOf(run.id)).toBe('failed');
    expect(getStmts().listQaResultsByRun.all(run.id)[0]!.actual).toContain('was stopped');
    release();
  });

  it.each([30_000, 3_000])(
    'ends the run after its environment is gone despite messages and turn ends every %i ms',
    async (everyMs) => {
      vi.useFakeTimers();
      const { run, sessionId } = await launch();
      const retryFor = (ms: number) => {
        for (let t = 0; t < ms; t += everyMs) {
          agentActivity.begin(sessionId)();
          addMessage(sessionId);
          onQaEnvironmentRunTurnEnd(deps, sessionId);
          vi.advanceTimersByTime(everyMs);
        }
      };
      retryFor(5 * 60_000);
      expect(statusOf(run.id)).toBe('running');
      await service().stop(ENV, 'deadline');
      retryFor(QA_ENVIRONMENT_RUN_IDLE_MS - 30_000);
      expect(statusOf(run.id)).toBe('running');
      retryFor(60_000);
      expect(statusOf(run.id)).toBe('failed');
      expect(getStmts().listQaResultsByRun.all(run.id)[0]!.actual).toContain('was stopped');
    },
  );

  it('ends runs a restart orphaned, and leaves stored runs without an environment alone', async () => {
    const { run } = await launch();
    const other = startQaRun(plan().plan.id).run;
    // A new process has no binding for the run.
    unbindQaEnvironmentRun(run.id, run.session_id);
    createQaEnvironmentRunRecovery(deps, thisOrg)();
    expect(getStmts().getQaRun.get(run.id)!.status).toBe('failed');
    expect(getStmts().getQaRun.get(other.id)!.status).toBe('queued');
  });

  it('waitForQaRun stops waiting on abort without touching the run', async () => {
    const { run } = await launch();
    const ac = new AbortController();
    const waiting = waitForQaRun(run.id, { signal: ac.signal, pollMs: 5 });
    ac.abort(new Error('run cancelled'));
    await expect(waiting).rejects.toThrow('run cancelled');
    expect(getStmts().getQaRun.get(run.id)!.status).toBe('running');
  });
});

describe('when the engine of the agent fails', () => {
  const CHECK_MS = 5_000;
  const runOf = (id: string) => getStmts().getQaRun.get(id)!;
  const verdicts = (id: string) =>
    Object.fromEntries(
      getStmts()
        .listQaResultsByRun.all(id)
        .map((r) => [r.case_id, r.verdict]),
    );
  const reply = (sessionId: string, content: string) =>
    getDb()
      .prepare("INSERT INTO messages (id, session_id, role, content) VALUES (?, ?, 'assistant', ?)")
      .run(`m-${Math.random()}`, sessionId, content);
  /** The turn ends in `error`, and the next check sees it. */
  async function fail(runId: string, error: string | null) {
    const sessionId = runOf(runId).session_id!;
    if (error) getStmts().updateSessionLastTurnError.run(error, sessionId);
    onQaEnvironmentRunTurnEnd(deps, sessionId);
    await vi.advanceTimersByTimeAsync(CHECK_MS);
  }
  const seeds = () => handleChat.mock.calls.map(([, msg]) => msg.content as string);

  beforeEach(() => {
    availableEngines.clear();
    vi.useFakeTimers();
  });

  it('goes on in a fresh session with the cases that have no result, and can pass', async () => {
    const { run, sessionId, caseIds } = await launch();
    getDb()
      .prepare(
        `INSERT INTO artifacts (id, session_id, filename, content_type, size, storage_kind, storage_key)
         VALUES ('shot', ?, 'a.png', 'image/png', 1, 'local', 'k')`,
      )
      .run(sessionId);
    recordQaResult(run.id, caseIds[0]!, { verdict: 'pass', screenshotArtifactIds: ['shot'] });
    await fail(run.id, "The model's tool call could not be parsed (retry also failed).");

    const next = runOf(run.id).session_id!;
    expect(next).not.toBe(sessionId);
    expect(runOf(run.id)).toMatchObject({ status: 'running', finalize_environment_id: ENV });
    expect(getStmts().getSession.get(next)).toMatchObject({
      ...{ engine: 'claude-code', model: 'sonnet', session_mode: 'qa', hidden: 1 },
    });
    expect(getStmts().getSession.get(sessionId)).toMatchObject({ deleted_at: expect.any(String) });
    expect(seeds()).toHaveLength(2);
    expect(seeds()[1]).toContain(caseIds[1]);
    expect(seeds()[1]).not.toContain(caseIds[0]);
    // It drives the same environment, and the old result keeps its screenshot.
    expect(environmentTargetOf(next).ownerSessionId).toBe(ENV);
    expect(getStmts().getArtifact.get('shot')).toMatchObject({ session_id: next });
    expect(verdicts(run.id)).toEqual({ [caseIds[0]!]: 'pass' });

    recordQaResult(run.id, caseIds[1]!, { verdict: 'pass' });
    completeQaRunIfCovered(run.id);
    expect(runOf(run.id)).toMatchObject({ status: 'passed', agent_error: null });
  });

  it.each([
    '[claude-code:unrecognized_model] {"model":"claude-opus-5-6","query_source":"sdk"}',
    '(empty response)',
  ])('takes a turn whose only reply is %s for a failure', async (content) => {
    const { run, sessionId } = await launch();
    reply(sessionId, content);
    await fail(run.id, null);
    expect(runOf(run.id).session_id).not.toBe(sessionId);
  });

  it('waits while the agent still works, also after an error', async () => {
    const { run, sessionId } = await launch();
    const release = agentActivity.begin(sessionId);
    await fail(run.id, 'API Error: 529');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(runOf(run.id)).toMatchObject({ status: 'running', session_id: sessionId });
    release();
  });

  it('ends as a fault in QA once the retries are used up', async () => {
    const { run, caseIds } = await launch();
    recordQaResult(run.id, caseIds[0]!, { verdict: 'pass' });
    for (let i = 0; i < QA_ENGINE_RETRIES; i++) {
      await fail(run.id, `boom ${i}`);
      expect(runOf(run.id).status).toBe('running');
    }
    await fail(run.id, 'the last boom');
    expect(seeds()).toHaveLength(1 + QA_ENGINE_RETRIES);
    const reason = `The AI engine of the QA agent failed ${QA_ENGINE_RETRIES + 1} times in a row. The last error: the last boom`;
    expect(runOf(run.id)).toMatchObject({ status: 'failed', agent_error: reason });
    expect(verdicts(run.id)).toEqual({ [caseIds[0]!]: 'pass', [caseIds[1]!]: 'blocked' });
  });

  it('counts a fresh session that cannot be started as a failed try', async () => {
    const { run, sessionId } = await launch();
    handleChat.mockImplementation(async (_ws, msg) => msg._onUserMessagePersisted?.(false));
    try {
      await fail(run.id, 'boom');
      expect(runOf(run.id)).toMatchObject({ status: 'running', session_id: sessionId });
      await vi.advanceTimersByTimeAsync(QA_ENGINE_RETRIES * CHECK_MS);
    } finally {
      handleChat.mockImplementation(async (_ws, msg) => {
        msg._onUserMessagePersisted?.(msg._acceptTurn?.({ busy: false }) ?? true);
      });
    }
    expect(runOf(run.id)).toMatchObject({
      ...{ status: 'failed', session_id: sessionId },
      agent_error: expect.stringContaining('could not be started'),
    });
  });

  it('does not retry when the environment is gone by then', async () => {
    const { run } = await launch();
    // Only the runner knows.
    runner = { state: 'lost', upstream: null, detail: 'Spot reclaim.' };
    await fail(run.id, 'boom');
    expect(seeds()).toHaveLength(1);
    expect(runOf(run.id)).toMatchObject({ status: 'failed', agent_error: null });
    expect(getStmts().listQaResultsByRun.all(run.id)).toMatchObject([
      { verdict: 'blocked', actual: expect.stringContaining('Spot reclaim.') },
      { verdict: 'blocked' },
    ]);
  });

  it('uses the fallback engine on the last retry, or at once when this one cannot work', async () => {
    availableEngines.add('claude-code').add('codex-cli');
    const engineOf = (id: string) => {
      const { engine, model } = getStmts().getSession.get(runOf(id).session_id!) as {
        engine: string;
        model: string;
      };
      return [engine, model];
    };
    const { run } = await launch();
    await fail(run.id, 'boom');
    expect(engineOf(run.id)).toEqual(['claude-code', 'sonnet']);
    await fail(run.id, 'boom');
    expect(engineOf(run.id)).toEqual(['codex-cli', 'codex-cli-model']);

    const other = await launch();
    await fail(other.run.id, 'Claude AI usage limit reached');
    expect(engineOf(other.run.id)).toEqual(['codex-cli', 'codex-cli-model']);
  });
});

describe('when the active organization changes', () => {
  const inOtherOrg = async (fn: () => void | Promise<void>) => {
    const own = path.dirname(getDb().name);
    initDb(mkdtempSync(path.join(tmpdir(), 'ah-qa-other-org-')));
    const other = getDb();
    try {
      await fn();
      // The work restored the active org and wrote nothing into it.
      expect(getDb()).toBe(other);
      expect(other.prepare('SELECT COUNT(*) AS n FROM qa_runs').get()).toEqual({ n: 0 });
    } finally {
      initDb(own);
    }
  };

  it('still ends an idle run, for a switch during the turn or the quiet period', async () => {
    vi.useFakeTimers();
    const during = await launch();
    const after = await launch();
    onQaEnvironmentRunTurnEnd(deps, after.sessionId);
    await inOtherOrg(async () => {
      onQaEnvironmentRunTurnEnd(deps, during.sessionId);
      const waiting = Promise.all([waitForQaRun(during.run.id), waitForQaRun(after.run.id)]);
      expect(targetOf(during.sessionId).kind).toBe('environment');
      expect(await environmentTargetOf(during.sessionId).goneReason()).toBeNull();
      await vi.advanceTimersByTimeAsync(QA_ENVIRONMENT_RUN_IDLE_MS + 5_000);
      for (const { run, results } of await waiting) {
        expect(run.status).toBe('failed');
        expect(results.map((r) => r.verdict)).toEqual(['blocked', 'blocked']);
      }
    });
  });

  it('after a restart ends the runs of every org, whichever is active', async () => {
    const own = currentDbHandle();
    const { run } = await launch();
    unbindQaEnvironmentRun(run.id, run.session_id);
    const other = openDbHandle(mkdtempSync(path.join(tmpdir(), 'ah-qa-org-b-')));
    expect(getDb()).toBe(own.db);
    const orgs = (error: string | null) => [
      { orgId: 'b', handle: other, error: null },
      { orgId: 'broken', handle: null, error: 'disk I/O error' },
      { orgId: 'a', handle: error ? null : own, error },
    ];
    vi.clearAllMocks();
    let locked: string | null = 'locked';
    initDb(path.dirname(other.db.name));
    try {
      const recover = createQaEnvironmentRunRecovery(deps, () => orgs(locked));
      recover();
      expect(own.stmts.getQaRun.get(run.id)!.status).toBe('running');
      // Read again once the database can be opened.
      locked = null;
      recover();
      expect(own.stmts.getQaRun.get(run.id)!.status).toBe('failed');
      expect(own.stmts.listQaResultsByRun.all(run.id)).toMatchObject([
        { verdict: 'blocked', actual: 'Agent Hub restarted before this case was tested.' },
        { verdict: 'blocked' },
      ]);
      expect(getDb()).toBe(other.db);
      // The active org's clients hear nothing about another org's run.
      expect(deps.broadcast).not.toHaveBeenCalled();
    } finally {
      initDb(path.dirname(own.db.name));
    }
  });

  it('refuses the launch when it changed while the runner answered, writing nothing', async () => {
    const own = getDb();
    const ownDir = path.dirname(own.name);
    const p = plan();
    const otherDir = mkdtempSync(path.join(tmpdir(), 'ah-qa-other-org-'));
    const real = service().status;
    vi.spyOn(service(), 'status').mockImplementationOnce(async (id) => {
      const env = await real(id);
      initDb(otherDir);
      return env;
    });
    try {
      const res = await launchQaRun(deps, p.plan, {
        startedBy: null,
        ownerUserId: null,
        environmentId: ENV,
      });
      expect(res).toMatchObject({ ok: false, code: 'org_changed' });
      expect(getDb().prepare('SELECT COUNT(*) AS n FROM qa_runs').get()).toEqual({ n: 0 });
    } finally {
      initDb(ownDir);
    }
    expect(getStmts().listQaRunsByPlan.all(p.plan.id)).toHaveLength(0);
    expect(handleChat).not.toHaveBeenCalled();
  });
});

it('adds the new columns to a database from before them, keeping its rows', () => {
  const current = path.dirname(getDb().name);
  const oldDir = mkdtempSync(path.join(tmpdir(), 'ah-qa-old-'));
  const oldPath = path.join(oldDir, 'agent-hub.db');
  createQaEnvironment('proj', { name: 'Finalize' });
  startQaRun(plan().plan.id);
  getDb().exec(`VACUUM INTO '${oldPath}'`);
  const old = new Database(oldPath);
  old.exec(`
    DROP INDEX idx_qa_runs_finalize_environment;
    ALTER TABLE qa_runs DROP COLUMN finalize_environment_id;
    ALTER TABLE qa_runs DROP COLUMN head_sha;
    ALTER TABLE qa_runs DROP COLUMN agent_error;
    ALTER TABLE qa_sign_ins DROP COLUMN credentials;
    DROP TABLE qa_run_credentials;
    ALTER TABLE finalize_qa_environments DROP COLUMN ports;
    CREATE TABLE old_envs AS SELECT id, project_id, name, notes, accounts, position,
      created_at, updated_at FROM qa_environments;
    DROP TABLE qa_environments;
    ALTER TABLE old_envs RENAME TO qa_environments;
  `);
  old.close();
  try {
    initDb(oldDir);
    expect(
      getDb().prepare('SELECT finalize_environment_id, head_sha, agent_error FROM qa_runs').all(),
    ).toEqual([{ finalize_environment_id: null, head_sha: null, agent_error: null }]);
    expect(getDb().prepare('SELECT credentials FROM qa_sign_ins').all()).toEqual([]);
    expect(getDb().prepare('SELECT credentials FROM qa_run_credentials').all()).toEqual([]);
    expect(createQaEnvironmentStore(getDb()).get(ENV)?.ports).toEqual([]);
    // An entry from before purposes describes a deployed server.
    expect(listQaEnvironments('proj')).toEqual([]);
    expect(getDb().prepare('SELECT name, purpose FROM qa_environments').all()).toEqual([
      { name: 'Finalize', purpose: 'deployed' },
    ]);
  } finally {
    initDb(current);
  }
});
