/**
 * The guided QA setup session: who may start and end it, test accounts whose
 * passwords stay out of every answer, completion that is refused without proof,
 * and turning QA on once the work has merged.
 *
 * Readiness results are written as rows. The check of the default branch that
 * `settleQaTurnOn` starts is replaced, so nothing boots.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import './setup.js';

const checks = vi.hoisted(() => ({ start: vi.fn(), done: [] as Array<() => void> }));
vi.mock('../qa-readiness.js', async (original) => ({
  ...(await original<typeof import('../qa-readiness.js')>()),
  startQaReadinessCheck: checks.start,
  waitForQaReadinessCheck: () => new Promise<void>((resolve) => checks.done.push(resolve)),
}));

import type supertest from 'supertest';
import { getRequest } from './helpers.js';
import { createApiKey } from '../api-keys-store.js';
import { generateJwtSecret, saveAuthRecord } from '../auth-store.js';
import { currentDbHandle, getDb, getStmts, initDb } from '../db.js';
import { qaSetupFingerprint, readFinalizeQaSetup } from '../finalize/qa-setup.js';
import { signJwt } from '../jwt.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { addProjectMember } from '../project-members-store.js';
import { loadProjectEnvForSpawn } from '../preview/preview-secrets-store.js';
import { listQaEnvironments, loadQaProjectPasswords } from '../qa-environments.js';
import type { QaSetupDraft } from '../qa-setup-draft.js';
import {
  QA_TURN_ON_MAX_WAIT_DAYS,
  qaTurnOnProjectFor,
  readQaSetupRow,
  recordQaNotApplicable,
  settleQaTurnOn,
  type QaTurnOnDeps,
} from '../qa-setup-turn-on.js';
import { buildQaSetupKickoffPrompt } from '../routes/qa-setup-wizard.js';
import { submitSessionCredentialRequest } from '../session-credential-requests.js';
import { setSessionOwner } from '../session-ownership.js';
import { isSetupWizardSession } from '../setup-wizard-session.js';
import { routeSkillsFromMessage } from '../skill-router.js';
import type { Project } from '../types.js';
import { createUser } from '../users-store.js';

let request: supertest.Agent;
let adminId: string;
let userId: string;
let admin: Record<string, string>;
let user: Record<string, string>;

beforeAll(async () => {
  request = await getRequest();
  const secret = generateJwtSecret();
  saveAuthRecord({
    username: 'qs-owner',
    passwordHash: 'scrypt$ignored',
    jwtSecret: secret,
    role: 'Owner',
  });
  const person = (role: 'Admin' | 'User') => {
    const row = createUser({
      username: `qs-${role}-${randomUUID()}`,
      passwordHash: 'h',
      createdAt: '2026-01-01T00:00:00Z',
    });
    createMembership(row.id, getActiveOrgId(), role);
    const token = signJwt(row.username, secret, {
      expiresInSec: 3600,
      claims: { role, uid: row.id },
    });
    return { id: row.id, headers: { Authorization: `Bearer ${token}` } };
  };
  const a = person('Admin');
  adminId = a.id;
  admin = a.headers;
  const u = person('User');
  userId = u.id;
  user = u.headers;
}, 60_000);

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

const DEV_SERVER = { startCommand: 'npm run dev', seedCommand: 'sh seed.sh' };

async function makeProject(devServer: object | null = DEV_SERVER) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ah-qa-setup-'));
  git(cwd, 'init', '-q', '-b', 'main');
  commit(cwd, { 'package.json': '{"scripts":{"dev":"vite"}}', 'index.html': '' });
  const id = `qs-${randomUUID().slice(0, 8)}`;
  await request.post('/api/projects').set(admin).send({ id, name: 'Shop', cwd }).expect(201);
  await request
    .post('/api/agents')
    .set(admin)
    .send({ id: `${id}-dev`, projectId: id, name: 'Dev', engine: 'claude-code', role: 'dev' })
    .expect(201);
  if (devServer) {
    await request
      .patch(`/api/projects/${id}`)
      .set(admin)
      .send({ prEnv: { devServer } })
      .expect(200);
  }
  return { id, cwd };
}

/** The live project object, as the routes see it. */
const project = async (id: string): Promise<Project> =>
  (await request.get(`/api/projects/${id}`).set(admin).expect(200)).body;

/** A session with a worktree and one commit of its own. */
function setupSession(
  p: { id: string; cwd: string },
  files: Record<string, string> = { 'seed.sh': 'echo 1' },
) {
  const id = randomUUID();
  const tree = path.join(mkdtempSync(path.join(tmpdir(), 'ah-qa-setup-wt-')), 'tree');
  git(p.cwd, 'worktree', 'add', '-q', '-b', id, tree);
  const sha = commit(tree, files);
  getStmts().createSession.run(id, `${p.id}-dev`, '[QA Setup] Shop', 'claude-code', '', 1, 0, 1);
  getDb()
    .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
    .run(tree, id, id);
  setSessionOwner(id, adminId);
  return { id, tree, sha };
}

type Level = 'testable' | 'app_runs';
async function result(
  p: { id: string; cwd: string },
  at: { sha: string; session?: { id: string; tree: string }; level?: Level },
) {
  const org = currentDbHandle();
  const full = await project(p.id);
  const commitAt = { repoPath: at.session?.tree ?? p.cwd, branch: 'main', headSha: at.sha };
  const fingerprint = await qaSetupFingerprint(
    full,
    await readFinalizeQaSetup(full, commitAt, org),
    commitAt,
    org,
  );
  const failed = [
    { id: 'data', status: 'failed', detail: 'Without data: Orders.', nextStep: 'Seed orders.' },
  ];
  const id = randomUUID();
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO qa_readiness_checks (id, project_id, session_id, branch, head_sha, status, level,
         checks, fingerprint, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, 'finished', ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      p.id,
      at.session?.id ?? null,
      at.session?.id ?? 'main',
      at.sha,
      at.level ?? 'testable',
      JSON.stringify(at.level === 'app_runs' ? failed : []),
      fingerprint,
      now,
      now,
    );
  return id;
}

const base = (id: string) => `/api/projects/${id}/qa-setup`;
const complete = (id: string, body: object) =>
  request
    .post(`${base(id)}/complete`)
    .set(admin)
    .send(body);
const state = async (id: string) => (await request.get(base(id)).set(admin).expect(200)).body;

beforeEach(() => {
  checks.start.mockReset();
  checks.done.length = 0;
});

describe('starting', () => {
  it('needs an Admin for everything that changes or scans the project', async () => {
    for (const [method, route] of [
      ['get', '/draft'],
      ['post', '/wizard'],
      ['post', '/accounts'],
      ['post', '/complete'],
      ['delete', ''],
      ['put', '/link'],
    ] as const) {
      const res = await request[method](`${base('any-id')}${route}`)
        .set(user)
        .send({});
      expect(res.status, route).toBe(403);
    }
    await request
      .post(`${base('no-such-project')}/wizard`)
      .set(admin)
      .expect(404);
  });

  it('opens a worktree session of the dev agent, whose agent may save the dev server', async () => {
    const p = await makeProject(null);
    const res = await request
      .post(`${base(p.id)}/wizard`)
      .set(admin)
      .expect(201);
    expect(res.body).toMatchObject({
      agentId: `${p.id}-dev`,
      session: { use_worktree: 1, ask_mode: 0, name: '[QA Setup] Shop' },
      draft: { environment: { environment: null }, webInterface: { found: true }, qaMode: 'off' },
    });
    expect(res.body.draft.devServerScan.startCommandCandidates[0].command).toBe('npm run dev');
    expect(isSetupWizardSession(res.body.session)).toBe(true);
    const key = createApiKey(adminId, `spawn:${res.body.sessionId}`).token;
    await request
      .post(`/api/projects/${p.id}/dev-server/setup-apply`)
      .set('x-api-key', key)
      .send({ devServer: DEV_SERVER })
      .expect(200);

    // One an agent started does not get that.
    const other = await makeProject(null);
    const agent = createApiKey(adminId, 'spawn:some-session').token;
    const byAgent = await request
      .post(`${base(other.id)}/wizard`)
      .set('x-api-key', agent)
      .expect(201);
    await request
      .post(`/api/projects/${other.id}/dev-server/setup-apply`)
      .set('x-api-key', createApiKey(adminId, `spawn:${byAgent.body.sessionId}`).token)
      .send({ devServer: DEV_SERVER })
      .expect(403);
  });

  it('loads the walkthrough, and the dev server one only when there is nothing to boot', () => {
    const skills = ['qa-setup', 'dev-server-setup'].map((id) => ({ id, name: id }));
    const loaded = (over: Partial<QaSetupDraft>) => {
      const draft = {
        devServerScan: null,
        readiness: { level: null, outOfDate: false, canTurnOn: false, gap: null },
        ...over,
      } as QaSetupDraft;
      const message = buildQaSetupKickoffPrompt({ id: 'p', name: 'P' }, draft);
      const ids = routeSkillsFromMessage({ message, skills } as never).map((m) => m.skillId);
      return { message, ids: ids.sort() };
    };
    expect(loaded({}).ids).toEqual(['qa-setup']);
    expect(loaded({}).message).not.toContain('already passes');
    expect(loaded({ devServerScan: {} as never }).ids).toEqual(['dev-server-setup', 'qa-setup']);
    const ready = { level: 'testable' as const, outOfDate: false, canTurnOn: true, gap: null };
    expect(loaded({ readiness: ready }).message).toContain('already passes');
  });
});

describe('the link in session timelines', () => {
  const link = async (id: string, headers = admin) =>
    (
      await request
        .get(`${base(id)}/link`)
        .set(headers)
        .expect(200)
    ).body;
  const hide = (id: string, hidden: unknown) =>
    request
      .put(`${base(id)}/link`)
      .set(admin)
      .send({ hidden });
  const mode = (id: string, value: string) =>
    request
      .patch(`/api/projects/${id}`)
      .set(admin)
      .send({ finalizeQa: { mode: value, overrideReadiness: true } })
      .expect(200);

  it('is offered while QA is on without a setup, to those who may start it', async () => {
    const p = await makeProject(null);
    addProjectMember(p.id, userId, null);
    expect(await link(p.id)).toEqual({ mayStart: true, hidden: false, offered: false });
    await mode(p.id, 'advisory');
    expect((await link(p.id)).offered).toBe(true);
    expect(await link(p.id, user)).toEqual({ mayStart: false, hidden: false, offered: false });
    await mode(p.id, 'off');
    expect((await link(p.id)).offered).toBe(false);
  });

  it('is gone once the setup is complete', async () => {
    const p = await makeProject();
    await mode(p.id, 'advisory');
    // The project has a dev server, and may still lack its QA agent.
    await request.post(`/api/projects/${p.id}/qa/agent`).set(admin).expect(200);
    await request
      .patch(`/api/projects/${p.id}`)
      .set(admin)
      .send({ browserToolsDefaultEnabled: true })
      .expect(200);
    expect((await link(p.id)).offered).toBe(false);
  });

  it('can be hidden for the project and shown again', async () => {
    const p = await makeProject(null);
    await mode(p.id, 'advisory');
    await hide(p.id, 'yes').expect(400);
    expect((await hide(p.id, true).expect(200)).body).toMatchObject({
      hidden: true,
      offered: false,
    });
    expect((await project(p.id)).qaSetupLinkHidden).toBe(true);
    // Other settings leave it alone.
    await mode(p.id, 'required');
    expect((await link(p.id)).hidden).toBe(true);
    expect((await hide(p.id, false).expect(200)).body).toMatchObject({
      hidden: false,
      offered: true,
    });
  });

  it('is not offered where QA is recorded as not applying', async () => {
    const p = await makeProject(null);
    await mode(p.id, 'advisory');
    recordQaNotApplicable(
      { broadcast: () => {} },
      { projectId: p.id, reason: 'It is a library.', sessionId: null, userId: null },
    );
    expect((await link(p.id)).offered).toBe(false);
  });
});

describe('test accounts', () => {
  const save = (id: string, accounts: object[], headers = admin) =>
    request
      .post(`${base(id)}/accounts`)
      .set(headers)
      .send({ accounts });

  it('generates a password for the login and the seed, and never returns it', async () => {
    const p = await makeProject();
    const accounts = [
      { label: 'Admin', username: 'qa-admin', passwordSecret: 'QA_ADMIN_PASSWORD' },
      { label: 'Viewer', username: 'viewer', password: 'dev-only' },
    ];
    const res = await save(p.id, accounts).expect(200);
    const generated = loadProjectEnvForSpawn(p.id).QA_ADMIN_PASSWORD!;
    expect(generated).toMatch(/^Qa1-.{24}$/);
    expect(loadQaProjectPasswords(p.id).sort()).toEqual([generated, 'dev-only'].sort());
    expect(res.text).not.toContain(generated);
    expect(res.body).toMatchObject({
      accounts: [
        { label: 'Admin', hasPassword: true },
        { label: 'Viewer', hasPassword: true },
      ],
      secretNames: ['QA_ADMIN_PASSWORD'],
      devServerSecretKeys: ['QA_ADMIN_PASSWORD'],
    });

    // Saving again changes nothing, so a readiness result stays valid.
    const [before] = listQaEnvironments(p.id, 'finalize');
    const raw = () => getDb().prepare('SELECT accounts FROM qa_environments').all();
    const stored = raw();
    await save(p.id, accounts).expect(200);
    expect(raw()).toEqual(stored);
    // Another role is added next to the ones that are there.
    await save(p.id, [
      { label: 'Clerk', username: 'clerk', passwordSecret: 'QA_CLERK_PASSWORD' },
    ]).expect(200);
    const [after] = listQaEnvironments(p.id, 'finalize');
    expect(after!.accounts.slice(0, 2)).toEqual(before!.accounts);
    expect(after!.accounts).toHaveLength(3);
    expect((await project(p.id)).prEnv!.devServer).toMatchObject({
      ...DEV_SERVER,
      secretKeys: ['QA_ADMIN_PASSWORD', 'QA_CLERK_PASSWORD'],
    });
  });

  it('takes a password from the secure card of the calling session', async () => {
    const p = await makeProject();
    const s = setupSession(p);
    submitSessionCredentialRequest({
      sessionId: s.id,
      requestId: 'login',
      service: 'Shop',
      purpose: 'x',
      fields: [{ key: 'password', label: 'Password', type: 'password' }],
      values: { password: 'typed-by-a-person' },
    });
    const account = (requestId: string) => ({
      label: 'Admin',
      username: 'a',
      passwordFrom: { requestId, field: 'password' },
    });
    const headers = { ...admin, 'X-Agent-Hub-Session-Id': s.id };
    const missing = await save(p.id, [account('other')], headers).expect(409);
    expect(missing.body.code).toBe('no_credential');
    const res = await save(p.id, [account('login')], headers).expect(200);
    expect(res.text).not.toContain('typed-by-a-person');
    expect(loadQaProjectPasswords(p.id)).toEqual(['typed-by-a-person']);
  });

  it('refuses other secrets, unclear passwords, and agents that may not change commands', async () => {
    const p = await makeProject();
    for (const account of [
      { label: 'A', username: 'a' },
      { label: 'A', username: 'a', passwordSecret: 'STRIPE_KEY' },
      { label: 'A', username: 'a', password: 'x', passwordFrom: { requestId: 'r', field: 'f' } },
    ]) {
      await save(p.id, [account]).expect(400);
    }
    const agent = { 'x-api-key': createApiKey(adminId, 'spawn:unrelated').token };
    const secret = [{ label: 'A', username: 'a', passwordSecret: 'QA_A' }];
    // Its session is not one of this project.
    await save(p.id, secret, agent).expect(404);
    const personal = { 'x-api-key': createApiKey(adminId, 'mine').token };
    const res = await save(p.id, secret, personal).expect(403);
    expect(res.body.code).toBe('dev_server_command_requires_person');
    expect(listQaEnvironments(p.id, 'finalize')).toEqual([]);
  });
});

describe('completing', () => {
  it('is refused until the check passed at this commit with these settings', async () => {
    const p = await makeProject();
    const s = setupSession(p);
    const refused = async (text: RegExp) => {
      const res = await complete(p.id, { sessionId: s.id, turnOn: true }).expect(409);
      expect(res.body.code).toBe('qa_not_ready');
      expect(res.body.error).toMatch(text);
      expect(readQaSetupRow(p.id)).toBeNull();
    };
    await refused(/Run the readiness check/);
    await result(p, { sha: s.sha, session: s, level: 'app_runs' });
    await refused(/Without data: Orders.*Seed orders/);
    await result(p, { sha: s.sha, session: s });
    await request
      .patch(`/api/projects/${p.id}`)
      .set(admin)
      .send({ prEnv: { devServer: { ...DEV_SERVER, seedCommand: 'true' } } })
      .expect(200);
    await refused(/settings changed since/);
    await result(p, { sha: s.sha, session: s });
    commit(s.tree, { 'app.js': '1' });
    await refused(/commit or the settings changed since/);
    await complete(p.id, { sessionId: 'nope', turnOn: true }).expect(404);
    await complete(p.id, { turnOn: true }).expect(400);
  });

  it('leaves QA off when the person declines, and ends the leave to set commands', async () => {
    const p = await makeProject();
    const s = setupSession(p);
    getStmts().setSessionDevServerWizardProject!.run(p.id, s.id);
    await result(p, { sha: s.sha, session: s });
    const res = await complete(p.id, { sessionId: s.id, turnOn: false }).expect(200);
    expect(res.body.outcome).toBe('off');
    expect(await state(p.id)).toEqual({ notApplicable: null, turnOn: null });
    const row = getStmts().getSession.get(s.id) as { dev_server_wizard_project_id: string | null };
    expect(row.dev_server_wizard_project_id).toBeNull();
  });

  it('turns QA on at once when the project passes already and nothing was changed', async () => {
    const p = await makeProject();
    const s = setupSession(p);
    git(s.tree, 'reset', '-q', '--hard', 'main');
    await result(p, { sha: git(p.cwd, 'rev-parse', 'main') });
    const res = await complete(p.id, { sessionId: s.id, turnOn: true }).expect(200);
    expect(res.body.outcome).toBe('on');
    expect((await project(p.id)).finalizeQa).toEqual({ mode: 'advisory' });
  });

  it('records that QA does not apply, stops offering it, and lets a person undo that', async () => {
    const p = await makeProject(null);
    const s = setupSession(p);
    const res = await complete(p.id, {
      sessionId: s.id,
      notApplicable: 'It is a library.',
    }).expect(200);
    expect(res.body.outcome).toBe('not_applicable');
    expect((await state(p.id)).notApplicable.reason).toBe('It is a library.');
    const again = await request
      .post(`${base(p.id)}/wizard`)
      .set(admin)
      .expect(409);
    expect(again.body).toMatchObject({ code: 'qa_not_applicable' });
    expect(again.body.error).toContain('It is a library.');
    // Saving "off" says the same, so it stays.
    await request
      .patch(`/api/projects/${p.id}`)
      .set(admin)
      .send({ finalizeQa: { mode: 'off' } })
      .expect(200);
    expect((await state(p.id)).notApplicable).not.toBeNull();
    await request.delete(base(p.id)).set(admin).expect(200);
    await request
      .post(`${base(p.id)}/wizard`)
      .set(admin)
      .expect(201);
  });
});

describe('turning QA on after the merge', () => {
  const broadcast = vi.fn();
  let live: Project;
  let deps: QaTurnOnDeps;
  const settle = () => settleQaTurnOn(deps, live.id);
  const notices = () =>
    broadcast.mock.calls.map(([d]) => d).filter((d) => d.type === 'qa_turn_on_result');

  /** A project whose setup session was completed with a yes, not merged yet. */
  async function agreed(files?: Record<string, string>) {
    const p = await makeProject();
    const s = setupSession(p, files);
    await result(p, { sha: s.sha, session: s });
    const res = await complete(p.id, { sessionId: s.id, turnOn: true }).expect(200);
    expect(res.body).toMatchObject({ outcome: 'waiting_for_merge' });
    expect(res.body.message).toContain('are merged');
    broadcast.mockReset();
    live = await project(p.id);
    deps = {
      findProject: (id: string) => (id === live.id ? live : null),
      saveProjects: vi.fn(),
      broadcast,
      config: {},
    } as unknown as QaTurnOnDeps;
    return { p, s };
  }
  /** What a check of the default branch that `settle` starts comes to, with the setup as it is now. */
  async function defaultBranchCheck(p: { id: string; cwd: string }, status: string, level?: Level) {
    const org = currentDbHandle();
    const tip = { repoPath: p.cwd, branch: 'main', headSha: git(p.cwd, 'rev-parse', 'main') };
    const fingerprint = await qaSetupFingerprint(
      live,
      await readFinalizeQaSetup(live, tip, org),
      tip,
      org,
    );
    checks.start.mockImplementation((_deps, args) => {
      const id = randomUUID();
      const finished = status === 'finished';
      getDb()
        .prepare(
          `INSERT INTO qa_readiness_checks (id, project_id, head_sha, status, level, checks, error,
             error_code, fingerprint, created_at, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'x', ?, ?, ?)`,
        )
        .run(
          ...[id, p.id, args.commit.headSha, status, finished ? level : null],
          finished && level === 'app_runs'
            ? '[{"id":"boot","status":"failed","detail":"It crashed.","nextStep":"Fix it."}]'
            : '[]',
          ...[status === 'could_not_check' ? 'No machine.' : null, fingerprint],
          ...[Date.now(), Date.now() + 1],
        );
      return { check: { id }, joined: false };
    });
  }
  const isOff = () => expect(live.finalizeQa?.mode ?? 'off').toBe('off');

  it('waits while nothing merged, then turns on with the result of the session', async () => {
    const { p, s } = await agreed();
    await settle();
    isOff();
    expect((await state(p.id)).turnOn).toMatchObject({
      status: 'waiting_for_merge',
      sessionId: s.id,
      sessionName: '[QA Setup] Shop',
    });
    git(p.cwd, 'merge', '-q', '--no-edit', s.id);
    await settle();
    expect(live.finalizeQa).toEqual({ mode: 'advisory' });
    expect(deps.saveProjects).toHaveBeenCalled();
    expect(checks.start).not.toHaveBeenCalled();
    expect((await state(p.id)).turnOn).toBeNull();
    expect(notices()).toEqual([
      expect.objectContaining({ title: 'QA is on for Shop', notifyUserIds: [adminId] }),
    ]);
  });

  it('checks the default branch itself when the result does not count there', async () => {
    const { p, s } = await agreed();
    git(p.cwd, 'merge', '-q', '--no-edit', s.id);
    commit(p.cwd, { 'seed.sh': 'echo changed' });
    await defaultBranchCheck(p, 'finished', 'testable');
    await settle();
    isOff();
    expect((await state(p.id)).turnOn.status).toBe('checking');
    checks.done.splice(0).forEach((end) => end());
    await vi.waitFor(() => expect(live.finalizeQa).toEqual({ mode: 'advisory' }));
  });

  it('waits for the merge although the project passes already', async () => {
    // Leaves the setup as it is, so the project's own result stays current.
    const { p, s } = await agreed({ '.agent-hub/features.yaml': 'version: 1' });
    await result(p, { sha: git(p.cwd, 'rev-parse', 'main') });
    await settle();
    isOff();
    expect((await state(p.id)).turnOn.status).toBe('waiting_for_merge');
    git(p.cwd, 'merge', '-q', '--no-edit', s.id);
    await settle();
    expect(live.finalizeQa).toEqual({ mode: 'advisory' });
  });

  it.each(['testable', 'app_runs'] as const)(
    'checks again when the setup changed while a check ran that came to %s',
    async (level) => {
      const { p, s } = await agreed();
      git(p.cwd, 'merge', '-q', '--no-edit', s.id);
      commit(p.cwd, { 'seed.sh': 'echo changed' });
      await defaultBranchCheck(p, 'finished', level);
      await settle();
      live.prEnv!.devServer = { ...live.prEnv!.devServer!, seedCommand: 'sh other.sh' };
      await defaultBranchCheck(p, 'finished', 'testable');
      await settle();
      isOff();
      expect(checks.start).toHaveBeenCalledTimes(2);
      expect((await state(p.id)).turnOn.status).toBe('checking');
      await settle();
      expect(live.finalizeQa).toEqual({ mode: 'advisory' });
    },
  );

  describe('while another organization is active', () => {
    /** A second org that has a project with the same id. */
    function otherOrg() {
      const home = path.dirname(getDb().name);
      const org = currentDbHandle();
      const theirs = { ...live, finalizeQa: undefined } as Project;
      deps.findProject = () => (getDb() === org.db ? live : theirs);
      const savedIn: string[] = [];
      deps.saveProjects = () => void savedIn.push(getDb().name);
      const away = mkdtempSync(path.join(tmpdir(), 'ah-qa-setup-org-'));
      return {
        enter: () => initDb(away),
        // Switching back loads the org's projects anew.
        leave: () => {
          initDb(home);
          live = { ...live };
        },
        untouched: () => {
          expect(theirs.finalizeQa).toBeUndefined();
          expect(savedIn).toEqual([]);
          expect(notices()).toEqual([]);
          isOff();
        },
        savedIn,
        home: org.db.name,
        row: () => org.db.prepare('SELECT status FROM qa_setup WHERE project_id = ?').get(live.id),
      };
    }

    it('decides nothing when the switch comes while it settles, and goes on after it', async () => {
      const { p, s } = await agreed();
      git(p.cwd, 'merge', '-q', '--no-edit', s.id);
      commit(p.cwd, { 'seed.sh': 'echo changed' });
      await defaultBranchCheck(p, 'finished', 'testable');
      const other = otherOrg();
      try {
        const settled = settle();
        await Promise.resolve();
        other.enter();
        await settled;
        await settle();
        other.untouched();
        // One started now would not be recorded with the turn-on it is for.
        expect(checks.start).not.toHaveBeenCalled();
        expect(other.row()).toEqual({ status: 'waiting_for_merge' });
      } finally {
        other.leave();
      }
      await settle();
      expect(other.row()).toEqual({ status: 'checking' });
      await settle();
      expect(live.finalizeQa).toEqual({ mode: 'advisory' });
      expect(other.savedIn).toEqual([other.home]);
      expect(notices()).toHaveLength(1);
    });

    it('changes the project as it is after a switch away and back', async () => {
      const { p, s } = await agreed();
      git(p.cwd, 'merge', '-q', '--no-edit', s.id);
      const other = otherOrg();
      const settled = settle();
      await Promise.resolve();
      other.enter();
      other.leave();
      await settled;
      expect(live.finalizeQa).toEqual({ mode: 'advisory' });
    });

    it('keeps the result of a check that ends then', async () => {
      const { p, s } = await agreed();
      git(p.cwd, 'merge', '-q', '--no-edit', s.id);
      commit(p.cwd, { 'seed.sh': 'echo changed' });
      await defaultBranchCheck(p, 'finished', 'testable');
      await settle();
      const other = otherOrg();
      try {
        other.enter();
        checks.done.splice(0).forEach((end) => end());
        await new Promise((resolve) => setTimeout(resolve, 50));
        other.untouched();
        expect(other.row()).toEqual({ status: 'checking' });
      } finally {
        other.leave();
      }
      await settle();
      expect(live.finalizeQa).toEqual({ mode: 'advisory' });
    });
  });

  it('says so when that check fails, and stops', async () => {
    const { p, s } = await agreed();
    git(p.cwd, 'merge', '-q', '--no-edit', s.id);
    commit(p.cwd, { 'seed.sh': 'exit 1' });
    await defaultBranchCheck(p, 'finished', 'app_runs');
    await settle();
    await settle();
    await settle();
    isOff();
    expect(checks.start).toHaveBeenCalledTimes(1);
    expect((await state(p.id)).turnOn).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('It crashed. Next step: Fix it.'),
    });
    expect(notices()).toHaveLength(1);
    expect(notices()[0].title).toBe('QA was not turned on for Shop');
  });

  it('tries again when the machines let the check down, but not forever', async () => {
    const { p, s } = await agreed();
    git(p.cwd, 'merge', '-q', '--no-edit', s.id);
    commit(p.cwd, { 'seed.sh': 'x' });
    await defaultBranchCheck(p, 'could_not_check');
    for (let i = 0; i < 6; i++) await settle();
    expect(checks.start).toHaveBeenCalledTimes(3);
    expect((await state(p.id)).turnOn).toMatchObject({
      status: 'failed',
      message: 'The default branch could not be checked. No machine.',
    });
  });

  it('gives up on work that is never merged', async () => {
    const { p } = await agreed();
    getDb()
      .prepare('UPDATE qa_setup SET created_at = created_at - ? WHERE project_id = ?')
      .run((QA_TURN_ON_MAX_WAIT_DAYS + 1) * 86_400_000, p.id);
    await settle();
    expect((await state(p.id)).turnOn.message).toMatch(/not merged within 14 days/);

    const closed = await agreed();
    live = { ...live, gitHost: 'agenthub' } as Project;
    getStmts().deleteSession.run(closed.s.id);
    await settle();
    expect((await state(closed.p.id)).turnOn.message).toMatch(/closed before/);
  });

  it('gives way to a person who chooses a mode, or cancels', async () => {
    const { p, s } = await agreed();
    await request
      .patch(`/api/projects/${p.id}`)
      .set(admin)
      .send({ finalizeQa: { mode: 'off' } })
      .expect(200);
    expect(readQaSetupRow(p.id)).toBeNull();
    git(p.cwd, 'merge', '-q', '--no-edit', s.id);
    await settle();
    isOff();
    expect(notices()).toEqual([]);
  });

  it('looks again when something merged', () => {
    expect(qaTurnOnProjectFor({ type: 'webhook_pr_merged', projectId: 'p' })).toBe('p');
    const native = { type: 'native_pr_update', projectId: 'p' };
    expect(qaTurnOnProjectFor({ ...native, action: 'merged' })).toBe('p');
    expect(qaTurnOnProjectFor({ ...native, action: 'opened' })).toBeNull();
  });
});
