/**
 * Unattended setup of CI, the dev server and QA on a self-running project, from
 * the start call to the stored record. The agent is a script: `handleChat` is
 * replaced, its commits are made in a real worktree, and its last message is given
 * to the turn-end hook. No engine runs. What `chat.ts` passes to that hook is
 * covered by `chat-unattended-setup.test.ts`.
 */
import { createHash, randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import './setup.js';
import type supertest from 'supertest';
import { getRequest } from './helpers.js';
import { autonomy } from './autonomy.js';
import { createApiKey } from '../api-keys-store.js';
import { generateJwtSecret, saveAuthRecord } from '../auth-store.js';
import { currentDbHandle, getDb, getStmts } from '../db.js';
import { getServerCiConfig } from '../finalize/ci-config-store.js';
import { qaSetupFingerprint, readFinalizeQaSetup } from '../finalize/qa-setup.js';
import { signJwt } from '../jwt.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { listPreviewSecretKeys } from '../preview/preview-secrets-store.js';
import { addProjectMember } from '../project-members-store.js';
import { registerAutomaticWorkCheck } from '../project-autonomy.js';
import { buildStarterCiYaml } from '../provisioning/hosted-git-bootstrap.js';
import { listFinalizeQaAccounts } from '../qa-environments.js';
import { readQaSetupRow, recordQaNotApplicable } from '../qa-setup-turn-on.js';
import { buildDevServerKickoffPrompt } from '../routes/dev-server-wizard.js';
import { buildKickoffPrompt } from '../routes/finalize-wizard.js';
import { buildQaSetupKickoffPrompt } from '../routes/qa-setup-wizard.js';
import { buildRumKickoffPrompt } from '../routes/rum-wizard.js';
import { listRumClients } from '../rum-clients-store.js';
import { recordingEndpoint } from '../replay-setup.js';
import config from '../config.js';
import { getSessionOwner } from '../session-ownership.js';
import { routeSkillsFromMessage } from '../skill-router.js';
import type { Project, RouteDeps, SessionRow } from '../types.js';
import {
  SETUP_FINALIZE_RETRY_MS,
  SETUP_FINALIZE_START_MS,
  SETUP_IDLE_MS,
  SETUP_MAX_RUN_MS,
  endUnattendedSetupTurn,
  startUnattendedSetup,
  initUnattendedSetups,
  sweepUnattendedSetups,
  type UnattendedSetupDeps,
  type UnattendedSetupSweepSeams,
} from '../unattended-setup.js';
import Database from 'better-sqlite3';
import { widenInListCheck } from '../sqlite-widen-check.js';
import { SETUP_RECORD_SCHEMA } from '../unattended-setup-schema.js';
import { createUser } from '../users-store.js';
import { abortApprovalsForSession, requestHostApproval } from '../approval-requests.js';
import {
  __clearFinalizeRunAbortRegistry,
  registerFinalizeRunAbort,
} from '../finalize/run-abort-registry.js';
import {
  SETUP_AGENT_STOP_REASONS,
  SETUP_KINDS,
  type SetupAgentStopReason,
  type SetupKind,
  type SetupRecords,
} from '../../shared/utils/setupRecord.js';

type Deps = RouteDeps & UnattendedSetupDeps;

let request: supertest.Agent;
let deps: Deps;
let owner: { id: string; headers: Record<string, string> };
let admin: typeof owner;
let user: typeof owner;
let previewStatus: string | null;
const chat = vi.fn();
const stopPreview = vi.fn();

const ROUTES: Record<SetupKind, string> = {
  finalize: 'finalize/setup-wizard',
  dev_server: 'dev-server/setup-wizard',
  qa: 'qa-setup/wizard',
  replay: 'rum/setup-wizard',
};
const DEV_SERVER = { startCommand: 'npm run dev', portMap: [{ internalPort: 3000, label: 'web' }] };
const CI = `version: 2
on: [finalize, manual]
timeout_minutes: 30
jobs:
  test:
    runs-on: ubuntu-24.04
    steps:
      - name: Test
        run: npm test
`;

beforeAll(async () => {
  request = await getRequest();
  deps = (await import('../index.js')).routeDeps as Deps;
  deps.handleChat = chat as never;
  deps.getDevServerRuntime = (() => ({
    stopBySessionId: stopPreview,
    getActiveBySessionId: () => (previewStatus ? { id: 'p', status: previewStatus } : null),
  })) as never;
  const secret = generateJwtSecret();
  saveAuthRecord({
    username: 'us-first',
    passwordHash: 'scrypt$ignored',
    jwtSecret: secret,
    role: 'Owner',
  });
  const person = (role: 'Owner' | 'Admin' | 'User') => {
    const row = createUser({
      username: `us-${role}-${randomUUID()}`,
      passwordHash: 'h',
      createdAt: '2026-01-01T00:00:00Z',
    });
    createMembership(row.id, getActiveOrgId(), role);
    const token = signJwt(row.username, secret, {
      expiresInSec: 2 * 86_400,
      claims: { role, uid: row.id },
    });
    return { id: row.id, headers: { Authorization: `Bearer ${token}` } };
  };
  owner = person('Owner');
  admin = person('Admin');
  user = person('User');
}, 60_000);

const setPublicUrl = (value: string | null) =>
  Object.defineProperty(config, 'publicUrl', { value, writable: true, configurable: true });
const RUM_DRAFT = {
  ...{ webRoot: '.', framework: 'react', cspHits: [], entryCandidates: [] },
  plan: { targetFile: 'src/main.tsx', injectionStyle: 'module-init' },
} as never;

beforeEach(() => {
  setPublicUrl('https://hub.example.com');
  chat.mockReset().mockResolvedValue(undefined);
  stopPreview.mockReset().mockResolvedValue(1);
  previewStatus = null;
});
afterEach(() => vi.useRealTimers());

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
  git(cwd, 'commit', '-q', '-m', 'c');
  return git(cwd, 'rev-parse', 'HEAD');
}

const APP = {
  'package.json': JSON.stringify({ scripts: { dev: 'vite', test: 'vitest run' } }),
  'index.html': '',
};
const PLACEHOLDER = buildStarterCiYaml(null);

interface Made {
  id: string;
  cwd: string;
  project: Project;
}

async function makeProject(
  over: { autonomy?: Project['autonomy'] | null; ci?: string | null; devServer?: object } = {},
): Promise<Made> {
  const remote = mkdtempSync(path.join(tmpdir(), 'ah-us-remote-'));
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  const cwd = mkdtempSync(path.join(tmpdir(), 'ah-us-'));
  git(cwd, 'init', '-q', '-b', 'main');
  const ci = over.ci === undefined ? PLACEHOLDER : over.ci;
  commit(cwd, { ...APP, ...(ci ? { '.agent-hub/ci.yaml': ci } : {}) });
  git(cwd, 'remote', 'add', 'origin', remote);
  git(cwd, 'push', '-q', '-u', 'origin', 'main');
  git(cwd, 'remote', 'set-head', 'origin', 'main');
  const id = `us-${randomUUID().slice(0, 8)}`;
  await request
    .post('/api/projects')
    .set(owner.headers)
    .send({ id, name: 'Shop', cwd })
    .expect(201);
  await request
    .post('/api/agents')
    .set(owner.headers)
    .send({ id: `${id}-dev`, projectId: id, name: 'Dev', engine: 'claude-code', role: 'dev' })
    .expect(201);
  const project = deps.findProject(id)!;
  project.githubRepo = 'acme/shop';
  project.visibility = 'shared';
  for (const member of [admin, user]) addProjectMember(id, member.id, null);
  project.browserToolsDefaultEnabled = true;
  if (over.autonomy !== null) {
    project.autonomy = over.autonomy ?? autonomy({ ownerUserId: owner.id });
  }
  if (over.devServer) project.prEnv = { devServer: over.devServer } as never;
  return { id, cwd, project };
}

const start = (p: Made, kind: SetupKind, headers = owner.headers, body: object = {}) =>
  request
    .post(`/api/projects/${p.id}/${ROUTES[kind]}`)
    .set(headers)
    .send({ unattended: true, ...body });

const sessionsOf = (p: Made) =>
  getDb().prepare('SELECT * FROM sessions WHERE agent_id = ?').all(`${p.id}-dev`) as SessionRow[];

const records = async (p: Made): Promise<SetupRecords> =>
  (await request.get(`/api/projects/${p.id}/setup-records`).set(owner.headers).expect(200)).body
    .records;

interface Run {
  id: string;
  tree: string;
}

/** Start a run and give its session the worktree the first turn would have made. */
async function started(p: Made, kind: SetupKind): Promise<Run> {
  const res = await start(p, kind).expect(201);
  const id = res.body.sessionId as string;
  const tree = path.join(mkdtempSync(path.join(tmpdir(), 'ah-us-wt-')), 'tree');
  git(p.cwd, 'worktree', 'add', '-q', '-b', `s-${id}`, tree, 'origin/main');
  getDb()
    .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
    .run(tree, `s-${id}`, id);
  return { id, tree };
}

const says = (value: object) =>
  `Done.\n\n<agenthub:setup-record>\n${JSON.stringify(value)}\n</agenthub:setup-record>`;

const DECISION = {
  question: 'Which command tests the project?',
  decision: 'npm test',
  why: 'It is the only test script.',
  evidence: ['package.json: scripts.test = "vitest run"'],
  alternative: 'npx vitest run',
};
const complete = (kind: SetupKind, over: object = {}) =>
  says({
    kind,
    outcome: 'complete',
    decisions: [DECISION],
    verified: [{ what: 'Tests', how: 'npm test', result: 'exit 0' }],
    ...over,
  });

const endTurn = (run: Run, text: string, over: { asked?: string[]; willResume?: boolean } = {}) =>
  endUnattendedSetupTurn(
    { sessionId: run.id, text, asked: [], willResume: false, ...over },
    currentDbHandle(),
    deps,
  );

const session = (run: Run) => getStmts().getSession.get(run.id) as SessionRow;

/** The Finalize run `automation-runner.ts` would have started. */
function finalizeRun(p: Made, run: Run, status: string, over: Record<string, unknown> = {}) {
  const row = {
    id: randomUUID(),
    card_id: 'card',
    session_id: run.id,
    project_id: p.id,
    branch: `s-${run.id}`,
    head_sha: randomUUID(),
    idempotency_key: randomUUID(),
    status,
    trigger_source: 'agent_block',
    triggered_by_user_id: 'automation',
    author_name: 'a',
    author_email: 'a@example.com',
    started_at: Date.now(),
    ...over,
  };
  const names = Object.keys(row);
  getDb().pragma('foreign_keys = OFF');
  getDb()
    .prepare(
      `INSERT INTO finalize_runs (${names.join(', ')}) VALUES (${names.map((n) => `@${n}`).join(', ')})`,
    )
    .run(row);
  getDb().pragma('foreign_keys = ON');
  return row.id;
}

const later = (ms: number) => {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now + ms);
};

const sweep = (over: Partial<UnattendedSetupSweepSeams> = {}) =>
  sweepUnattendedSetups({ isSessionBusy: () => false, willResume: () => false, ...over }, deps);

describe('a project created without the self-running option', () => {
  it.each(SETUP_KINDS)('refuses an unattended %s setup and starts nothing', async (kind) => {
    const p = await makeProject({ autonomy: null, ci: CI, devServer: DEV_SERVER });
    const res = await start(p, kind).expect(409);
    expect(res.body.code).toBe('autonomy_only_at_creation');
    expect(await startUnattendedSetup(deps, { project: p.project, kind })).toMatchObject({
      ok: false,
      code: 'autonomy_only_at_creation',
    });
    expect(sessionsOf(p)).toEqual([]);
    expect(chat).not.toHaveBeenCalled();
    await request.get(`/api/projects/${p.id}/setup-records`).set(owner.headers).expect(404);
  });

  it.each(SETUP_KINDS)('starts the guided %s setup as before', async (kind) => {
    for (const p of [
      await makeProject({ autonomy: null }),
      // Nor does the option change the button of the guided session.
      await makeProject(),
    ]) {
      chat.mockClear();
      const res = await start(p, kind, admin.headers, { unattended: undefined }).expect(201);
      const { sessionId, draft } = res.body;
      const prompt = {
        finalize: () => buildKickoffPrompt(p.id, p.cwd, draft, sessionId),
        dev_server: () => buildDevServerKickoffPrompt(p.id, p.cwd, draft, sessionId),
        qa: () => buildQaSetupKickoffPrompt(p.project, draft),
        replay: () => buildRumKickoffPrompt(p.id, p.cwd, draft, sessionId),
      }[kind]();
      expect(chat).toHaveBeenCalledTimes(1);
      expect(chat.mock.calls[0]![1]).toEqual({
        type: 'chat',
        agentId: `${p.id}-dev`,
        sessionId,
        content: prompt,
      });
      expect(prompt).not.toMatch(/unattended/i);
      expect(getSessionOwner(sessionId)).toBe(admin.id);
      expect(res.body.session.dev_server_wizard_project_id ?? null).toBe(
        kind === 'finalize' || kind === 'replay' ? null : p.id,
      );
      expect(getDb().prepare('SELECT * FROM setup_records WHERE project_id = ?').all(p.id)).toEqual(
        [],
      );
      // An open question of a guided session changes nothing about it.
      await endTurn({ id: sessionId, tree: '' }, 'Which one?', { asked: ['Which one?'] });
      expect(session({ id: sessionId, tree: '' }).dev_server_wizard_project_id).toBe(
        res.body.session.dev_server_wizard_project_id,
      );
    }
  });

  it('keeps the first messages of the guided sessions, and the questions in them', () => {
    const finalize = buildKickoffPrompt('p', '/repo', {} as never, 's');
    const devServer = buildDevServerKickoffPrompt(
      'p',
      '/repo',
      { startCommandCandidates: [], portGuesses: [], readme: {}, healthPathGuess: '/' } as never,
      's',
    );
    const qa = buildQaSetupKickoffPrompt({ id: 'p', name: 'P' }, {
      readiness: { level: null, outOfDate: false, canTurnOn: false, gap: null },
    } as never);
    const replay = buildRumKickoffPrompt('p', '/repo', RUM_DRAFT, 's');
    const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
    expect([finalize, devServer, qa, replay].map(hash)).toMatchInlineSnapshot(`
      [
        "f21a07a3e24938fc",
        "fc9fd8eee8faf0db",
        "9a31a4b3ec5c9dee",
        "a3b809cdfc038733",
      ]
    `);
    expect(finalize.match(/\bask\b/gi)!.length).toBeGreaterThan(4);
    expect(devServer.match(/\bask\b/gi)!.length).toBeGreaterThan(4);
  });
});

describe('who may start it, and when', () => {
  it('is for an Admin or Owner in person', async () => {
    const p = await makeProject();
    await start(p, 'finalize', user.headers).expect(403);
    const agent = createApiKey(owner.id, 'spawn:some-session').token;
    const byAgent = await start(p, 'finalize', { 'x-api-key': agent }).expect(403);
    expect(byAgent.body.code).toBe('autonomy_requires_person');
    const key = createApiKey(owner.id, 'my key').token;
    const byKey = await start(p, 'finalize', { 'x-api-key': key }).expect(403);
    expect(byKey.body.code).toBe('autonomy_requires_person');
    expect(sessionsOf(p)).toEqual([]);
    await start(p, 'finalize', admin.headers).expect(201);
  });

  it('runs as the person automatic work runs as, not as the one who pressed the button', async () => {
    const p = await makeProject({ devServer: DEV_SERVER });
    const res = await start(p, 'dev_server', admin.headers).expect(201);
    expect(getSessionOwner(res.body.sessionId)).toBe(owner.id);
    expect(res.body.session).toMatchObject({
      name: '[Dev Server Setup] Shop',
      use_worktree: 1,
      finalize_automation: 'manual',
      dev_server_wizard_project_id: p.id,
    });
    expect((await records(p)).dev_server).toMatchObject({
      kind: 'dev_server',
      status: 'running',
      reason: null,
      sessionId: res.body.sessionId,
      finalize: { status: 'not_started' },
      endedAt: null,
    });
  });

  it('is held like all automatic work, with the reason of what holds it', async () => {
    const code = async (p: Made) => (await start(p, 'finalize').expect(409)).body.code;
    const at = (over: object) => autonomy({ ownerUserId: owner.id, ...over });
    expect(await code(await makeProject({ autonomy: at({ paused: true }) }))).toBe(
      'project_paused',
    );
    expect(await code(await makeProject({ autonomy: at({ enabled: false }) }))).toBe(
      'autonomy_off',
    );
    const remove = registerAutomaticWorkCheck('test_cap', () => 'model_spend_cap');
    try {
      const p = await makeProject();
      expect(await code(p)).toBe('model_spend_cap');
      expect(sessionsOf(p)).toEqual([]);
    } finally {
      remove();
    }
    expect(await code(await makeProject({ autonomy: at({ ownerUserId: user.id }) }))).toBe(
      'autonomy_owner_not_admin',
    );
  });

  it('names what has to be set up first', async () => {
    const code = async (p: Made, kind: SetupKind) =>
      (await start(p, kind).expect(409)).body.code as string;
    const bare = await makeProject({ ci: null });
    expect(await code(bare, 'dev_server')).toBe('finalize_not_set_up');
    expect(await code(bare, 'qa')).toBe('finalize_not_set_up');
    const noServer = await makeProject();
    expect(await code(noServer, 'qa')).toBe('dev_server_not_set_up');
    expect(await records(noServer)).toEqual({
      finalize: null,
      dev_server: null,
      qa: null,
      replay: null,
    });

    const withServer = await makeProject({ devServer: DEV_SERVER });
    recordQaNotApplicable(deps, {
      projectId: withServer.id,
      reason: 'A library.',
      sessionId: null,
      userId: null,
    });
    expect(await code(withServer, 'qa')).toBe('qa_not_applicable');

    const nowhere = await makeProject();
    delete nowhere.project.githubRepo;
    expect(await code(nowhere, 'finalize')).toBe('no_repository');
    const nobody = await makeProject();
    nobody.project.agents = [];
    expect(await code(nobody, 'finalize')).toBe('no_agent');
  });

  it('runs one at a time per project', async () => {
    const p = await makeProject();
    const [a, b] = await Promise.all([start(p, 'finalize'), start(p, 'dev_server')]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const refusal = a.status === 409 ? a : b;
    expect(refusal.body.code).toBe('setup_in_progress');
    expect(sessionsOf(p)).toHaveLength(1);
  });

  it('records a first turn that could not be started', async () => {
    chat.mockRejectedValue(new Error('no login'));
    const p = await makeProject();
    await start(p, 'finalize').expect(201);
    await vi.waitFor(async () =>
      expect((await records(p)).finalize).toMatchObject({
        status: 'stopped',
        reason: 'session_failed',
      }),
    );
  });
});

describe('the first message', () => {
  it.each(SETUP_KINDS)('of a %s run loads the skill and forbids waiting', async (kind) => {
    const p = await makeProject({ devServer: DEV_SERVER });
    const { body } = await start(p, kind).expect(201);
    const message = chat.mock.calls[0]![1].content as string;
    const skills = [
      ...['finalize-setup', 'dev-server-setup', 'qa-setup', 'rum-setup', 'agent-hub-kanban'],
    ].map((id) => ({ id, name: id }));
    expect(routeSkillsFromMessage({ message, skills } as never).map((m) => m.skillId)).toEqual([
      {
        ...{ finalize: 'finalize-setup', dev_server: 'dev-server-setup', qa: 'qa-setup' },
        replay: 'rum-setup',
      }[kind],
    ]);
    expect(message).toContain('**Unattended run.**');
    expect(message).toContain('section "When unattended"');
    expect(message).toContain(body.sessionId);
    for (const forbidden of ['agenthub:ask', 'agenthub:credential-request', 'request_login']) {
      expect(message).toContain(`\`${forbidden}\``);
    }
    expect(message).not.toContain('```agenthub:');
    for (const reason of Object.keys(SETUP_AGENT_STOP_REASONS)) {
      expect(message).toContain(`- \`${reason}\``);
    }
  });
});

describe('a finalize setup', () => {
  it('goes through Finalize, and is complete once that passed', async () => {
    const p = await makeProject();
    const run = await started(p, 'finalize');
    const sha = commit(run.tree, { '.agent-hub/ci.yaml': CI });
    await endTurn(run, complete('finalize'));

    expect((await records(p)).finalize).toMatchObject({
      status: 'finalizing',
      commit: sha,
      branch: `s-${run.id}`,
      decisions: [DECISION],
      verified: [{ what: 'Tests', how: 'npm test', result: 'exit 0' }],
      finalize: { status: 'not_started' },
    });
    expect(session(run).finalize_automation).toBe('push');

    const runId = finalizeRun(p, run, 'running');
    expect((await records(p)).finalize!.finalize).toMatchObject({ status: 'running', runId });
    getDb()
      .prepare(`UPDATE finalize_runs SET status = 'pushed', pr_url = '/pulls/1' WHERE id = ?`)
      .run(runId);
    const done = (await records(p)).finalize!;
    expect(done).toMatchObject({
      status: 'complete',
      reason: null,
      finalize: { status: 'passed', runId, prUrl: '/pulls/1', mergedAt: null },
    });
    expect(done.endedAt).not.toBeNull();
  });

  it('ships at the level assigned work gets on the project', async () => {
    const p = await makeProject();
    p.project.githubWorkflow = { autoMerge: true } as never;
    const run = await started(p, 'finalize');
    commit(run.tree, { '.agent-hub/ci.yaml': CI });
    await endTurn(run, complete('finalize'));
    expect(session(run).finalize_automation).toBe('merge');
  });

  it('is not complete when its own change fails Finalize', async () => {
    const p = await makeProject();
    const run = await started(p, 'finalize');
    commit(run.tree, { '.agent-hub/ci.yaml': CI });
    await endTurn(run, complete('finalize'));
    finalizeRun(p, run, 'failed', { failure_reason: 'step_failed', ended_at: Date.now() });
    // Finalize may still retry a failure of its own machines.
    expect((await records(p)).finalize!.status).toBe('finalizing');
    later(SETUP_FINALIZE_RETRY_MS + 1000);
    await sweep();
    expect((await records(p)).finalize).toMatchObject({
      status: 'stopped',
      reason: 'finalize_failed',
      detail: 'step_failed',
      decisions: [DECISION],
      finalize: { status: 'failed', failureReason: 'step_failed' },
    });
    expect(session(run).finalize_automation).toBe('manual');
  });

  it('starts Finalize again when nothing did, and stops when it never runs', async () => {
    const p = await makeProject();
    const run = await started(p, 'finalize');
    commit(run.tree, { '.agent-hub/ci.yaml': CI });
    await endTurn(run, complete('finalize'));
    const startFinalize = vi.fn().mockResolvedValue(undefined);
    later(2 * 60_000);
    await sweep({ startFinalize });
    expect(startFinalize).toHaveBeenCalledWith(run.id);
    vi.setSystemTime(Date.now() + SETUP_FINALIZE_START_MS);
    await sweep({ startFinalize });
    expect((await records(p)).finalize).toMatchObject({ reason: 'finalize_not_started' });
  });

  it('does not take "complete" on trust', async () => {
    const cases: Array<[string, (run: Run) => void]> = [
      ['still has the placeholder', () => {}],
      ['is not valid', (r) => commit(r.tree, { '.agent-hub/ci.yaml': 'version: 2\njobs: {}\n' })],
      [
        'neither committed nor ignored',
        (r) => {
          commit(r.tree, { '.agent-hub/ci.yaml': CI });
          writeFileSync(path.join(r.tree, 'package.json'), '{}');
        },
      ],
    ];
    for (const [detail, work] of cases) {
      const p = await makeProject();
      const run = await started(p, 'finalize');
      work(run);
      await endTurn(run, complete('finalize'));
      const record = (await records(p)).finalize!;
      expect(record).toMatchObject({ status: 'stopped', reason: 'not_verified' });
      expect(record.detail).toContain(detail);
      expect(session(run).finalize_automation).toBe('manual');
    }
  });

  it('is complete at once when the config was right already', async () => {
    const p = await makeProject({ ci: CI });
    const run = await started(p, 'finalize');
    await endTurn(run, complete('finalize'));
    expect((await records(p)).finalize).toMatchObject({
      status: 'complete',
      finalize: { status: 'not_needed' },
    });
    expect(session(run).finalize_automation).toBe('manual');
  });

  it('is held to its own session, whatever target the call names', async () => {
    const p = await makeProject();
    const run = await started(p, 'finalize');
    const other = await makeProject();
    const elsewhere = await started(other, 'finalize');
    const head = git(elsewhere.tree, 'rev-parse', 'HEAD');
    const key = createApiKey(owner.id, `spawn:${run.id}`).token;
    for (const session_id of ['', elsewhere.id, 'no-such-session']) {
      for (const extra of [{}, { storage: 'server' }, { secrets: { env: 'A=b' } }]) {
        const res = await request
          .post(`/api/projects/${p.id}/finalize/setup-apply`)
          .set('x-api-key', key)
          // A header cannot pass the call off as another session's either.
          .set('x-agent-hub-session-id', elsewhere.id)
          .send({ ci_yaml_content: CI, session_id, ...extra })
          .expect(409);
        expect(res.body.code).toBe('unattended_setup');
      }
    }
    expect(getServerCiConfig(getStmts(), p.id)).toBeNull();
    expect(listPreviewSecretKeys(p.id)).toEqual([]);
    expect(git(elsewhere.tree, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('takes no secrets and stores nothing on the Hub', async () => {
    const p = await makeProject();
    const run = await started(p, 'finalize');
    const key = createApiKey(owner.id, `spawn:${run.id}`).token;
    for (const extra of [{ secrets: { env: 'A=b' } }, { storage: 'server' }]) {
      const res = await request
        .post(`/api/projects/${p.id}/finalize/setup-apply`)
        .set('x-api-key', key)
        .send({ ci_yaml_content: CI, session_id: run.id, ...extra })
        .expect(409);
      expect(res.body.code).toBe('unattended_setup');
    }
    const ok = await request
      .post(`/api/projects/${p.id}/finalize/setup-apply`)
      .set('x-api-key', key)
      .send({ ci_yaml_content: CI })
      .expect(200);
    expect(ok.body.session_id).toBe(run.id);
    await endTurn(run, complete('finalize'));
    expect((await records(p)).finalize!.commit).toBe(ok.body.commit_sha);
  });
});

describe('a setup whose change is in Finalize', () => {
  afterEach(() => __clearFinalizeRunAbortRegistry());

  /** A dev server setup with a saved config, accepted, and Finalize on its commit. */
  async function finalizing(status: string, over: Record<string, unknown> = {}) {
    const p = await makeProject();
    const run = await started(p, 'dev_server');
    await request
      .post(`/api/projects/${p.id}/dev-server/setup-apply`)
      .set('x-api-key', createApiKey(owner.id, `spawn:${run.id}`).token)
      .send({ devServer: DEV_SERVER })
      .expect(200);
    commit(run.tree, { 'vite.config.js': 'export default {}' });
    previewStatus = 'ready';
    await endTurn(run, complete('dev_server'));
    expect((await records(p)).dev_server!.status).toBe('finalizing');
    const runId = finalizeRun(p, run, status, over);
    const abort = vi.fn();
    registerFinalizeRunAbort(runId, abort);
    const cancel = vi.spyOn(deps, 'handleCancel').mockImplementation(() => {});
    onTestFinished(() => cancel.mockRestore());
    const runStatus = () => (getStmts().getFinalizeRun.get(runId) as { status: string }).status;
    const record = async () => (await records(p)).dev_server!;
    return { p, run, runId, abort, cancel, runStatus, record };
  }

  const reply = (run: Run, content: string, metadata: object | null = null) => {
    const id = randomUUID();
    getDb()
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, metadata) VALUES (?, ?, 'assistant', ?, ?)`,
      )
      .run(id, run.id, content, metadata && JSON.stringify(metadata));
    return id;
  };

  const expectStopped = async (s: Awaited<ReturnType<typeof finalizing>>, over: object) => {
    expect(await s.record()).toMatchObject({
      status: 'stopped',
      finalize: { status: 'failed', runId: s.runId },
      decisions: [DECISION],
      ...over,
    });
    expect(session(s.run).finalize_automation).toBe('manual');
    expect(s.p.project.prEnv?.devServer).toBeUndefined();
  };

  // Where a fix turn can come from: review, checks, a rebase conflict, QA.
  it.each(['dispatching', 'reviewing', 'running', 'rebasing', 'ready_to_push'])(
    'ends when a turn asks a person, and cancels the run (%s)',
    async (status) => {
      const s = await finalizing(status);
      await endTurn(s.run, 'Which key?', { asked: ['Which key should CI use?'] });
      await expectStopped(s, { reason: 'asked_a_question', detail: 'Which key should CI use?' });
      expect(s.runStatus()).toBe('cancelled');
      expect(s.abort).toHaveBeenCalledTimes(1);
      expect(s.cancel).toHaveBeenCalledWith(s.run.id);

      // Seen again by a sweep or a late turn end: nothing changes.
      const ended = await s.record();
      reply(s.run, 'Which key?', { awaitingUserInput: true, awaitingUserInputKinds: ['ask'] });
      await sweep();
      await endTurn(s.run, 'Hello?', { asked: ['Hello?'] });
      expect(await s.record()).toEqual(ended);
      expect(s.abort).toHaveBeenCalledTimes(1);
    },
  );

  it('ends on a question only the sweep sees', async () => {
    const s = await finalizing('dispatching');
    reply(s.run, 'Which key?', { awaitingUserInput: true, awaitingUserInputKinds: ['ask'] });
    await sweep();
    await expectStopped(s, {
      reason: 'asked_a_question',
      detail: 'The session waits for a person: question.',
    });
    expect(s.runStatus()).toBe('cancelled');
  });

  it('ends on a credential card and on a pending approval', async () => {
    const card = await finalizing('dispatching');
    const fields = [{ key: 'token', label: 'Token', type: 'password' }];
    const body = JSON.stringify({ requestId: 'r', service: 'X', purpose: 'CI', fields });
    reply(card.run, `\`\`\`agenthub:credential-request\n${body}\n\`\`\``);
    await sweep();
    await expectStopped(card, { detail: 'The session waits for a person: credential.' });

    const approval = await finalizing('dispatching');
    const answer = requestHostApproval(
      {
        profileId: null,
        action: 'click',
        target: 'https://x.example.com',
        domain: null,
        details: '',
      },
      {
        sessionId: approval.run.id,
        agentId: `${approval.p.id}-dev`,
        ownerUserId: owner.id,
        projectId: approval.p.id,
      },
    );
    approval.cancel.mockImplementation((id) => void abortApprovalsForSession(id, 'stopped'));
    // The turn is still open while it waits.
    await sweep({ isSessionBusy: () => true });
    await expectStopped(approval, { detail: 'The session waits for a person: approval.' });
    await answer;
  });

  it.each([
    ['disputed', 'review_disputed'],
    ['disputed', 'qa_disputed'],
  ])('ends at once when Finalize stops as %s (%s)', async (status, failure_reason) => {
    const s = await finalizing(status, { failure_reason, ended_at: Date.now() });
    await sweep();
    await expectStopped(s, { reason: 'finalize_needs_person', detail: failure_reason });
    expect(s.runStatus()).toBe('disputed');
  });

  it('ends when the review keeps blocking on one file', async () => {
    const s = await finalizing('failed', {
      failure_reason: 'review_not_converging',
      ended_at: Date.now(),
    });
    getDb().pragma('foreign_keys = OFF');
    getDb()
      .prepare(
        `INSERT INTO finalize_review_rounds (id, run_id, session_id, project_id, round, head_sha, verdict, stuck_files, created_at)
         VALUES (?, ?, ?, ?, 1, 'h', 'changes_requested', '["a.ts"]', ?)`,
      )
      .run(randomUUID(), s.runId, s.run.id, s.p.id, Date.now());
    getDb().pragma('foreign_keys = ON');
    await sweep();
    await expectStopped(s, { reason: 'finalize_needs_person', detail: 'review_not_converging' });
  });

  it('ends when a passed run is held back for a manual push', async () => {
    const s = await finalizing('ready_to_push', { ended_at: Date.now() });
    await sweep({ parkedRunNeedsPerson: () => null });
    expect((await s.record()).status).toBe('finalizing');
    await sweep({ parkedRunNeedsPerson: (_id, runId) => (runId === s.runId ? 'flaky' : null) });
    await expectStopped(s, { reason: 'finalize_needs_person', detail: 'flaky' });
    expect(s.runStatus()).toBe('cancelled');
  });

  it('is not ended by being slow, or by a fix turn that asks nothing', async () => {
    const s = await finalizing('dispatching');
    later(SETUP_MAX_RUN_MS * 2);
    await endTurn(s.run, 'Fixed the test.');
    await sweep({ isSessionBusy: () => true });
    await sweep();
    expect(await s.record()).toMatchObject({ status: 'finalizing', reason: null });
    expect(s.runStatus()).toBe('dispatching');
    // Setups other tests left open time out here.
    expect(s.cancel).not.toHaveBeenCalledWith(s.run.id);
  });

  it('lets a push under way decide', async () => {
    const s = await finalizing('pushing');
    await endTurn(s.run, 'Which key?', { asked: ['Which key?'] });
    expect((await s.record()).status).toBe('finalizing');
    expect(s.runStatus()).toBe('pushing');
    getDb().prepare(`UPDATE finalize_runs SET status = 'pushed' WHERE id = ?`).run(s.runId);
    await endTurn(s.run, 'Which key?', { asked: ['Which key?'] });
    expect(await s.record()).toMatchObject({ status: 'complete', reason: null });
    expect(s.p.project.prEnv?.devServer).toBeDefined();
  });

  it("leaves a person's own session in the project alone", async () => {
    const s = await finalizing('dispatching');
    const own = { id: randomUUID(), tree: '' };
    getStmts().createSession.run(own.id, `${s.p.id}-dev`, 'Mine', 'claude-code', 'auto', 1, 0, 1);
    const ownRun = finalizeRun(s.p, own, 'dispatching');
    reply(own, 'Which one?', { awaitingUserInput: true, awaitingUserInputKinds: ['ask'] });
    await endTurn(own, 'Which one?', { asked: ['Which one?'] });
    await sweep();
    expect(getStmts().getFinalizeRun.get(ownRun)).toMatchObject({ status: 'dispatching' });
    expect((await s.record()).status).toBe('finalizing');
    expect(s.cancel).not.toHaveBeenCalledWith(own.id);
  });
});

describe('a run that cannot go on', () => {
  it.each(Object.keys(SETUP_AGENT_STOP_REASONS) as SetupAgentStopReason[])(
    'ends with %s and ships nothing',
    async (reason) => {
      const p = await makeProject();
      const run = await started(p, 'finalize');
      const before = git(p.cwd, 'ls-remote', 'origin');
      const undecided = [{ question: 'Which test command?', missing: 'A test script' }];
      const text = says({
        kind: 'finalize',
        outcome: 'stopped',
        reason,
        detail: 'Looked in package.json.',
        undecided,
      });
      await endTurn(run, text);
      expect((await records(p)).finalize).toMatchObject({
        status: 'stopped',
        reason,
        detail: 'Looked in package.json.',
        undecided,
        commit: null,
      });
      expect(session(run).finalize_automation).toBe('manual');
      expect(git(p.cwd, 'ls-remote', 'origin')).toBe(before);
      // The next run may start, and replaces the record.
      await start(p, 'finalize').expect(201);
      expect((await records(p)).finalize!.status).toBe('running');
    },
  );

  it('ends when it asks a person, also next to a record, and keeps what it asked', async () => {
    const p = await makeProject({ ci: CI });
    const run = await started(p, 'finalize');
    await endTurn(run, complete('finalize'), { asked: ['Run all subprojects?'] });
    expect((await records(p)).finalize).toMatchObject({
      status: 'stopped',
      reason: 'asked_a_question',
      detail: 'Run all subprojects?',
    });
  });

  it('ends without a record, or with one that cannot be read', async () => {
    const cases: Array<[string, string, string]> = [
      ['Should I go on?', 'no_record', 'Should I go on?'],
      [says({ kind: 'finalize' }), 'malformed_record', 'outcome'],
      [complete('finalize', { verified: [] }), 'malformed_record', 'verified'],
      [complete('qa'), 'malformed_record', 'this run sets up finalize'],
      [
        says({ kind: 'finalize', outcome: 'stopped', reason: 'bored', detail: 'x' }),
        'malformed_record',
        'reason',
      ],
      ['<agenthub:setup-record>{nope</agenthub:setup-record>', 'malformed_record', 'JSON'],
    ];
    for (const [text, reason, detail] of cases) {
      const p = await makeProject({ ci: CI });
      const run = await started(p, 'finalize');
      await endTurn(run, text);
      const record = (await records(p)).finalize!;
      expect([record.status, record.reason], text).toEqual(['stopped', reason]);
      expect(record.detail).toContain(detail);
    }
  });

  it('goes on while work it started will resume it', async () => {
    const p = await makeProject();
    const run = await started(p, 'finalize');
    await endTurn(run, 'The tests are running.', { willResume: true });
    expect((await records(p)).finalize!.status).toBe('running');
    getDb()
      .prepare('INSERT INTO qa_readiness_waiters (session_id, check_id) VALUES (?, ?)')
      .run(run.id, 'check');
    await endTurn(run, 'The check is running.');
    expect((await records(p)).finalize!.status).toBe('running');
  });
});

describe('a dev server setup', () => {
  const apply = (p: Made, run: Run, body: object) =>
    request
      .post(`/api/projects/${p.id}/dev-server/setup-apply`)
      .set('x-api-key', createApiKey(owner.id, `spawn:${run.id}`).token)
      .send(body);

  it('is complete with a ready preview, without a commit when none was needed', async () => {
    const p = await makeProject();
    const run = await started(p, 'dev_server');
    await apply(p, run, { devServer: DEV_SERVER }).expect(200);
    // A preview of the previous config proves nothing about this one.
    expect(stopPreview).toHaveBeenCalledWith(run.id);
    previewStatus = 'ready';
    await endTurn(run, complete('dev_server'));
    expect((await records(p)).dev_server).toMatchObject({
      status: 'complete',
      finalize: { status: 'not_needed' },
    });
    expect(p.project.prEnv!.devServer).toMatchObject({ startCommand: 'npm run dev' });
    // The run is over, and with it the leave to change commands.
    await apply(p, run, { devServer: { ...DEV_SERVER, startCommand: 'npm start' } }).expect(403);
  });

  it('is not complete while a file the preview may need is not committed', async () => {
    const p = await makeProject();
    const run = await started(p, 'dev_server');
    await apply(p, run, { devServer: DEV_SERVER }).expect(200);
    previewStatus = 'ready';
    writeFileSync(path.join(run.tree, 'vite.config.js'), 'export default {}');
    await endTurn(run, complete('dev_server'));
    const record = (await records(p)).dev_server!;
    expect(record).toMatchObject({ status: 'stopped', reason: 'not_verified' });
    expect(record.detail).toContain('?? vite.config.js');
    expect(p.project.prEnv?.devServer).toBeUndefined();
  });

  it('puts the config back when it stops', async () => {
    const saved = { startCommand: 'make serve', portMap: [], env: { A: '1' } };
    for (const devServer of [undefined, saved]) {
      const p = await makeProject(devServer ? { devServer } : {});
      const before = JSON.stringify(p.project.prEnv ?? null);
      const run = await started(p, 'dev_server');
      await apply(p, run, { devServer: DEV_SERVER }).expect(200);
      await apply(p, run, { devServer: { ...DEV_SERVER, buildCommand: 'npm ci' } }).expect(200);
      previewStatus = 'failed';
      await endTurn(run, complete('dev_server'));
      expect((await records(p)).dev_server).toMatchObject({
        reason: 'not_verified',
        detail: 'The preview of this session is failed, not ready.',
      });
      expect(JSON.stringify(p.project.prEnv ?? null)).toBe(before);
    }
  });

  it('is known by its key alone when the call names no session', async () => {
    const p = await makeProject();
    const run = await started(p, 'dev_server');
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    try {
      await request
        .post(`/api/projects/${p.id}/dev-server/setup-apply`)
        .set('x-api-key', createApiKey(owner.id, 'my key').token)
        .send({ devServer: DEV_SERVER })
        .expect(200);
    } finally {
      vi.unstubAllEnvs();
    }
    await endTurn(run, 'Done.');
    expect(p.project.prEnv?.devServer).toBeUndefined();
  });

  it('puts it back when Finalize fails later, unless a person changed it since', async () => {
    for (const changedByPerson of [false, true]) {
      const p = await makeProject();
      const run = await started(p, 'dev_server');
      await apply(p, run, { devServer: DEV_SERVER }).expect(200);
      commit(run.tree, { 'vite.config.js': 'export default {}' });
      previewStatus = 'ready';
      await endTurn(run, complete('dev_server'));
      finalizeRun(p, run, 'failed', { ended_at: Date.now() - SETUP_FINALIZE_RETRY_MS - 1000 });
      if (changedByPerson) {
        p.project.prEnv = { devServer: { startCommand: 'npm run mine' } } as never;
      }
      expect((await records(p)).dev_server!.reason).toBe('finalize_failed');
      expect(p.project.prEnv?.devServer?.startCommand).toBe(
        changedByPerson ? 'npm run mine' : undefined,
      );
    }
  });

  it('takes no secrets', async () => {
    const p = await makeProject();
    const run = await started(p, 'dev_server');
    const res = await apply(p, run, { devServer: DEV_SERVER, secrets: { env: 'A=b' } }).expect(409);
    expect(res.body).toMatchObject({ code: 'unattended_setup' });
    expect(p.project.prEnv).toBeUndefined();
    expect(listPreviewSecretKeys(p.id)).toEqual([]);
  });
});

describe('a QA setup', () => {
  async function passes(p: Made, run: Run, sha: string) {
    const org = currentDbHandle();
    const at = { repoPath: run.tree, branch: `s-${run.id}`, headSha: sha };
    const reading = await readFinalizeQaSetup(p.project, at, org);
    const now = Date.now();
    getDb()
      .prepare(
        `INSERT INTO qa_readiness_checks (id, project_id, session_id, branch, head_sha, status,
           level, checks, fingerprint, created_at, finished_at)
         VALUES (?, ?, ?, 'b', ?, 'finished', 'testable', '[]', ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        p.id,
        run.id,
        sha,
        await qaSetupFingerprint(p.project, reading, at, org),
        now,
        now,
      );
  }
  const accounts = (p: Made, run: Run) =>
    request
      .post(`/api/projects/${p.id}/qa-setup/accounts`)
      .set('x-api-key', createApiKey(owner.id, `spawn:${run.id}`).token)
      .send({
        accounts: [
          { label: 'Admin', username: 'qa@example.com', passwordSecret: 'QA_ADMIN_PASSWORD' },
        ],
      });

  it('asks for QA to be turned on once the proven commit is merged', async () => {
    const p = await makeProject({ devServer: DEV_SERVER });
    const run = await started(p, 'qa');
    await accounts(p, run).expect(200);
    const sha = commit(run.tree, { 'seed.sh': 'echo 1' });
    await passes(p, run, sha);
    await endTurn(run, complete('qa'));
    expect((await records(p)).qa).toMatchObject({ status: 'finalizing', commit: sha });
    expect(readQaSetupRow(p.id)).toMatchObject({
      status: 'waiting_for_merge',
      session_id: run.id,
      head_sha: sha,
      user_id: owner.id,
    });
    expect(listFinalizeQaAccounts(p.id)).toHaveLength(1);

    finalizeRun(p, run, 'failed', { ended_at: Date.now() - SETUP_FINALIZE_RETRY_MS - 1000 });
    expect((await records(p)).qa!.reason).toBe('finalize_failed');
    expect(readQaSetupRow(p.id)).toBeNull();
    expect(listFinalizeQaAccounts(p.id)).toEqual([]);
  });

  it('stops without proof, and removes the accounts and secrets it made', async () => {
    const p = await makeProject({ devServer: DEV_SERVER });
    const before = JSON.stringify(p.project.prEnv);
    const run = await started(p, 'qa');
    await accounts(p, run).expect(200);
    expect(listPreviewSecretKeys(p.id)).toEqual(['QA_ADMIN_PASSWORD']);
    expect(p.project.prEnv!.devServer!.secretKeys).toEqual(['QA_ADMIN_PASSWORD']);
    commit(run.tree, { 'seed.sh': 'echo 1' });
    await endTurn(run, complete('qa'));
    expect((await records(p)).qa).toMatchObject({ status: 'stopped', reason: 'not_verified' });
    expect(listPreviewSecretKeys(p.id)).toEqual([]);
    expect(listFinalizeQaAccounts(p.id)).toEqual([]);
    expect(JSON.stringify(p.project.prEnv)).toBe(before);
  });

  it('ends with its record, not with the route of the guided session', async () => {
    const p = await makeProject({ devServer: DEV_SERVER });
    const run = await started(p, 'qa');
    const res = await request
      .post(`/api/projects/${p.id}/qa-setup/complete`)
      .set(owner.headers)
      .send({ sessionId: run.id, notApplicable: 'No pages.' })
      .expect(409);
    expect(res.body.code).toBe('unattended_setup');
    expect(readQaSetupRow(p.id)).toBeNull();
  });
});

describe('a replay setup', () => {
  const RECORDER = readFileSync(
    path.join(import.meta.dirname, '../default-skills/rum-setup/references/replay-recorder.ts'),
    'utf8',
  );
  /** What the first message gives the agent. */
  const recording = () => {
    const message = chat.mock.calls.at(-1)![1].content as string;
    const found = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(message)![1]!);
    return found.recording as { endpoint: string; key: string; testHosts: string[] };
  };
  const files = ({ endpoint, key } = recording(), recorder = RECORDER) => ({
    'src/replay-recorder.ts': recorder,
    'src/main.tsx': `void startReplayRecorder({ record, endpoint: '${endpoint}', key: '${key}' });`,
  });

  it('goes through Finalize with the key and address the Hub gave it, and asks nothing', async () => {
    const p = await makeProject({ ci: CI });
    const run = await started(p, 'replay');
    expect(recording()).toEqual({
      endpoint: 'https://hub.example.com/api/replays',
      key: expect.stringMatching(/^rum_/),
      testHosts: expect.arrayContaining(['hub.example.com']),
    });
    expect(session(run)).toMatchObject({
      name: '[RUM Setup] Shop',
      dev_server_wizard_project_id: null,
    });
    const sha = commit(run.tree, files());
    const transcript = complete('replay');
    expect(transcript).not.toContain('agenthub:ask');
    await endTurn(run, transcript);
    expect((await records(p)).replay).toMatchObject({ status: 'finalizing', commit: sha });
    finalizeRun(p, run, 'pushed');
    expect((await records(p)).replay).toMatchObject({ status: 'complete', reason: null });
    // A later run leaves the key of a shipped recorder alone.
    await start(p, 'replay').expect(201);
    expect(listRumClients(p.id)).toHaveLength(2);
  });

  it('commits through the setup route, to its own session only', async () => {
    const p = await makeProject({ ci: CI });
    const run = await started(p, 'replay');
    const written = files();
    for (const [name, content] of Object.entries(written)) {
      mkdirSync(path.dirname(path.join(run.tree, name)), { recursive: true });
      writeFileSync(path.join(run.tree, name), content);
    }
    const apply = (session_id: string) =>
      request
        .post(`/api/projects/${p.id}/rum/setup-apply`)
        .set({ ...owner.headers, 'x-agent-hub-session-id': run.id })
        .send({ session_id, files: Object.keys(written) });
    expect((await apply('another').expect(409)).body.code).toBe('unattended_setup');
    await apply(run.id).expect(200);
    await endTurn(run, complete('replay'));
    expect((await records(p)).replay!.status).toBe('finalizing');
  });

  it('stops with a reason, and its key ends with the next run', async () => {
    const p = await makeProject({ ci: CI });
    const run = await started(p, 'replay');
    const { key } = recording();
    await endTurn(
      run,
      says({ kind: 'replay', outcome: 'stopped', reason: 'not_applicable', detail: 'An API.' }),
    );
    expect((await records(p)).replay).toMatchObject({
      status: 'stopped',
      reason: 'not_applicable',
    });
    await start(p, 'replay').expect(201);
    expect(listRumClients(p.id)).toHaveLength(1);
    await request.post('/api/replays').set('X-RUM-Token', key).send({}).expect(401);
  });

  it('ends when it asks a question', async () => {
    const p = await makeProject({ ci: CI });
    const run = await started(p, 'replay');
    commit(run.tree, files());
    await endTurn(run, complete('replay'), { asked: ['Which file?'] });
    expect((await records(p)).replay).toMatchObject({
      ...{ status: 'stopped', reason: 'asked_a_question', detail: 'Which file?' },
    });
  });

  it.each([
    ['no key', () => files({ ...recording(), key: 'rum_none' }), /No recording key/],
    [
      'another address',
      () => files({ ...recording(), endpoint: 'https://elsewhere.example.net/api/replays' }),
      /does not send recordings to https:\/\/hub\.example\.com/,
    ],
    [
      'readable text',
      () => files(recording(), RECORDER.replace("maskTextSelector: '*',", '')),
      /does not mask all text/,
    ],
  ])('does not take "complete" on trust with %s', async (_name, made, detail) => {
    const p = await makeProject({ ci: CI });
    const run = await started(p, 'replay');
    commit(run.tree, made());
    await endTurn(run, complete('replay'));
    expect((await records(p)).replay).toMatchObject({
      ...{ status: 'stopped', reason: 'not_verified', detail: expect.stringMatching(detail) },
    });
  });

  it('does not start where the browsers of visitors cannot reach the Hub', async () => {
    const p = await makeProject({ ci: CI });
    for (const url of [
      ...[null, 'http://hub.example.com', 'https://localhost:3051', 'https://10.0.0.4'],
      ...['https://hub', 'https://hub.internal', 'https://[::1]'],
    ]) {
      setPublicUrl(url);
      expect(recordingEndpoint()).toBeNull();
    }
    expect((await start(p, 'replay').expect(409)).body.code).toBe('replay_address_not_public');
    expect(sessionsOf(p)).toEqual([]);
    expect(listRumClients(p.id)).toEqual([]);
    setPublicUrl('https://example.com/hub/');
    expect(recordingEndpoint()).toBe('https://example.com/hub/api/replays');
  });

  it('is allowed in an install whose table is older than this kind', () => {
    const old = new Database(':memory:');
    old.exec(SETUP_RECORD_SCHEMA.replace(",'replay'", ''));
    const insert = (kind: string) =>
      old
        .prepare(
          `INSERT INTO setup_records (project_id, kind, session_id, agent_id, status, started_at)
           VALUES ('p', ?, 's', 'a', 'running', 1)`,
        )
        .run(kind);
    insert('qa');
    expect(() => insert('replay')).toThrow(/CHECK/);
    widenInListCheck(old, { table: 'setup_records', column: 'kind', values: SETUP_KINDS });
    insert('replay');
    expect(old.prepare('SELECT COUNT(*) FROM setup_records').pluck().get()).toBe(2);
  });
});

describe('runs nothing else ends', () => {
  const reasonAfter = async (p: Made) => (await records(p)).finalize!.reason;

  it('stops an idle session after a while, with the error of its last turn', async () => {
    const p = await makeProject();
    const run = await started(p, 'finalize');
    getStmts().updateSessionLastTurnError.run('API Error', run.id);
    await sweep({ isSessionBusy: () => true });
    await sweep();
    expect(await reasonAfter(p)).toBeNull();
    later(SETUP_IDLE_MS + 1000);
    await sweep();
    expect((await records(p)).finalize).toMatchObject({
      reason: 'session_failed',
      detail: 'API Error',
    });
  });

  it('stops a deleted session', async () => {
    const p = await makeProject();
    const run = await started(p, 'finalize');
    getDb().prepare(`UPDATE sessions SET deleted_at = datetime('now') WHERE id = ?`).run(run.id);
    await sweep();
    expect(await reasonAfter(p)).toBe('session_ended');
  });

  it('stops and cancels a session that takes too long', async () => {
    const p = await makeProject();
    const run = await started(p, 'finalize');
    const cancel = vi.fn();
    later(SETUP_MAX_RUN_MS + 1000);
    await sweepUnattendedSetups(
      { isSessionBusy: () => true, willResume: () => false },
      { ...deps, handleCancel: cancel },
    );
    expect(await reasonAfter(p)).toBe('timed_out');
    expect(cancel).toHaveBeenCalledWith(run.id);
  });

  it('counts no time the Hub was down', async () => {
    const p = await makeProject();
    const run = await started(p, 'finalize');
    const q = await makeProject();
    const accepted = await started(q, 'finalize');
    commit(accepted.tree, { '.agent-hub/ci.yaml': CI });
    await endTurn(accepted, complete('finalize'));
    later(SETUP_MAX_RUN_MS + 1000);
    initUnattendedSetups(deps);
    await sweep({ isSessionBusy: (id) => id === run.id });
    expect(await reasonAfter(p)).toBeNull();
    expect((await records(q)).finalize).toMatchObject({ status: 'finalizing', reason: null });
    vi.setSystemTime(Date.now() + SETUP_FINALIZE_START_MS + 1000);
    expect(await reasonAfter(q)).toBe('finalize_not_started');
    vi.setSystemTime(Date.now() + SETUP_MAX_RUN_MS);
    await sweep({ isSessionBusy: (id) => id === run.id });
    expect(await reasonAfter(p)).toBe('timed_out');
  });

  it('wakes a session whose background command ended too late to do so', async () => {
    const p = await makeProject();
    const run = await started(p, 'finalize');
    chat.mockClear();
    await sweep({ hasUnreadResults: (id) => id === run.id });
    expect(chat).toHaveBeenCalledWith(null, expect.objectContaining({ sessionId: run.id }));
    expect(await reasonAfter(p)).toBeNull();
  });
});
