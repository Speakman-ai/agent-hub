/**
 * Which new projects are offered QA setup, when, and that the offer never comes
 * back once it was taken or dismissed.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import './setup.js';

const orgs = vi.hoisted(() => ({ open: null as null | (() => unknown[]) }));
vi.mock('../org-databases.js', async (original) => {
  const real = await original<typeof import('../org-databases.js')>();
  return { ...real, openOrgDatabases: () => orgs.open?.() ?? real.openOrgDatabases() };
});

import type supertest from 'supertest';
import { getRequest } from './helpers.js';
import { generateJwtSecret, saveAuthRecord } from '../auth-store.js';
import { currentDbHandle, getDb, getStmts, initDb } from '../db.js';
import { recordGithubPrMerge } from '../github-pr-merges.js';
import { signJwt } from '../jwt.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { findAgent, findProject } from '../project-model.js';
import { stubExecutor } from '../provisioning/orchestrator.js';
import { observeBroadcastForQaSetupOffer } from '../qa-setup-offer.js';
import { readQaSetupOfferRow, trackQaSetupOffer } from '../qa-setup-offer-store.js';
import { recordQaNotApplicable } from '../qa-setup-turn-on.js';
import {
  resetProvisioningExecutorFactory,
  setProvisioningExecutorFactory,
} from '../routes/provisioning.js';
import { createUser } from '../users-store.js';

let request: supertest.Agent;
let admin: Record<string, string>;
let user: Record<string, string>;

beforeAll(async () => {
  request = await getRequest();
  const secret = generateJwtSecret();
  saveAuthRecord({
    username: 'qo-owner',
    passwordHash: 'scrypt$ignored',
    jwtSecret: secret,
    role: 'Owner',
  });
  const person = (role: 'Admin' | 'User') => {
    const row = createUser({
      username: `qo-${role}-${randomUUID()}`,
      passwordHash: 'h',
      createdAt: '2026-01-01T00:00:00Z',
    });
    createMembership(row.id, getActiveOrgId(), role);
    const token = signJwt(row.username, secret, {
      expiresInSec: 3600,
      claims: { role, uid: row.id },
    });
    return { Authorization: `Bearer ${token}` };
  };
  admin = person('Admin');
  user = person('User');
}, 60_000);

const WEB = { 'package.json': '{"dependencies":{"react-dom":"18"}}', 'index.html': '' };
const LIBRARY = { 'package.json': '{}', 'index.js': '' };
const EMPTY = { 'README.md': '# Later' };

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd });

function commit(cwd: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(cwd, name), content);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'c');
}

function repo(files: Record<string, string>): string {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ah-qa-offer-'));
  git(cwd, 'init', '-q', '-b', 'main');
  commit(cwd, files);
  return cwd;
}

async function importProject(files: Record<string, string>, over: object = {}) {
  const id = `qo-${randomUUID().slice(0, 8)}`;
  const cwd = repo(files);
  await request
    .post('/api/projects/onboard')
    .set(admin)
    .send({ project: { id, name: 'Shop', cwd, ...over }, agents: [{ id: `${id}-dev` }] })
    .expect(201);
  return { id, cwd };
}

const offer = async (id: string, as = admin) =>
  (await request.get(`/api/projects/${id}/qa-setup/offer`).set(as).expect(200)).body.offer;

const broadcast = vi.fn();
const deps = { broadcast, findAgent, config: {} as never };

/** A session of the project's dev agent whose worktree has these files. */
function sessionWith(p: { id: string; cwd: string }, files: Record<string, string>) {
  const id = randomUUID();
  const tree = path.join(mkdtempSync(path.join(tmpdir(), 'ah-qa-offer-wt-')), 'tree');
  git(p.cwd, 'worktree', 'add', '-q', '-b', id, tree);
  commit(tree, files);
  getStmts().createSession.run(id, `${p.id}-dev`, 'Build', 'claude-code', '', 1, 0, 1);
  getDb()
    .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
    .run(tree, id, id);
  return { id, tree };
}
async function previewReady(sessionId: string) {
  observeBroadcastForQaSetupOffer({ type: 'agenthub_preview', kind: 'preview', sessionId }, deps);
  await new Promise((resolve) => setTimeout(resolve, 150));
}

beforeEach(() => broadcast.mockReset());
afterEach(() => void vi.unstubAllEnvs());

describe('an imported project', () => {
  it('with a web interface is offered setup, to people who may start it', async () => {
    const p = await importProject(WEB);
    expect(readQaSetupOfferRow(p.id)?.status).toBe('added');
    expect(await offer(p.id, user)).toBeNull();
    expect(readQaSetupOfferRow(p.id)?.status).toBe('added');
    expect(await offer(p.id)).toBe('ready');
    expect(await offer(p.id)).toBe('ready');
    await request.delete(`/api/projects/${p.id}/qa-setup/offer`).set(user).expect(403);
  });

  it('is not offered it again after it was dismissed, or taken', async () => {
    const dismissed = await importProject(WEB);
    await offer(dismissed.id);
    await request.delete(`/api/projects/${dismissed.id}/qa-setup/offer`).set(admin).expect(200);
    expect(await offer(dismissed.id)).toBeNull();

    const taken = await importProject(WEB);
    await request.post(`/api/projects/${taken.id}/qa-setup/wizard`).set(admin).expect(201);
    expect(await offer(taken.id)).toBeNull();
    for (const p of [dismissed, taken]) {
      await previewReady(sessionWith(p, { 'app.js': '' }).id);
      expect(await offer(p.id)).toBeNull();
    }
  });

  it('without a web interface is never offered it', async () => {
    const p = await importProject(LIBRARY);
    expect(await offer(p.id)).toBeNull();
    expect(readQaSetupOfferRow(p.id)).toBeNull();
  });

  it('loses the offer when QA is turned on, or does not apply', async () => {
    const on = await importProject(WEB);
    await request
      .patch(`/api/projects/${on.id}`)
      .set(admin)
      .send({ finalizeQa: { mode: 'advisory', overrideReadiness: true } })
      .expect(200);
    await request
      .patch(`/api/projects/${on.id}`)
      .set(admin)
      .send({ finalizeQa: { mode: 'off' } })
      .expect(200);
    expect(await offer(on.id)).toBeNull();

    const no = await importProject(WEB);
    recordQaNotApplicable(deps, { projectId: no.id, reason: 'x', sessionId: null, userId: null });
    await request.delete(`/api/projects/${no.id}/qa-setup`).set(admin).expect(200);
    expect(await offer(no.id)).toBeNull();
  });

  it('that is not a repository is not offered it, since setup needs one', async () => {
    const id = `qo-${randomUUID().slice(0, 8)}`;
    const cwd = mkdtempSync(path.join(tmpdir(), 'ah-qa-offer-plain-'));
    writeFileSync(path.join(cwd, 'index.html'), '');
    await request
      .post('/api/projects/onboard')
      .set(admin)
      .send({ project: { id, cwd }, agents: [{ id: `${id}-dev` }] })
      .expect(201);
    expect(await offer(id)).toBeNull();
  });
});

describe('a project without an app', () => {
  it('is offered setup once its preview runs, and can start once the app is merged', async () => {
    const p = await importProject(EMPTY);
    expect(await offer(p.id)).toBeNull();
    const session = sessionWith(p, WEB);
    expect(await offer(p.id)).toBeNull();

    await previewReady(session.id);
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'qa_update', projectId: p.id, action: 'setup_updated' }),
    );
    expect(await offer(p.id)).toBe('after_merge');

    git(p.cwd, 'merge', '-q', session.id);
    broadcast.mockReset();
    observeBroadcastForQaSetupOffer({ type: 'webhook_pr_merged', projectId: p.id }, deps);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(await offer(p.id)).toBe('ready');
    // Once only.
    broadcast.mockReset();
    await previewReady(session.id);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('is not taken for merged because a scaffold is on the default branch', async () => {
    const SCAFFOLD = { 'package.json': '{"dependencies":{"express":"4"}}', 'server.js': '' };
    const p = await importProject(SCAFFOLD);
    expect(await offer(p.id)).toBeNull();
    const session = sessionWith(p, WEB);
    // What the preview showed counts, also while it is not committed.
    git(session.tree, 'reset', '-q', '--soft', 'main');
    await previewReady(session.id);
    expect(await offer(p.id)).toBe('after_merge');
    git(session.tree, 'commit', '-q', '-m', 'app');
    expect(await offer(p.id)).toBe('after_merge');
    git(p.cwd, 'merge', '-q', session.id);
    expect(await offer(p.id)).toBe('ready');
  });

  it('counts a recorded merge only when it came after the preview', async () => {
    const p = await importProject(EMPTY);
    await offer(p.id);
    const session = sessionWith(p, WEB);
    // A squash merge leaves the session's own commit off the default branch.
    const merged = (at: number) =>
      recordGithubPrMerge({
        projectId: p.id,
        prUrl: `https://github.com/a/b/pull/${at}`,
        headRef: session.id,
        mergedAt: at,
      });
    merged(Date.now() - 60_000);
    await previewReady(session.id);
    expect(await offer(p.id)).toBe('after_merge');
    merged(Date.now() + 1);
    expect(await offer(p.id)).toBe('ready');
  });

  it('follows the latest session while none has merged', async () => {
    const p = await importProject(EMPTY);
    await offer(p.id);
    await previewReady(sessionWith(p, WEB).id);
    const second = sessionWith(p, WEB);
    await previewReady(second.id);
    git(p.cwd, 'merge', '-q', second.id);
    // Unmerged work of a third one does not take it back.
    await previewReady(sessionWith(p, { 'more.js': '' }).id);
    expect(await offer(p.id)).toBe('ready');
  });

  it('may start as a repository without a commit', async () => {
    const id = `qo-${randomUUID().slice(0, 8)}`;
    const cwd = mkdtempSync(path.join(tmpdir(), 'ah-qa-offer-unborn-'));
    git(cwd, 'init', '-q', '-b', 'main');
    await request
      .post('/api/projects/onboard')
      .set(admin)
      .send({ project: { id, cwd }, agents: [{ id: `${id}-dev` }] })
      .expect(201);
    expect(await offer(id)).toBeNull();
    expect(readQaSetupOfferRow(id)?.status).toBe('waiting_for_app');

    const session = randomUUID();
    getStmts().createSession.run(session, `${id}-dev`, 'Build', 'claude-code', '', 0, 0, 1);
    for (const [name, content] of Object.entries(WEB)) writeFileSync(path.join(cwd, name), content);
    await previewReady(session);
    await vi.waitFor(() =>
      expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ action: 'setup_updated' })),
    );
    expect(await offer(id)).toBe('after_merge');
    commit(cwd, {});
    expect(await offer(id)).toBe('ready');
  });

  it.each([
    ['empty', true],
    ['without a commit', false],
  ])('counts a preview that was ready before anyone asked (%s)', async (_what, hasCommit) => {
    const p = await importProject(EMPTY);
    if (!hasCommit) git(p.cwd, 'update-ref', '-d', 'HEAD');
    const session = hasCommit ? sessionWith(p, WEB).id : randomUUID();
    if (!hasCommit) {
      getStmts().createSession.run(session, `${p.id}-dev`, 'B', 'claude-code', '', 0, 0, 1);
      writeFileSync(path.join(p.cwd, 'index.html'), '');
    }
    expect(readQaSetupOfferRow(p.id)?.status).toBe('added');
    await previewReady(session);
    await vi.waitFor(() =>
      expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ action: 'setup_updated' })),
    );
    expect(await offer(p.id)).toBe('after_merge');
  });

  it('keeps a preview that was ready while setup could not start', async () => {
    const p = await importProject(EMPTY);
    const session = sessionWith(p, WEB);
    const agent = findAgent(`${p.id}-dev`)!.agent;
    agent.active = false;
    await previewReady(session.id);
    expect(await offer(p.id)).toBeNull();
    agent.active = true;
    expect(await offer(p.id)).toBe('after_merge');
  });

  it('keeps a preview that was ready while another organization was active', async () => {
    const p = await importProject(EMPTY);
    const session = sessionWith(p, WEB);
    const home = currentDbHandle();
    try {
      initDb(mkdtempSync(path.join(tmpdir(), 'ah-qa-offer-org-')));
      orgs.open = () => [
        { orgId: 'other', handle: currentDbHandle(), error: null },
        { orgId: 'home', handle: home, error: null },
      ];
      await previewReady(session.id);
      expect(broadcast).not.toHaveBeenCalled();
    } finally {
      orgs.open = null;
      initDb(path.dirname(home.db.name));
    }
    expect(await offer(p.id)).toBe('after_merge');
  });

  it('notices pages that were added to a running preview', async () => {
    const p = await importProject(EMPTY);
    const session = sessionWith(p, { 'server.js': '' });
    await previewReady(session.id);
    expect(await offer(p.id)).toBeNull();
    commit(session.tree, WEB);
    expect(await offer(p.id)).toBe('after_merge');
  });

  it('waits on when what runs has no pages', async () => {
    const p = await importProject(EMPTY);
    await offer(p.id);
    await previewReady(
      sessionWith(p, { 'package.json': '{"dependencies":{"express":"4"}}', 'server.js': '' }).id,
    );
    expect(readQaSetupOfferRow(p.id)?.status).toBe('waiting_for_app');
    await previewReady(sessionWith(p, WEB).id);
    expect(await offer(p.id)).toBe('after_merge');
  });

  it('is tracked from the moment it is created from a description', async () => {
    setProvisioningExecutorFactory(() => stubExecutor);
    try {
      const res = await request
        .post('/api/projects/provision')
        .set(admin)
        .send({ description: 'A shop', name: `qo ${randomUUID().slice(0, 8)}` })
        .expect(201);
      expect(readQaSetupOfferRow(res.body.projectId)?.status).toBe('waiting_for_app');
      expect(await offer(res.body.projectId)).toBeNull();
    } finally {
      resetProvisioningExecutorFactory();
    }
  });
});

describe('projects that are left alone', () => {
  it('were there before, or are workflow projects', async () => {
    const p = await importProject(WEB);
    getDb().prepare('DELETE FROM qa_setup_offers WHERE project_id = ?').run(p.id);
    expect(await offer(p.id)).toBeNull();
    await previewReady(sessionWith(p, { 'app.js': '' }).id);
    expect(await offer(p.id)).toBeNull();

    const id = `qo-${randomUUID().slice(0, 8)}`;
    await request
      .post('/api/projects')
      .set(admin)
      .send({ id, name: 'Flow', mode: 'workflow' })
      .expect(201);
    expect(readQaSetupOfferRow(id)).toBeNull();
    mkdirSync(findProject(id)!.cwd!, { recursive: true });
    trackQaSetupOffer(id, 'added');
    expect(await offer(id)).toBeNull();
  });

  it('on the desktop app work in their folder, or have no Docker for the check', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    vi.stubEnv('FINALIZE_RUNNER_BACKEND', 'local');
    vi.stubEnv('AGENT_HUB_DISABLE_DOCKER_FEATURES', '0');
    const inPlace = await importProject(WEB);
    expect(findProject(inPlace.id)!.workInPlace).toBe(true);
    expect(await offer(inPlace.id)).toBeNull();
    const p = await importProject(WEB, { workInPlace: false });
    vi.stubEnv('AGENT_HUB_DISABLE_DOCKER_FEATURES', '1');
    expect(await offer(p.id)).toBeNull();
    // Kept: it can run once Docker is there.
    vi.stubEnv('AGENT_HUB_DISABLE_DOCKER_FEATURES', '0');
    expect(await offer(p.id)).toBe('ready');
  });

  it('that are deleted do not leave an offer to a new one with their id', async () => {
    const p = await importProject(WEB);
    await request.delete(`/api/projects/${p.id}`).set(admin).expect(204);
    expect(readQaSetupOfferRow(p.id)).toBeNull();
  });
});
