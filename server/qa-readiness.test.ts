/**
 * The readiness check end to end: the real check, environment service, QA run
 * launch and results route on a real database and git repo. Only the machine
 * the environment boots on, the agent's chat turn and its browser are fakes.
 */
import './test/setup.js';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NetworkRecord } from '../shared/utils/devtoolsCapture.js';
import type {
  QaReadinessCheck,
  QaReadinessCheckId,
  QaReadinessState,
} from '../shared/utils/qaReadiness.js';
import { currentDbHandle, getDb, getStmts, initDb, openDbHandle, type DbHandle } from './db.js';
import { createQaEnvironmentSlots } from './finalize/qa-environment-slots.js';
import { createQaEnvironmentStore } from './finalize/qa-environment-store.js';
import {
  QaEnvironmentConfigError,
  createQaEnvironmentService,
  type QaEnvironmentService,
} from './finalize/qa-environment.js';
import { findEnvironmentOwner } from './preview/environment-owner.js';
import type {
  EnvironmentRunnerStatus,
  ManagedEnvironmentRunner,
} from './preview/pr-environment-runner.js';
import { replacePreviewSecrets } from './preview/preview-secrets-store.js';
import {
  createQaEnvironment,
  finalizeQaCredentials,
  listQaEnvironments,
  updateQaEnvironment,
} from './qa-environments.js';
import { waitForQaRun } from './qa-environment-runs.js';
import {
  cancelQaReadinessCheck,
  endInterruptedQaReadinessChecks,
  loadQaReadiness,
  startQaReadinessCheck,
  waitForQaReadinessCheck,
  type QaReadinessDeps,
  type QaReadinessSeams,
} from './qa-readiness.js';
import { noteAccountLogin, refusedQaLogins } from './qa-logins.js';
import { cancelQaRun } from './qa-status.js';
import createQaRoutes from './routes/qa.js';
import createQaReadinessRoutes from './routes/qa-readiness.js';
import { MASK, __setSecretCryptoKeyFilePathForTests } from './secret-crypto.js';
import type { Agent, ChatMessage, Project, QaRunRow, RouteDeps, SessionRow } from './types.js';

const holder = vi.hoisted(() => ({
  service: null as unknown,
  requests: [] as unknown[],
  bodies: {} as Record<number, string>,
}));
vi.mock('./finalize/qa-environment-setup.js', () => ({
  finalizeQaEnvironments: () => holder.service,
}));
vi.mock('./effective-model.js', () => ({
  resolveAgentSpawnEngineAndModel: () => ({ engine: 'claude-code', model: 'sonnet' }),
}));
vi.mock('./browser-devtools.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./browser-devtools.js')>()),
  recordedPreviewProblems: () => null,
  recordedPreviewTraffic: () => ({
    requests: holder.requests,
    consoleErrors: [],
    readBody: async (id: number) => holder.bodies[id] ?? null,
  }),
}));

const ORIGIN = 'http://10.0.0.4:32111';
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

let app: express.Express;
let project: Project;
let boots: EnvironmentRunnerStatus[];
let bootLog: string[];
let events: string[];
let configError: string | null;
let live: Array<{ orgId: string; projectId: string }>;
let service: QaEnvironmentService;
/** What the QA agent does once it gets the cases. */
let qaAgent: (run: QaRunRow) => unknown;
let answers: { signIn: object; screens: object };
const broadcast = vi.fn();
const closeBrowser = vi.fn(async () => true);
const handleCancel = vi.fn();
let seed: string;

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
    resolvers: {
      preview: async () => ({ spec: { steps: [] } as never, env: {} }),
      dev_server: async () => {
        if (configError) throw new QaEnvironmentConfigError(configError);
        return { spec: { steps: [] } as never, env: {} };
      },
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

const handleChat = vi.fn(async (_ws: unknown, msg: ChatMessage) => {
  const accepted = msg._acceptTurn?.({ busy: false }) ?? true;
  msg._onUserMessagePersisted?.(accepted);
  seed = msg.content ?? '';
  const run = accepted && getStmts().getQaRunBySession.get(msg.sessionId!);
  if (run) setTimeout(() => void qaAgent(run), 0);
});
const deps = {
  findProject: (id: string) => (id === project.id ? project : null),
  broadcast,
  handleChat,
  handleCancel,
  getDevServerRuntime: () => null,
  config: {},
} as unknown as RouteDeps & QaReadinessDeps;
const seams: Partial<QaReadinessSeams> = {
  waitForRun: (id, opts) => waitForQaRun(id, { ...opts, pollMs: 1 }),
  closeBrowser,
  progressIntervalMs: 1,
};

function shot(run: QaRunRow): string {
  const id = randomUUID();
  getStmts().insertArtifact.run(
    ...[id, run.session_id!, 'shot.png', 'image/png', 1, 'local', id, null, null, null],
  );
  return id;
}

/** Post a result the way `qa.sh` does. */
function post(run: QaRunRow, covers: string, notes: object | string, over: object = {}) {
  const qaCase = getStmts()
    .listQaCasesByPlan.all(run.plan_id)
    .find((c) => c.covers === covers)!;
  return request(app)
    .post(`/api/projects/proj/qa/plans/${run.plan_id}/runs/${run.id}/results`)
    .send({
      caseId: qaCase.id,
      verdict: 'pass',
      notes: typeof notes === 'string' ? notes : JSON.stringify(notes),
      ...over,
    });
}

async function answerBoth(run: QaRunRow): Promise<void> {
  await post(run, 'sign_in', answers.signIn).expect(200);
  const screens = (answers.screens as { screens: Array<{ loaded: boolean }> }).screens.map((s) =>
    s.loaded ? { ...s, screenshot: shot(run) } : s,
  );
  const ids = screens.flatMap((s) => ('screenshot' in s ? [s.screenshot as string] : []));
  await post(
    run,
    'main_screens',
    { screens },
    { screenshotArtifactIds: ids, verdict: screens.length ? 'pass' : 'blocked' },
  ).expect(200);
}

const screen = (over: object = {}) => ({
  name: 'Orders',
  route: '/orders',
  loaded: true,
  hasData: true,
  ...over,
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

function commit(cwd: string, files: Record<string, string>): string {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    writeFileSync(path.join(cwd, name), content);
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'c');
  return git(cwd, 'rev-parse', 'HEAD');
}

const featureMap = (...routes: string[]) =>
  JSON.stringify({
    version: 1,
    features: routes.map((route, i) => ({
      id: `f${i}`,
      name: `F${i}`,
      route,
      steps: ['Open it'],
      proof: ['It shows'],
    })),
  });

const record = (over: Partial<NetworkRecord>) => ({
  id: 1,
  kind: 'network',
  method: 'POST',
  url: `${ORIGIN}/login`,
  status: 200,
  requestHeaders: {},
  responseHeaders: {},
  redirects: [],
  failure: null,
  ...over,
});

const URL = '/api/projects/proj/qa/readiness';
const start = async (sessionId?: string): Promise<{ check: QaReadinessCheck; joined: boolean }> => {
  const res = await request(app)
    .post(URL)
    .send(sessionId ? { sessionId } : {});
  expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  return res.body;
};
const state = async (sessionId?: string): Promise<QaReadinessState> =>
  (
    await request(app)
      .get(URL + (sessionId ? `?sessionId=${sessionId}` : ''))
      .expect(200)
  ).body;
/** Start a check, wait for it, and return the state after it. */
async function check(sessionId?: string): Promise<QaReadinessState> {
  const { check: started } = await start(sessionId);
  await waitForQaReadinessCheck(started.id);
  await expectNothingLeft();
  return state(sessionId);
}
const checkOf = (s: QaReadinessState, id: QaReadinessCheckId) =>
  s.result!.checks.find((c) => c.id === id)!;

const environments = () =>
  (getDb().prepare('SELECT id FROM finalize_qa_environments').all() as Array<{ id: string }>).map(
    ({ id }) => createQaEnvironmentStore(getDb()).get(id)!,
  );

/** Nothing a check started is still going. */
async function expectNothingLeft(): Promise<void> {
  for (const env of environments()) expect(env.cleanup).not.toBe('none');
  await vi.waitFor(() => expect(environments().every((e) => e.cleanup === 'done')).toBe(true));
  const runs = getDb().prepare('SELECT * FROM qa_runs').all() as QaRunRow[];
  expect(runs.filter((r) => r.status === 'queued' || r.status === 'running')).toEqual([]);
  const sessions = getDb()
    .prepare(`SELECT * FROM sessions WHERE agent_id = 'proj-qa'`)
    .all() as SessionRow[];
  for (const s of sessions) expect(s.deleted_at).not.toBeNull();
  for (const r of runs) {
    if (r.session_id) expect(closeBrowser).toHaveBeenCalledWith(`preview:${r.session_id}`);
  }
}

/** A session of the dev agent on its own branch, with one more commit. */
function setupSession(files: Record<string, string> = { 'seed.sql': '1' }) {
  const id = `s-${randomUUID()}`;
  const tree = path.join(mkdtempSync(path.join(tmpdir(), 'ah-ready-wt-')), 'tree');
  git(project.cwd!, 'worktree', 'add', '-q', '-b', id, tree);
  const sha = commit(tree, files);
  getStmts().createSession.run(id, 'proj-dev', 'Set up QA', 'claude-code', 'sonnet', 1, 0, 1);
  getDb()
    .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
    .run(tree, id, id);
  return { id, tree, sha };
}

function mergedPr(branch: string, mergedAt: number) {
  getDb()
    .prepare(
      `INSERT INTO pull_requests (id, project_id, number, title, head_branch, base_branch, head_sha,
         status, author, created_at, updated_at, merged_at)
       VALUES (?, 'proj', ?, 'T', ?, 'main', 'x', 'merged', 'a', 1, 1, ?)`,
    )
    .run(randomUUID(), Math.floor(Math.random() * 1e9), branch, mergedAt);
}

let dataDir: string;
beforeAll(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'ah-ready-'));
  __setSecretCryptoKeyFilePathForTests(path.join(dataDir, 'key'));
});

beforeEach(() => {
  vi.clearAllMocks();
  initDb(dataDir);
  getDb().exec(
    `DELETE FROM qa_readiness_checks; DELETE FROM qa_plans; DELETE FROM finalize_qa_environments;
     DELETE FROM qa_environments; DELETE FROM worktree_preview_secrets; DELETE FROM pull_requests; DELETE FROM artifacts;
     DELETE FROM sessions`,
  );
  const cwd = mkdtempSync(path.join(tmpdir(), 'ah-ready-repo-'));
  git(cwd, 'init', '-q', '-b', 'main');
  commit(cwd, { 'README.md': 'x' });
  project = {
    id: 'proj',
    name: 'Proj',
    cwd,
    browserToolsDefaultEnabled: true,
    prEnv: { devServer: { startCommand: 'npm run dev', seedCommand: 'npm run seed' } },
    agents: [
      { id: 'proj-dev', name: 'Dev', role: 'dev' } as Agent,
      { id: 'proj-qa', name: 'QA', role: 'qa' } as Agent,
    ],
  } as Project;
  boots = [READY];
  bootLog = [];
  events = [];
  live = [];
  configError = null;
  holder.requests = [];
  holder.bodies = {};
  service = environmentService();
  holder.service = service;
  answers = {
    signIn: { login: 'signed_in', account: 'Admin' },
    screens: { screens: [screen()] },
  };
  qaAgent = answerBoth;
  app = express();
  app.use(express.json());
  app.use(createQaRoutes(deps));
  app.use(createQaReadinessRoutes(deps, seams));
});

afterEach(async () => {
  await cancelQaReadinessCheck(currentDbHandle(), 'proj');
  vi.restoreAllMocks();
});

describe('levels', () => {
  it('is testable when everything works, and keeps the plan out of sight', async () => {
    const s = await check();
    expect(s).toMatchObject({
      level: 'testable',
      outOfDate: false,
      canTurnOn: true,
      gap: null,
      running: null,
    });
    expect(s.result).toMatchObject({
      status: 'finished',
      sessionId: null,
      branch: 'main',
      headSha: git(project.cwd!, 'rev-parse', 'HEAD'),
    });
    expect(s.result!.finishedAt).toBeGreaterThan(0);
    expect(s.result!.checks.map((c) => [c.id, c.status])).toEqual([
      ['boot', 'passed'],
      ['seed', 'passed'],
      ['sign_in', 'passed'],
      ['other_accounts', 'skipped'],
      ['screens', 'passed'],
      ['data', 'passed'],
    ]);
    expect(s.result!.screens).toMatchObject([
      { name: 'Orders', hasData: true, screenshotArtifactId: expect.any(String) },
    ]);
    const plans = await request(app).get('/api/projects/proj/qa/plans').expect(200);
    expect(plans.body.plans).toEqual([]);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM kanban_cards').get()).toEqual({ n: 0 });
    expect(events).toEqual(['boot', 'teardown']);
  });

  it('is production-like only when the project says so', async () => {
    project.finalizeQa = { productionLikeData: true };
    expect((await check()).level).toBe('production_like');
  });

  it('does not need a seed command or a login', async () => {
    project.prEnv = { devServer: { startCommand: 'npm run dev' } } as Project['prEnv'];
    answers.signIn = { login: 'not_needed' };
    const s = await check();
    expect(s.level).toBe('testable');
    expect(checkOf(s, 'seed').status).toBe('skipped');
    expect(checkOf(s, 'sign_in').status).toBe('skipped');
  });

  it('is none when the app does not start, with the step that failed', async () => {
    boots = [down('failed', 'exit code 1')];
    bootLog = ['==> build command', 'ok', '==> start command', 'Error: DATABASE_URL is not set'];
    const s = await check();
    expect(s).toMatchObject({ level: 'none', canTurnOn: false, gap: { check: 'boot' } });
    expect(checkOf(s, 'boot').detail).toContain('DATABASE_URL is not set');
    expect(checkOf(s, 'boot').nextStep).toContain('"start command"');
    expect(checkOf(s, 'sign_in').status).toBe('not_checked');
    expect(handleChat).not.toHaveBeenCalled();
  });

  it('names the seed when that is what kept the app from starting', async () => {
    boots = [down('failed', 'exit code 1')];
    bootLog = ['==> seed command', 'relation "users" does not exist'];
    const s = await check();
    expect(s.level).toBe('none');
    expect(checkOf(s, 'seed')).toMatchObject({ status: 'failed' });
    expect(checkOf(s, 'seed').detail).toContain('relation "users" does not exist');
    expect(checkOf(s, 'boot').nextStep).toBe('Fix the seed first. The app starts after it.');
  });

  it('is none for a config that cannot boot', async () => {
    configError = 'startCommand is empty';
    const s = await check();
    expect(s.level).toBe('none');
    expect(checkOf(s, 'boot').detail).toContain('startCommand is empty');
    expect(events).toEqual([]);
  });

  it('is none without anything to boot, and boots nothing', async () => {
    delete project.prEnv;
    const s = await check();
    expect(s.level).toBe('none');
    expect(checkOf(s, 'boot').nextStep).toContain('Set up a dev server in Previews');
    expect(environments()).toEqual([]);
  });

  it('is none with an invalid deploy.yaml', async () => {
    commit(project.cwd!, { '.agent-hub/deploy.yaml': 'version: 1\npreview:\n  compose: [' });
    const s = await check();
    expect(s.level).toBe('none');
    expect(checkOf(s, 'boot').nextStep).toContain('deploy.yaml');
  });
});

describe('next steps', () => {
  it('says which records the seed lacks', async () => {
    answers.screens = {
      screens: [
        screen({ hasData: false, missing: 'orders' }),
        screen({ name: 'Customers', route: '/customers' }),
      ],
    };
    const s = await check();
    expect(s).toMatchObject({ level: 'app_runs', canTurnOn: false, gap: { check: 'data' } });
    expect(checkOf(s, 'data').nextStep).toBe('Orders is empty: add orders to the seed.');
    expect(checkOf(s, 'screens').status).toBe('passed');

    project.prEnv = { devServer: { startCommand: 'npm run dev' } } as Project['prEnv'];
    expect(checkOf(await check(), 'data').nextStep).toContain('no seed command yet: set one');
  });

  it('accepts a screen that is empty on purpose, but not only such ones', async () => {
    const trash = screen({ name: 'Trash', route: '/trash', hasData: false, emptyByDesign: true });
    answers.screens = { screens: [screen(), trash] };
    expect((await check()).level).toBe('testable');
    answers.screens = { screens: [trash] };
    const s = await check();
    expect(s.level).toBe('app_runs');
    expect(checkOf(s, 'data').status).toBe('failed');
  });

  it('names a screen that does not load, and still judges the data of the others', async () => {
    answers.screens = {
      screens: [
        screen(),
        screen({ name: 'Reports', route: '/reports', loaded: false, missing: 'a 500 page' }),
      ],
    };
    const s = await check();
    expect(s.level).toBe('app_runs');
    expect(checkOf(s, 'screens').detail).toContain('Reports (/reports) showed: a 500 page');
    expect(checkOf(s, 'data').status).toBe('passed');
  });

  it('asks for a test account when there is none', async () => {
    answers = { signIn: { login: 'no_account' }, screens: { screens: [] } };
    const s = await check();
    expect(s.level).toBe('app_runs');
    expect(checkOf(s, 'sign_in')).toMatchObject({ status: 'failed', blocker: 'no_account' });
    expect(checkOf(s, 'sign_in').nextStep).toContain('Add a test account');
    expect(checkOf(s, 'data').status).toBe('not_checked');
  });

  const failedSignIn = (message: string) => {
    answers = { signIn: { login: 'failed', message }, screens: { screens: [] } };
  };

  it('names the Secure cookie the browser dropped', async () => {
    failedSignIn('The login page again');
    holder.requests = [
      record({ responseHeaders: { 'set-cookie': 'connect.sid=[masked]; Path=/; Secure' } }),
      record({ id: 2, method: 'GET', url: `${ORIGIN}/` }),
    ];
    const s = await check();
    expect(checkOf(s, 'sign_in')).toMatchObject({ blocker: 'secure_cookie' });
    expect(checkOf(s, 'sign_in').nextStep).toContain('`cookie.secure: false` (express-session)');
  });

  it('names a fixed host list, also for an app without a login', async () => {
    failedSignIn('An error page');
    holder.requests = [record({ status: 403 })];
    holder.bodies = { 1: 'Origin checking failed - does not match any trusted origins.' };
    expect(checkOf(await check(), 'sign_in')).toMatchObject({ blocker: 'allow_list' });

    holder.requests = [];
    answers = {
      signIn: { login: 'not_needed' },
      screens: { screens: [screen({ loaded: false, missing: 'Invalid Host header' })] },
    };
    expect(checkOf(await check(), 'screens')).toMatchObject({ blocker: 'allow_list' });
  });

  it('never repeats a test password', async () => {
    const env = createQaEnvironment('proj', {
      name: 'Finalize',
      purpose: 'finalize',
      accounts: [{ label: 'Admin', username: 'a', password: 'hunter2' }],
    });
    failedSignIn('Wrong password hunter2');
    Object.assign(answers.signIn, { account: env.accounts[0]!.id });
    const s = await check();
    expect(checkOf(s, 'sign_in').blocker).toBe('wrong_password');
    expect(JSON.stringify(s)).not.toContain('hunter2');
  });
});

describe('test accounts', () => {
  const ROLES = [
    'Drafter Tech 1',
    'Administrator (super user)',
    'Drafter Tech 2',
    'Drafter Tech 3',
    'Accounting',
    'Field Crew',
    'Client',
  ];
  const save = (labels: string[] = ROLES) => {
    const { accounts } = createQaEnvironment('proj', {
      name: 'Finalize',
      purpose: 'finalize',
      accounts: labels.map((label) => ({ label, username: `u-${label}`, password: 'hunter2' })),
    });
    return new Map(accounts.map((a) => [a.label, a.id]));
  };
  const caseOf = (run: QaRunRow, covers: string) =>
    getStmts()
      .listQaCasesByPlan.all(run.plan_id)
      .find((c) => c.covers === covers);
  /** Accounts the last check was asked to try beside the main one, by label. */
  let asked: string[];
  /** An agent for which `refused` accounts get "user not found". */
  const agent = (ids: Map<string, string>, main: string, refused: string[]) => {
    qaAgent = async (run) => {
      const no = refused.includes(main);
      answers.signIn = {
        login: no ? 'failed' : 'signed_in',
        account: ids.get(main),
        message: no ? 'User not found' : '',
      };
      answers.screens = { screens: no ? [] : [screen()] };
      asked = [];
      const others = caseOf(run, 'other_accounts');
      if (!others) return answerBoth(run);
      asked = [...ids].filter(([, id]) => others.steps.includes(id)).map(([label]) => label);
      const accounts = asked.map((label) => ({
        id: ids.get(label),
        ...(refused.includes(label)
          ? { result: 'refused', message: 'User not found' }
          : { result: 'signed_in' }),
      }));
      await answerBoth(run);
      await post(run, 'other_accounts', { accounts }).expect(200);
    };
  };

  it('tries the administrator, and at most four others with different roles', async () => {
    agent(save(), 'Administrator (super user)', []);
    const s = await check();
    expect(s.level).toBe('testable');
    expect(checkOf(s, 'sign_in').detail).toBe('Signed in as "Administrator (super user)".');
    expect(asked).toEqual(['Drafter Tech 1', 'Accounting', 'Field Crew', 'Client']);
    expect(checkOf(s, 'other_accounts')).toMatchObject({ status: 'passed' });
  });

  it('tries the account a person marked instead', async () => {
    const ids = save(['Admin', 'Clerk']);
    const [env] = listQaEnvironments('proj', 'finalize');
    updateQaEnvironment('proj', env!.id, {
      accounts: env!.accounts.map((a) => ({ ...a, main: a.label === 'Clerk' })),
    });
    agent(ids, 'Clerk', []);
    expect(checkOf(await check(), 'sign_in').detail).toBe('Signed in as "Clerk".');
    expect(asked).toEqual(['Admin']);
  });

  it('is not testable when the main account is refused, and says which one', async () => {
    agent(save(['Admin', 'Clerk']), 'Admin', ['Admin']);
    const s = await check();
    expect(s).toMatchObject({ level: 'app_runs', canTurnOn: false, gap: { check: 'sign_in' } });
    expect(checkOf(s, 'sign_in')).toMatchObject({ status: 'failed', blocker: 'wrong_password' });
    expect(checkOf(s, 'sign_in').detail).toContain('The main account "Admin" cannot sign in');
    expect(checkOf(s, 'sign_in').detail).toContain('User not found');
    expect(checkOf(s, 'sign_in').nextStep).toContain('mark one of them as the main account');
    expect(checkOf(s, 'other_accounts').status).toBe('passed');
  });

  it('stays testable with one broken account among several, and names it until it is repaired', async () => {
    const ids = save();
    agent(ids, 'Administrator (super user)', ['Client']);
    const s = await check();
    expect(s).toMatchObject({ level: 'testable', canTurnOn: true, outOfDate: false });
    expect(checkOf(s, 'other_accounts')).toMatchObject({ status: 'warning' });
    expect(checkOf(s, 'other_accounts').detail).toContain('1 of 4 tried cannot sign in. "Client"');
    expect(checkOf(s, 'other_accounts').nextStep).toContain('"Client"');
    expect(refusedQaLogins('proj').map((l) => l.label)).toEqual(['Client']);

    // It comes first the next time, so that its repair is noticed.
    agent(ids, 'Administrator (super user)', []);
    await check();
    expect(asked).toContain('Client');
    expect(refusedQaLogins('proj')).toEqual([]);
  });

  it('is out of date once a later run finds a login refused, until it works or is changed', async () => {
    const ids = save(['Admin']);
    agent(ids, 'Admin', []);
    expect((await check()).outOfDate).toBe(false);
    const accountId = ids.get('Admin')!;
    const at = { runId: null, at: Date.now() + 1000 };
    const credentials = finalizeQaCredentials('proj').get(accountId)!;
    noteAccountLogin('proj', { accountId, credentials, refused: 'It said no.' }, at);
    expect(await state()).toMatchObject({
      outOfDate: true,
      level: 'testable',
      brokenLogins: [{ label: 'Admin', detail: 'It said no.' }],
    });
    noteAccountLogin('proj', { accountId, credentials, refused: null }, at);
    expect(await state()).toMatchObject({ outOfDate: false, brokenLogins: [] });
  });

  it('does not blame the main account for a server error of the login', async () => {
    agent(save(['Admin']), 'Admin', ['Admin']);
    holder.requests = [record({ status: 503 })];
    const s = await check();
    expect(checkOf(s, 'sign_in')).toMatchObject({ status: 'failed' });
    expect(checkOf(s, 'sign_in').blocker).toBeUndefined();
    expect(checkOf(s, 'sign_in').detail).toContain('POST /login answered 503');
    expect(refusedQaLogins('proj')).toEqual([]);
  });

  it.each([
    ['were refused', ['Admin', 'Clerk'], []],
    ['signed in', [], ['Admin', 'Clerk']],
  ] as const)(
    'says nothing about accounts that were edited after they %s, while the check went on',
    async (_was, refused, expected) => {
      const ids = save(['Admin', 'Clerk']);
      agent(ids, 'Admin', [...refused]);
      // After the last answer, before the check stores what it found.
      closeBrowser.mockImplementationOnce(async () => {
        const [env] = listQaEnvironments('proj', 'finalize');
        updateQaEnvironment('proj', env!.id, {
          accounts: env!.accounts.map((a) => ({ ...a, password: 'repaired' })),
        });
        const now = finalizeQaCredentials('proj');
        for (const label of expected) {
          const accountId = ids.get(label)!;
          noteAccountLogin(
            'proj',
            { accountId, credentials: now.get(accountId)!, refused: 'It said no.' },
            { runId: null, at: Date.now() },
          );
        }
        return true;
      });
      const s = await check();
      expect(closeBrowser).toHaveBeenCalled();
      expect(refusedQaLogins('proj').map((l) => l.label)).toEqual(expected);
      // The check itself still says what it saw, and is out of date.
      expect(checkOf(s, 'sign_in').status).toBe(refused.length ? 'failed' : 'passed');
      expect(s.outOfDate).toBe(true);
    },
  );

  it('sends an answer about the wrong accounts back', async () => {
    const ids = save(['Admin', 'Clerk']);
    const problems: string[] = [];
    agent(ids, 'Admin', []);
    const answer = qaAgent;
    qaAgent = async (run) => {
      for (const [covers, notes] of [
        ['sign_in', { login: 'signed_in', account: ids.get('Clerk') }],
        ['other_accounts', { accounts: [] }],
        ['other_accounts', { accounts: [{ id: ids.get('Clerk'), result: 'refused' }] }],
      ] as const) {
        problems.push((await post(run, covers, notes).expect(400)).body.error);
      }
      await answer(run);
    };
    expect((await check()).level).toBe('testable');
    expect(problems[0]).toContain('("Admin") only');
    expect(problems[1]).toContain('list each of these once');
    expect(problems[2]).toContain('word for word');
  });
});

describe('main screens', () => {
  it('come from the feature map, all of them when there are at most six', async () => {
    commit(project.cwd!, { '.agent-hub/features.yaml': featureMap('/a', '/b', '/a', '/x/:id') });
    const problems: string[] = [];
    qaAgent = async (run) => {
      await post(run, 'sign_in', answers.signIn).expect(200);
      const id = shot(run);
      const one = (route: string) => screen({ route, screenshot: id });
      for (const screens of [[one('/a')], [one('/a'), one('/settings')]]) {
        const res = await post(run, 'main_screens', { screens }, { screenshotArtifactIds: [id] });
        expect(res.status).toBe(400);
        problems.push(res.body.error);
      }
      await post(
        run,
        'main_screens',
        { screens: [one('/a'), one('/b')] },
        { screenshotArtifactIds: [id] },
      ).expect(200);
    };
    const s = await check();
    expect(problems).toEqual([
      '--notes screens: also report /b',
      '--notes screens: /settings is not one of the listed routes',
    ]);
    expect(s.result!.screens.map((x) => x.route)).toEqual(['/a', '/b']);
    expect(seed).toContain('Check every one of these screens');
    expect(seed).not.toContain('/x/:id');
  });

  it('lets the agent choose six from a longer map', async () => {
    const routes = Array.from({ length: 8 }, (_, i) => `/r${i}`);
    commit(project.cwd!, { '.agent-hub/features.yaml': featureMap(...routes) });
    const problems: string[] = [];
    qaAgent = async (run) => {
      await post(run, 'sign_in', answers.signIn).expect(200);
      const id = shot(run);
      const report = (picked: string[]) =>
        post(
          run,
          'main_screens',
          { screens: picked.map((route) => screen({ route, name: route, screenshot: id })) },
          { screenshotArtifactIds: [id] },
        );
      const [first] = routes;
      for (const picked of [[first!], routes.slice(0, 5), Array(6).fill(first)]) {
        const res = await report(picked);
        expect(res.status).toBe(400);
        problems.push(res.body.error);
      }
      await report(routes.slice(2)).expect(200);
    };
    expect((await check()).result!.screens).toHaveLength(6);
    expect(problems).toEqual([
      '--notes screens: report 6 of the listed routes, not 1',
      '--notes screens: report 6 of the listed routes, not 5',
      '--notes screens: list each route once',
    ]);
    expect(seed).toContain('Pick 6 of these screens');
  });

  it('come from the navigation without a map, and an unusable answer goes back', async () => {
    const problems: string[] = [];
    const refused = async (run: QaRunRow, covers: string, notes: object | string, over = {}) => {
      const res = await post(run, covers, notes, over);
      expect(res.status).toBe(400);
      problems.push(res.body.error);
    };
    qaAgent = async (run) => {
      await refused(run, 'sign_in', 'looks fine');
      await refused(run, 'sign_in', { login: 'failed' });
      await refused(run, 'main_screens', { screens: [] });
      await refused(run, 'main_screens', { screens: [screen()] });
      await refused(run, 'main_screens', { screens: [screen({ hasData: false })] });
      await refused(run, 'main_screens', {
        screens: Array.from({ length: 7 }, () => screen({ loaded: false, missing: 'x' })),
      });
      await answerBoth(run);
    };
    expect((await check()).level).toBe('testable');
    expect(seed).toContain("Find the app's main screens in its own navigation");
    expect(problems).toHaveLength(6);
    expect(problems[3]).toContain('must be the id of an artifact');
    expect(problems[4]).toContain('say in "missing"');
  });
});

describe('trouble that says nothing about the project', () => {
  const lastError = (s: QaReadinessState) => {
    expect(s.lastAttempt).toMatchObject({ status: 'could_not_check', level: null });
    return s.lastAttempt!.error!;
  };

  it('replaces a lost machine once, then gives up and keeps the last result', async () => {
    await check();
    boots = [down('lost', 'spot'), READY];
    holder.service = environmentService();
    expect((await check()).lastAttempt!.status).toBe('finished');

    boots = [down('lost', 'spot')];
    holder.service = environmentService();
    const s = await check();
    expect(lastError(s).code).toBe('environment_lost');
    expect(s).toMatchObject({ level: 'testable', canTurnOn: true });
  });

  it('does not blame the app for a machine that died during the visit', async () => {
    answers.screens = { screens: [screen({ loaded: false, missing: 'nothing' })] };
    qaAgent = async (run) => {
      boots = [down('lost', 'spot')];
      await answerBoth(run);
    };
    const s = await check();
    expect(s.result).toBeNull();
    expect(lastError(s).code).toBe('environment_lost');
  });

  it('reports a cancelled QA run, an agent that says nothing, and one that takes too long', async () => {
    qaAgent = (run) => cancelQaRun(run.id);
    expect(lastError(await check()).code).toBe('run_cancelled');

    qaAgent = () => {};
    const { check: slow } = startQaReadinessCheck(
      deps,
      {
        org: currentDbHandle(),
        project,
        commit: {
          repoPath: project.cwd!,
          branch: 'main',
          headSha: git(project.cwd!, 'rev-parse', 'HEAD'),
        },
        sessionId: null,
        ownerUserId: null,
      },
      { ...seams, timeoutMs: 20 },
    );
    await waitForQaReadinessCheck(slow.id);
    expect(lastError(await state()).code).toBe('timeout');
    await expectNothingLeft();
  });

  it('reports a chat turn that cannot start', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    handleChat.mockRejectedValueOnce(new Error('no CLI'));
    expect(lastError(await check()).code).toBe('spawn_failed');
  });

  it('says what else the project lacks before it boots anything', async () => {
    project.agents = project.agents.filter((a) => a.role !== 'qa');
    const error = lastError(await check());
    expect(error).toEqual({
      code: 'setup_incomplete',
      message: 'This project has no QA agent.',
    });
    expect(events).toEqual([]);
  });

  it('ends when an admin stops the environment, without starting another', async () => {
    qaAgent = async (run) => {
      void service.stop(run.finalize_environment_id!, 'stopped_by_admin');
      cancelQaRun(run.id);
    };
    expect(lastError(await check()).code).toBe('environment_stopped');
    expect(events.filter((e) => e === 'boot')).toHaveLength(1);
  });
});

describe('one check at a time', () => {
  it('joins the running check, shows it, and cancels it', async () => {
    qaAgent = () => {};
    const first = await start();
    expect(first.joined).toBe(false);
    const other = setupSession();
    const second = await start(other.id);
    expect(second).toMatchObject({ joined: true, check: { id: first.check.id, sessionId: null } });
    await vi.waitFor(async () => expect((await state()).running?.step).toBe('test'));

    await request(app).post(`${URL}/cancel`).expect(200, { cancelled: true });
    await expectNothingLeft();
    expect(handleCancel).toHaveBeenCalled();
    const s = await state();
    expect(s).toMatchObject({ running: null, result: null, lastAttempt: { status: 'cancelled' } });
    await request(app).post(`${URL}/cancel`).expect(200, { cancelled: false });
    const seen = broadcast.mock.calls
      .map(([e]) => e)
      .filter((e) => e.action === 'readiness_updated');
    expect(seen[0]).toMatchObject({
      type: 'qa_update',
      projectId: 'proj',
      check: { step: 'setup' },
    });
    expect(seen.at(-1)!.check.status).toBe('cancelled');
  });

  it('cancels a check that waits for a slot, saying why it waited', async () => {
    live = [{ orgId: 'org', projectId: 'proj' }];
    await start();
    await vi.waitFor(async () =>
      expect((await state()).running?.waitingReason).toMatch(/this project already has 1/),
    );
    await cancelQaReadinessCheck(currentDbHandle(), 'proj');
    await expectNothingLeft();
    expect(events).toEqual([]);
  });
});

describe('ownership of the environment', () => {
  const row = () => environments()[0]!;

  it('keeps it while the check runs, for the reconciler and the sweep', async () => {
    qaAgent = () => {};
    await start();
    await vi.waitFor(() => expect(row()?.status).toBe('ready'));
    await service.reconcile();
    expect(row()).toMatchObject({ ownerKind: 'readiness_check', cleanup: 'none' });
    const identity = { ref: row().runnerRef, orgId: 'org', key: row().runnerRef };
    const orgs = [{ orgId: 'org', handle: currentDbHandle(), error: null }];
    expect(findEnvironmentOwner(identity, orgs)).toEqual({ state: 'live' });
    await cancelQaReadinessCheck(currentDbHandle(), 'proj');
    await expectNothingLeft();
    expect(findEnvironmentOwner(identity, orgs).state).toBe('gone');
  });

  it('after a Hub restart ends the check and stops its environment', async () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO qa_readiness_checks (id, project_id, head_sha, created_at)
       VALUES ('old', 'proj', ?, 1)`,
    ).run('a'.repeat(40));
    createQaEnvironmentStore(db).insert({
      id: 'env-old',
      ownerKind: 'readiness_check',
      runId: 'old',
      sessionId: null,
      projectId: 'proj',
      orgId: 'org',
      headSha: 'a'.repeat(40),
      attempt: 1,
      source: 'dev_server',
      runnerKind: 'remote',
      runnerRef: 'ref-old',
      waitingReason: null,
      createdAt: Date.now(),
      deadlineAt: Date.now() + 60_000,
    });
    endInterruptedQaReadinessChecks(() => [
      { orgId: 'broken', handle: null, error: 'x' },
      { orgId: 'org', handle: currentDbHandle(), error: null },
    ]);
    expect((await state()).lastAttempt).toMatchObject({
      status: 'could_not_check',
      error: { code: 'hub_restarted' },
    });
    await service.reconcile();
    expect(environments()[0]).toMatchObject({ cleanup: 'done', stopReason: 'run_ended' });
    // Nothing blocks the next one.
    expect((await check()).level).toBe('testable');
  });

  it('stops when its session is archived, and starts no other', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    qaAgent = () => {};
    const s = setupSession();
    const { check: started } = await start(s.id);
    await vi.waitFor(() => expect(row()?.status).toBe('ready'));
    getStmts().softDeleteSession.run(s.id);
    await service.stopForSession(s.id);
    await endOpenQaRun();
    await waitForQaReadinessCheck(started.id);
    expect(
      getDb().prepare('SELECT error_code FROM qa_readiness_checks WHERE id = ?').get(started.id),
    ).toEqual({ error_code: 'session_archived' });
    expect(events.filter((e) => e === 'boot')).toHaveLength(1);
    await expectNothingLeft();
  });

  /** What the idle check of an environment run does once the environment is gone. */
  async function endOpenQaRun() {
    await vi.waitFor(() => {
      const open = getDb().prepare(`SELECT id FROM qa_runs WHERE status = 'running'`).get() as {
        id: string;
      };
      expect(open).toBeTruthy();
      cancelQaRun(open.id);
    });
  }
});

describe('out of date', () => {
  it('ignores a new commit, and notices the config, seed, accounts and data setting', async () => {
    expect((await check()).outOfDate).toBe(false);
    commit(project.cwd!, { 'src/a.ts': 'changed' });
    expect((await state()).outOfDate).toBe(false);

    const devServer = project.prEnv!.devServer!;
    const changes: Array<[string, () => void, () => void]> = [
      [
        'seed',
        () => (project.prEnv!.devServer = { ...devServer, seedCommand: 'other' }),
        () => (project.prEnv!.devServer = devServer),
      ],
      [
        'data setting',
        () => (project.finalizeQa = { productionLikeData: true }),
        () => (project.finalizeQa = {}),
      ],
      [
        'environment source',
        () =>
          void commit(project.cwd!, {
            '.agent-hub/deploy.yaml':
              'version: 1\npreview:\n  compose: c.yml\n  service: app\n  port: 3000\n',
          }),
        () => void git(project.cwd!, 'reset', '-q', '--hard', 'HEAD~1'),
      ],
    ];
    for (const [what, change, undo] of changes) {
      change();
      const s = await state();
      expect(s.outOfDate, what).toBe(true);
      // It is still a result: nothing is taken away.
      expect(s, what).toMatchObject({ level: 'testable', canTurnOn: true });
      undo();
      expect((await state()).outOfDate, what).toBe(false);
    }

    createQaEnvironment('proj', { name: 'Finalize', purpose: 'finalize' });
    expect((await state()).outOfDate).toBe(true);
    expect((await check()).outOfDate).toBe(false);
    const [entry] = listQaEnvironments('proj', 'finalize');
    updateQaEnvironment('proj', entry!.id, { accounts: [{ label: 'A', password: 'pw' }] });
    expect((await state()).outOfDate).toBe(true);
  });

  /** Commit these files, and say whether that made the result out of date. */
  async function outOfDateAfter(files: Record<string, string>): Promise<boolean> {
    commit(project.cwd!, files);
    return (await state()).outOfDate;
  }

  it('notices what the compose file says and refers to, not the app or other secrets', async () => {
    const compose = (password: string) =>
      `services:\n  app:\n    build: .\n    env_file: [app.env]\n    volumes: ['./:/app']\n  db:\n    extends: { file: base/db.yml, service: db }\n    environment: { PW: ${password} }\n    volumes: ['./init:/docker-entrypoint-initdb.d']\n`;
    replacePreviewSecrets('proj', [
      { key: 'USED', value: '1' },
      { key: 'OTHER', value: '1' },
      { key: 'PLAIN', value: '1', kind: 'plain' },
    ]);
    commit(project.cwd!, {
      '.agent-hub/deploy.yaml':
        'version: 1\npreview:\n  compose: docker/c.yml\n  service: app\n  port: 3000\n  secrets: [USED, PLAIN]\n  steps:\n    - name: seed\n      run: sh scripts/seed.sh\n',
      'docker/c.yml': compose('a'),
      'docker/app.env': 'A=1',
      'docker/base/db.yml': 'services:\n  db:\n    image: postgres:16\n',
      'docker/init/01.sql': 'select 1',
      'scripts/seed.sh': 'echo 1',
      'src/app.ts': '1',
    });
    const tested = async () => expect((await check()).outOfDate).toBe(false);
    await tested();
    expect(await outOfDateAfter({ 'src/app.ts': '2', 'docker/readme.txt': 'x' })).toBe(false);
    for (const [file, content] of Object.entries({
      'docker/c.yml': compose('b'),
      'docker/app.env': 'A=2',
      'docker/base/db.yml': 'services:\n  db:\n    image: postgres:17\n',
      'docker/init/01.sql': 'select 2',
      'scripts/seed.sh': 'echo 2',
    })) {
      expect(await outOfDateAfter({ [file]: content }), file).toBe(true);
      await tested();
    }
    const secrets = (used: string, other: string, plain: string) => {
      replacePreviewSecrets('proj', [
        { key: 'USED', value: used },
        { key: 'OTHER', value: other },
        { key: 'PLAIN', value: plain, kind: 'plain' },
      ]);
      return state();
    };
    expect((await secrets(MASK, '2', '1')).outOfDate).toBe(false);
    expect((await secrets(MASK, MASK, '2')).outOfDate).toBe(true);
    await tested();
    expect((await secrets('2', MASK, '2')).outOfDate).toBe(true);
  });

  it('follows the commands of a dev server to its compose file, script and secrets', async () => {
    project.prEnv!.devServer = {
      ...project.prEnv!.devServer!,
      startCommand: 'docker compose up -d && node server.js',
      seedCommand: 'npm run seed',
      secretKeys: ['USED'],
    };
    const manifest = (seedScript: string, version = '1') =>
      JSON.stringify({ version, scripts: { seed: seedScript } });
    commit(project.cwd!, {
      'package.json': manifest('node db/seed.js'),
      'docker-compose.yml': 'services: { db: { image: "postgres:16" } }',
      'db/seed.js': '1',
      'server.js': '1',
    });
    expect((await check()).outOfDate).toBe(false);
    expect(
      await outOfDateAfter({ 'server.js': '2', 'package.json': manifest('node db/seed.js', '2') }),
    ).toBe(false);
    const changes = {
      'db/seed.js': '2',
      'package.json': manifest('node db/seed.js --all'),
      'docker-compose.yml': 'services: { db: { image: "postgres:17" } }',
    };
    for (const [file, content] of Object.entries(changes)) {
      expect(await outOfDateAfter({ [file]: content }), file).toBe(true);
      expect((await check()).outOfDate).toBe(false);
    }
    replacePreviewSecrets('proj', [{ key: 'USED', value: '1' }]);
    expect((await state()).outOfDate).toBe(true);
  });

  it.each([
    ['cd backend && npm run seed', 'node seed.js'],
    ['npm --prefix backend run seed', 'node seed.js'],
    ['(cd web && npm ci) && (cd backend && npm run seed)', 'cd db && node ../seed.js'],
    ['cd backend && node seed.js', 'unused'],
    // Names no file, so the folder counts as a whole.
    ['cd backend && python -m seed', 'unused'],
    ['cd backend && npm run seed', 'prisma db seed'],
  ])(
    'follows a seed command into the folder it changes to: %s (%s)',
    async (seedCommand, script) => {
      project.prEnv!.devServer = { ...project.prEnv!.devServer!, seedCommand };
      commit(project.cwd!, {
        'package.json': JSON.stringify({ scripts: { seed: 'echo another one' } }),
        'web/package.json': '{}',
        'web/app.js': '1',
        'backend/package.json': JSON.stringify({ scripts: { seed: script } }),
        'backend/seed.js': '1',
      });
      expect((await check()).outOfDate).toBe(false);
      expect(await outOfDateAfter({ 'web/app.js': '2', 'src/app.ts': '2' })).toBe(false);
      expect(await outOfDateAfter({ 'backend/seed.js': '2' })).toBe(true);
    },
  );

  it('ignores the accounts of deployed servers', async () => {
    await check();
    createQaEnvironment('proj', { name: 'Staging', baseUrl: 'https://staging.example' });
    expect((await state()).outOfDate).toBe(false);
  });
});

describe("a session's own commit", () => {
  it('is checked from its worktree and does not make the project ready', async () => {
    const s = setupSession();
    const own = await check(s.id);
    expect(own).toMatchObject({
      level: 'testable',
      outOfDate: false,
      canTurnOn: false,
      gap: { check: null },
      result: { sessionId: s.id, headSha: s.sha, branch: s.id },
    });
    expect(await state()).toMatchObject({ level: null, result: null, canTurnOn: false });
  });

  it('has the session wait for it only when its own agent started it', async () => {
    const s = setupSession();
    const waiting = () => getDb().prepare('SELECT session_id FROM qa_readiness_waiters').all();
    const post = (agentOf?: string) => {
      const req = request(app).post(URL).send({ sessionId: s.id });
      return agentOf ? req.set('X-Agent-Hub-Session-Id', agentOf) : req;
    };
    const byPerson = await post().expect(202);
    expect(byPerson.body.wakesSession).toBe(false);
    expect((await post('another-session').expect(200)).body.wakesSession).toBe(false);
    expect(waiting()).toEqual([]);
    // Joining counts as well.
    const joined = await post(s.id).expect(200);
    expect(joined.body).toMatchObject({ joined: true, wakesSession: true });
    expect(waiting()).toEqual([{ session_id: s.id }]);
    await waitForQaReadinessCheck(byPerson.body.check.id);
    // The agent that reads the result itself is not told again.
    await request(app)
      .get(`${URL}?sessionId=${s.id}`)
      .set('X-Agent-Hub-Session-Id', s.id)
      .expect(200);
    expect(waiting()).toEqual([]);
  });

  it('counts for the project once its commit is on the default branch', async () => {
    const s = setupSession();
    await check(s.id);
    git(project.cwd!, 'merge', '-q', '--no-ff', '-m', 'm', s.id);
    const after = await state();
    expect(after).toMatchObject({ level: 'testable', canTurnOn: true });
    expect(after.result).toMatchObject({ headSha: s.sha, promotedAt: expect.any(Number) });
  });

  it('counts after a squash merge that came later and left the same setup', async () => {
    const s = setupSession();
    const { result } = await check(s.id);
    mergedPr(s.id, result!.finishedAt! - 60_000);
    // An earlier merge of the same session says nothing about this commit.
    expect((await state()).canTurnOn).toBe(false);
    mergedPr(s.id, result!.finishedAt! + 1);
    const devServer = project.prEnv!.devServer!;
    project.prEnv!.devServer = { ...devServer, seedCommand: 'changed in review' };
    expect((await state()).canTurnOn).toBe(false);
    project.prEnv!.devServer = devServer;
    expect((await state()).canTurnOn).toBe(true);
  });

  it('does not bring back an older pass, or replace a newer default branch result', async () => {
    const s = setupSession();
    await check(s.id);
    answers.screens = { screens: [screen({ hasData: false, missing: 'orders' })] };
    await check(s.id);
    git(project.cwd!, 'merge', '-q', '--no-ff', '-m', 'm', s.id);
    expect((await state()).level).toBe('app_runs');

    const other = setupSession({ 'other.sql': '1' });
    await check(other.id);
    answers.screens = { screens: [screen()] };
    await check();
    git(project.cwd!, 'merge', '-q', '--no-ff', '-m', 'm', other.id);
    expect(await state()).toMatchObject({ level: 'testable', result: { sessionId: null } });
  });

  it('refuses sessions of other projects, unknown ones, and ones without a worktree', async () => {
    getStmts().createSession.run('foreign', 'x-dev', 'S', 'claude-code', 'sonnet', 0, 0, 1);
    getStmts().createSession.run('bare', 'proj-dev', 'S', 'claude-code', 'sonnet', 0, 0, 1);
    for (const sessionId of ['foreign', 'nope']) {
      await request(app).post(URL).send({ sessionId }).expect(404);
      await request(app).get(`${URL}?sessionId=${sessionId}`).expect(404);
    }
    const res = await request(app).post(URL).send({ sessionId: 'bare' }).expect(409);
    expect(res.body.code).toBe('no_commit');
    await request(app).get(`${URL}?sessionId=bare`).expect(200);
  });
});

describe('an organization switch', () => {
  let other: DbHandle;
  beforeEach(() => {
    other = openDbHandle(mkdtempSync(path.join(tmpdir(), 'ah-ready-other-')));
  });

  it('ends the check in its own database, cleaned up, without telling the other org', async () => {
    const org = currentDbHandle();
    const { check: started } = await start();
    const otherDir = path.dirname(other.db.name);
    initDb(otherDir);
    const before = broadcast.mock.calls.length;
    await waitForQaReadinessCheck(started.id);
    expect(org.db.prepare('SELECT status, error_code FROM qa_readiness_checks').get()).toEqual({
      status: 'could_not_check',
      error_code: 'org_changed',
    });
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM qa_readiness_checks').get()).toEqual({
      n: 0,
    });
    expect(
      broadcast.mock.calls.slice(before).filter(([e]) => e.action === 'readiness_updated'),
    ).toEqual([]);
    initDb(dataDir);
    await expectNothingLeft();
  });
});

describe('screenshots', () => {
  it('serves only those of a check of the project', async () => {
    const { result } = await check();
    const id = result!.screens[0]!.screenshotArtifactId!;
    const get = (checkId: string, artifactId: string) =>
      request(app).get(`${URL}/${checkId}/screenshots/${artifactId}`);
    await get(result!.id, 'other').expect(404);
    await get('other', id).expect(404);
    getDb().prepare(`UPDATE artifacts SET content_type = 'text/html'`).run();
    await get(result!.id, id).expect(404);
  });
});

it('answers 404 for an unknown project', async () => {
  await request(app).get('/api/projects/nope/qa/readiness').expect(404);
  expect((await loadQaReadiness(currentDbHandle(), project)).gap?.nextStep).toBe(
    'Run the readiness check.',
  );
});
