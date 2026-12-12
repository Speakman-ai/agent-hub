import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type supertest from 'supertest';
import { getRequest, createSession } from './helpers.js';
import { getDb } from '../db.js';
import { routeDeps } from '../index.js';
import { HostWorktreeIo } from '../session-env/worktree-io.js';
import { DesktopRunnerRegistry, desktopRunnerRegistry } from '../desktop-runner/registry.js';
import { sessionMoveInFlight, startMoveToMachine } from '../desktop-runner/session-move.js';
import type { Project, SessionRow } from '../types.js';
import { contentVersion } from '../session-code-files.js';

let request: supertest.Agent;
let repo: string;

beforeAll(async () => {
  request = await getRequest();
  repo = mkdtempSync(path.join(tmpdir(), 'code-files-routes-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
}, 60_000);

afterAll(() => rmSync(repo, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

async function worktreeSession() {
  const session = await createSession();
  getDb()
    .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
    .run(repo, 'main', session.id);
  vi.spyOn(routeDeps, 'getSessionWorktreeIo').mockResolvedValue(new HostWorktreeIo(repo));
  return session;
}

async function desktopSession() {
  const session = await createSession();
  getDb()
    .prepare(
      `UPDATE sessions SET runner_kind = 'desktop', runner_machine_id = 'mac-1',
         runner_machine_name = 'Mac', owner_user_id = 'user-1', worktree_path = ? WHERE id = ?`,
    )
    // A Hub path must never be read for a machine session, even if one is recorded.
    .run(repo, session.id);
  return session;
}

describe('browser editor routes on a Hub worktree', () => {
  it('leaves uncommitted edits out of ?scope=committed', async () => {
    const session = await worktreeSession();
    writeFileSync(path.join(repo, 'scratch.txt'), 'not committed\n');
    try {
      const all = await request.get(`/api/sessions/${session.id}/changes`).expect(200);
      expect(all.body.scope).toBe('all');
      expect(all.body.files.map((f: { path: string }) => f.path)).toContain('scratch.txt');
      const committed = await request
        .get(`/api/sessions/${session.id}/changes?scope=committed`)
        .expect(200);
      expect(committed.body.scope).toBe('committed');
      expect(committed.body.files).toEqual([]);
    } finally {
      rmSync(path.join(repo, 'scratch.txt'), { force: true });
    }
  });

  it('reads, saves with the read version, and announces the change', async () => {
    const session = await worktreeSession();
    const broadcast = vi.spyOn(routeDeps, 'broadcast');
    const read = await request.get(`/api/sessions/${session.id}/file?path=a.txt`).expect(200);
    expect(read.body).toMatchObject({ content: 'one\n', version: contentVersion('one\n') });

    const saved = await request
      .put(`/api/sessions/${session.id}/file`)
      .send({ path: 'a.txt', content: 'two\n', version: read.body.version })
      .expect(200);
    expect(saved.body.version).toBe(contentVersion('two\n'));
    expect(readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('two\n');
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'code_changed', sessionId: session.id }),
    );
  });

  it('refuses a stale version with 409 and keeps the newer file', async () => {
    const session = await worktreeSession();
    const read = await request.get(`/api/sessions/${session.id}/file?path=a.txt`).expect(200);
    writeFileSync(path.join(repo, 'a.txt'), 'agent wrote this\n');
    const res = await request
      .put(`/api/sessions/${session.id}/file`)
      .send({ path: 'a.txt', content: 'mine\n', version: read.body.version })
      .expect(409);
    expect(res.body).toMatchObject({
      error: 'stale_version',
      currentVersion: contentVersion('agent wrote this\n'),
    });
    expect(readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('agent wrote this\n');
  });

  it('refuses a save while the session has a running turn', async () => {
    const session = await worktreeSession();
    const id = session.id as string;
    const read = await request.get(`/api/sessions/${id}/file?path=a.txt`).expect(200);
    routeDeps.activeProcesses.set(id, {} as never);
    try {
      const res = await request
        .put(`/api/sessions/${id}/file`)
        .send({ path: 'a.txt', content: 'x\n', version: read.body.version })
        .expect(409);
      expect(res.body.error).toBe('agent_running');
    } finally {
      routeDeps.activeProcesses.delete(id);
    }
  });

  it('refuses a save while the session is moving to a computer', async () => {
    // Earlier tests leave edits behind; a move needs a clean checkout.
    execFileSync('git', ['checkout', '--', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['clean', '-fdq'], { cwd: repo, stdio: 'ignore' });
    const session = await worktreeSession();
    const id = session.id as string;
    const read = await request.get(`/api/sessions/${id}/file?path=a.txt`).expect(200);
    const registry = new DesktopRunnerRegistry();
    registry.register(
      {
        userId: 'user-1',
        machineId: 'mac-1',
        machineName: 'Mac',
        appVersion: '1',
        folders: [{ remoteProjectId: 'p-move', folderName: 'app' }],
        capabilities: ['session-adopt'],
      },
      { send: () => true, close: () => {} },
    );
    let finishFetch!: (ok: boolean) => void;
    const fetching = new Promise<boolean>((resolve) => {
      finishFetch = resolve;
    });
    const requestAdopt = vi
      .spyOn(registry, 'requestAdopt')
      .mockImplementation(async () =>
        (await fetching)
          ? { ok: true }
          : { ok: false, code: 'failed', message: 'stopped by the test' },
      );
    const started = startMoveToMachine(
      routeDeps,
      {
        project: {
          id: 'p-move',
          name: 'P',
          githubRepo: 'owner/repo',
          agents: [],
        } as unknown as Project,
        session: getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow,
        userId: 'user-1',
        machineId: 'mac-1',
        agentRole: null,
        workflowProject: false,
      },
      {
        registry,
        ownerOf: () => 'user-1',
        originFor: async () => ({
          where: 'test',
          defaultBranch: 'trunk',
          branchSha: async () => null,
          aheadBy: async () => 0,
        }),
        pushHubBranch: async () => {},
      },
    );
    expect(started).toMatchObject({ ok: true });
    try {
      await vi.waitFor(() => expect(requestAdopt).toHaveBeenCalled());
      const res = await request
        .put(`/api/sessions/${id}/file`)
        .send({ path: 'a.txt', content: 'mid-move\n', version: read.body.version })
        .expect(409);
      expect(res.body.error).toBe('session_moving');
      expect(readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('one\n');
    } finally {
      finishFetch(false);
      await vi.waitFor(() => expect(sessionMoveInFlight(id)).toBe(false));
    }
  });

  it('refuses a save while another session runs in the same folder', async () => {
    // Two sessions over one folder, as in-place sessions share their project folder.
    const editing = await worktreeSession();
    const other = await createSession();
    getDb().prepare('UPDATE sessions SET worktree_path = ? WHERE id = ?').run(repo, other.id);
    const id = editing.id as string;
    const read = await request.get(`/api/sessions/${id}/file?path=a.txt`).expect(200);
    routeDeps.activeProcesses.set(other.id as string, {} as never);
    try {
      const res = await request
        .put(`/api/sessions/${id}/file`)
        .send({ path: 'a.txt', content: 'x\n', version: read.body.version })
        .expect(409);
      expect(res.body.error).toBe('agent_running');
    } finally {
      routeDeps.activeProcesses.delete(other.id as string);
    }
  });

  it('rejects a body without a version', async () => {
    const session = await worktreeSession();
    await request
      .put(`/api/sessions/${session.id}/file`)
      .send({ path: 'a.txt', content: 'x' })
      .expect(400);
  });

  it('404s for a session with no worktree', async () => {
    const session = await createSession();
    await request.get(`/api/sessions/${session.id}/file?path=a.txt`).expect(404);
    await request.get(`/api/sessions/${session.id}/files`).expect(404);
  });
});

describe('browser Code view routes on a desktop-run session', () => {
  it('asks the machine that runs it, with the session target as base', async () => {
    const session = await desktopSession();
    getDb()
      .prepare(`UPDATE sessions SET pr_base_branch = 'release/2' WHERE id = ?`)
      .run(session.id);
    const ask = vi
      .spyOn(desktopRunnerRegistry, 'requestCodeFiles')
      .mockResolvedValue({ status: 200, body: { path: 'a.txt', version: 'sha256:v2', size: 4 } });
    const broadcast = vi.spyOn(routeDeps, 'broadcast');

    const res = await request
      .put(`/api/sessions/${session.id}/file`)
      .send({ path: 'a.txt', content: 'two\n', version: 'sha256:v1' })
      .expect(200);

    expect(res.body.version).toBe('sha256:v2');
    expect(ask).toHaveBeenCalledWith(
      'user-1',
      'mac-1',
      expect.objectContaining({
        sessionId: session.id,
        op: 'write',
        path: 'a.txt',
        content: 'two\n',
        version: 'sha256:v1',
        baseBranch: 'release/2',
      }),
    );
    // The Hub copy of the path was not touched.
    expect(readFileSync(path.join(repo, 'a.txt'), 'utf8')).not.toBe('two\n');
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'code_changed', sessionId: session.id }),
    );
  });

  it('asks the machine for committed work only with ?scope=committed', async () => {
    const session = await desktopSession();
    const ask = vi
      .spyOn(desktopRunnerRegistry, 'requestCodeFiles')
      .mockResolvedValue({ status: 200, body: { files: [], scope: 'committed' } });
    await request.get(`/api/sessions/${session.id}/changes?scope=committed`).expect(200);
    expect(ask).toHaveBeenCalledWith(
      'user-1',
      'mac-1',
      expect.objectContaining({ op: 'changes', committed: true }),
    );
    await request.get(`/api/sessions/${session.id}/changes?scope=everything`).expect(400);
  });

  it("passes the machine's stale-version refusal through", async () => {
    const session = await desktopSession();
    vi.spyOn(desktopRunnerRegistry, 'requestCodeFiles').mockResolvedValue({
      status: 409,
      body: { error: 'stale_version', message: 'changed', currentVersion: 'sha256:v3' },
    });
    const res = await request
      .put(`/api/sessions/${session.id}/file`)
      .send({ path: 'a.txt', content: 'two\n', version: 'sha256:v1' })
      .expect(409);
    expect(res.body.currentVersion).toBe('sha256:v3');
  });

  it('answers 503 with a reason when the machine is offline', async () => {
    const session = await desktopSession();
    const res = await request.get(`/api/sessions/${session.id}/changes`).expect(503);
    expect(res.body.error).toBe('machine_offline');
    expect(res.body.message).toMatch(/offline/);
  });
});
