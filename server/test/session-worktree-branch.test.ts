/**
 * Tests for `PUT /api/sessions/:sessionId/worktree-branch` — the session Branch
 * picker that positions a worktree on an existing remote branch.
 *
 * The endpoint is the general form of the resolve-PR head-branch mechanism, so
 * the guards matter: it must reject unsafe branch names, refuse to switch
 * over uncommitted changes or onto a branch another session holds, and refuse
 * sessions that don't use a worktree.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { vi } from 'vitest';
import type supertest from 'supertest';
import { getRequest, createProject, createAgent, createSession, createCard } from './helpers.js';
import { getDb } from '../db.js';
import { routeDeps } from '../index.js';
import {
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
} from '../session-worktree-lock.js';
import type { SessionWorktreeIo } from '../session-env/worktree-io.js';

const checkWorktreeChangesMock = vi.hoisted(() => vi.fn());
vi.mock('../auto-git.js', async () => {
  const actual = await vi.importActual<typeof import('../auto-git.js')>('../auto-git.js');
  checkWorktreeChangesMock.mockImplementation(actual.checkWorktreeChanges);
  return { ...actual, checkWorktreeChanges: checkWorktreeChangesMock };
});

let request: supertest.Agent;

interface SessionBody {
  id: string;
  worktree_checkout_branch?: string | null;
  worktree_path?: string | null;
  worktree_branch?: string | null;
}

async function freshWorktreeSession(): Promise<string> {
  const project = await createProject();
  const agent = await createAgent({ projectId: project.id as string });
  const session = (await createSession({
    agentId: agent.id as string,
  })) as unknown as SessionBody;
  return session.id;
}

beforeAll(async () => {
  request = await getRequest();
});

describe('PUT /api/sessions/:sessionId/worktree-branch', () => {
  it('records a chosen existing branch on a not-yet-provisioned worktree session', async () => {
    const sessionId = await freshWorktreeSession();

    const res = await request
      .put(`/api/sessions/${sessionId}/worktree-branch`)
      .send({ branch: 'feature/existing-work' })
      .expect(200);
    expect((res.body as SessionBody).worktree_checkout_branch).toBe('feature/existing-work');

    // Persisted, so a later GET reflects the choice.
    const detail = await request.get(`/api/sessions/${sessionId}`).expect(200);
    expect((detail.body as SessionBody).worktree_checkout_branch).toBe('feature/existing-work');
  });

  it('clears the choice when branch is null', async () => {
    const sessionId = await freshWorktreeSession();

    await request
      .put(`/api/sessions/${sessionId}/worktree-branch`)
      .send({ branch: 'feature/foo' })
      .expect(200);
    const cleared = await request
      .put(`/api/sessions/${sessionId}/worktree-branch`)
      .send({ branch: null })
      .expect(200);
    expect((cleared.body as SessionBody).worktree_checkout_branch ?? null).toBeNull();
  });

  it('rejects unsafe branch names (leading dash, "..") with 400 and does not mutate', async () => {
    const sessionId = await freshWorktreeSession();

    await request
      .put(`/api/sessions/${sessionId}/worktree-branch`)
      .send({ branch: '-oops' })
      .expect(400);
    await request
      .put(`/api/sessions/${sessionId}/worktree-branch`)
      .send({ branch: 'feature/../etc' })
      .expect(400);
    await request
      .put(`/api/sessions/${sessionId}/worktree-branch`)
      .send({ branch: '' })
      .expect(400);

    const detail = await request.get(`/api/sessions/${sessionId}`).expect(200);
    expect((detail.body as SessionBody).worktree_checkout_branch ?? null).toBeNull();
  });

  it('returns 400 when the session does not use a worktree', async () => {
    const sessionId = await freshWorktreeSession();
    getDb().prepare('UPDATE sessions SET use_worktree = 0 WHERE id = ?').run(sessionId);

    await request
      .put(`/api/sessions/${sessionId}/worktree-branch`)
      .send({ branch: 'feature/foo' })
      .expect(400);
  });

  it('switches a clean, provisioned session onto an existing branch', async () => {
    const sessionId = await freshWorktreeSession();
    const worktreePath = mkdtempSync(join(tmpdir(), 'agent-hub-branch-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: worktreePath });
    writeFileSync(join(worktreePath, 'README.md'), 'test\n');
    execFileSync('git', ['add', 'README.md'], { cwd: worktreePath });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Agent Hub Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-qm',
        'init',
      ],
      { cwd: worktreePath },
    );
    const switchSpy = vi
      .spyOn(routeDeps, 'switchSessionWorkspaceBranch')
      .mockResolvedValue({ worktreePath, branch: 'feature/foo' });

    try {
      getDb()
        .prepare(
          'UPDATE sessions SET worktree_path = ?, worktree_branch = ?, code_changed_at = NULL WHERE id = ?',
        )
        .run(worktreePath, 'agent-hub/x/session-y', sessionId);

      const res = await request
        .put(`/api/sessions/${sessionId}/worktree-branch`)
        .send({ branch: 'feature/foo' });
      expect(res.status).toBe(200);

      expect(switchSpy).toHaveBeenCalledWith(sessionId, 'feature/foo');
      expect((res.body as SessionBody).worktree_branch).toBe('feature/foo');
      expect((res.body as SessionBody).worktree_path).toBe(worktreePath);
    } finally {
      switchSpy.mockRestore();
      rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it('rejects a concurrent switch before the first worktree check completes', async () => {
    const sessionId = await freshWorktreeSession();
    const worktreePath = mkdtempSync(join(tmpdir(), 'agent-hub-branch-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: worktreePath });
    writeFileSync(join(worktreePath, 'README.md'), 'test\n');
    execFileSync('git', ['add', 'README.md'], { cwd: worktreePath });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Agent Hub Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-qm',
        'init',
      ],
      { cwd: worktreePath },
    );

    let releaseCheck!: () => void;
    let resolveCheckStarted!: () => void;
    const checkStarted = new Promise<void>((resolve) => {
      resolveCheckStarted = resolve;
    });
    const defaultCheckWorktreeChanges = checkWorktreeChangesMock.getMockImplementation()!;
    checkWorktreeChangesMock.mockImplementation(async (io: SessionWorktreeIo) => {
      if (io.hostPath !== worktreePath) return defaultCheckWorktreeChanges(io);
      resolveCheckStarted();
      await new Promise<void>((resolveRelease) => {
        releaseCheck = resolveRelease;
      });
      return { hasUncommitted: false, hasUnpushed: false, branch: 'main', headSha: 'test' };
    });
    const switchSpy = vi
      .spyOn(routeDeps, 'switchSessionWorkspaceBranch')
      .mockResolvedValue({ worktreePath, branch: 'feature/concurrent-a' });

    try {
      getDb()
        .prepare(
          'UPDATE sessions SET worktree_path = ?, worktree_branch = ?, code_changed_at = NULL WHERE id = ?',
        )
        .run(worktreePath, 'agent-hub/x/session-y', sessionId);

      const firstResponsePromise = request
        .put(`/api/sessions/${sessionId}/worktree-branch`)
        .send({ branch: 'feature/concurrent-a' })
        .then((response) => response);
      await checkStarted;

      const secondResponse = await request
        .put(`/api/sessions/${sessionId}/worktree-branch`)
        .send({ branch: 'feature/concurrent-b' });
      expect(secondResponse.status).toBe(409);
      expect(secondResponse.body.error).toBe('The session is already starting or switching a turn');

      releaseCheck();
      expect((await firstResponsePromise).status).toBe(200);
      expect(switchSpy).toHaveBeenCalledTimes(1);
    } finally {
      checkWorktreeChangesMock.mockImplementation(defaultCheckWorktreeChanges);
      switchSpy.mockRestore();
      rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it('rejects a switch while a turn has reserved the session startup', async () => {
    const sessionId = await freshWorktreeSession();
    getDb()
      .prepare(
        'UPDATE sessions SET worktree_path = ?, worktree_branch = ?, code_changed_at = NULL WHERE id = ?',
      )
      .run('/tmp/some/worktree', 'agent-hub/x/session-y', sessionId);
    const switchSpy = vi.spyOn(routeDeps, 'switchSessionWorkspaceBranch');

    expect(tryAcquireSessionWorktreeLock(sessionId, 'turn-start')).toBe(true);
    try {
      const response = await request
        .put(`/api/sessions/${sessionId}/worktree-branch`)
        .send({ branch: 'feature/foo' });
      expect(response.status).toBe(409);
      expect(response.body.error).toBe('The session is already starting or switching a turn');
      expect(switchSpy).not.toHaveBeenCalled();
    } finally {
      releaseSessionWorktreeLock(sessionId, 'turn-start');
      switchSpy.mockRestore();
    }
  });

  /** A repo on `main` with one commit, then `session` checked out one commit ahead. */
  function repoWithSessionBranch(session: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'agent-hub-branch-'));
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Agent Hub Test', '-c', 'user.email=test@example.com', ...args],
        { cwd: dir },
      );
    git('init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'README.md'), 'test\n');
    git('add', 'README.md');
    git('commit', '-qm', 'init');
    git('checkout', '-qb', session);
    writeFileSync(join(dir, 'work.txt'), 'work\n');
    git('add', 'work.txt');
    git('commit', '-qm', 'work');
    return dir;
  }

  it('switches after code changes and names the unpushed commits left behind', async () => {
    const sessionId = await freshWorktreeSession();
    const worktreePath = repoWithSessionBranch('agent-hub/x/session-y');
    const switchSpy = vi
      .spyOn(routeDeps, 'switchSessionWorkspaceBranch')
      .mockResolvedValue({ worktreePath, branch: 'feature/pr-head' });
    try {
      getDb()
        .prepare(
          'UPDATE sessions SET worktree_path = ?, worktree_branch = ?, code_changed_at = ? WHERE id = ?',
        )
        .run(worktreePath, 'agent-hub/x/session-y', '2026-07-15T16:00:00.000Z', sessionId);

      const res = await request
        .put(`/api/sessions/${sessionId}/worktree-branch`)
        .send({ branch: 'feature/pr-head' });
      expect(res.status).toBe(200);
      expect((res.body as SessionBody).worktree_branch).toBe('feature/pr-head');

      const notes = getDb()
        .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'system'")
        .all(sessionId) as Array<{ content: string }>;
      expect(notes.map((n) => n.content).join('\n')).toContain(
        '1 unpushed commit stay on `agent-hub/x/session-y`',
      );
    } finally {
      switchSpy.mockRestore();
      rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it('returns 409 while the worktree has uncommitted changes', async () => {
    const sessionId = await freshWorktreeSession();
    const worktreePath = repoWithSessionBranch('agent-hub/x/session-y');
    writeFileSync(join(worktreePath, 'work.txt'), 'edited\n');
    const switchSpy = vi.spyOn(routeDeps, 'switchSessionWorkspaceBranch');
    try {
      getDb()
        .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
        .run(worktreePath, 'agent-hub/x/session-y', sessionId);

      const res = await request
        .put(`/api/sessions/${sessionId}/worktree-branch`)
        .send({ branch: 'feature/dirty' });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/uncommitted changes/);
      expect(switchSpy).not.toHaveBeenCalled();
    } finally {
      switchSpy.mockRestore();
      rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it('returns 409 for a branch another session in the same project holds', async () => {
    const project = await createProject();
    const agent = await createAgent({ projectId: project.id as string });
    const holder = (
      (await createSession({ agentId: agent.id as string })) as unknown as SessionBody
    ).id;
    const sessionId = (
      (await createSession({ agentId: agent.id as string })) as unknown as SessionBody
    ).id;
    getDb()
      .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
      .run('/tmp/holder', 'feature/taken', holder);
    getDb()
      .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
      .run('/tmp/some/worktree', 'agent-hub/x/session-y', sessionId);

    const res = await request
      .put(`/api/sessions/${sessionId}/worktree-branch`)
      .send({ branch: 'feature/taken' });
    expect(res.status).toBe(409);
    expect(res.body.heldBySessionId).toBe(holder);
  });

  it('returns 409 for the PR base the session inherits from its card', async () => {
    const project = await createProject();
    const agent = await createAgent({ projectId: project.id as string });
    const sessionId = (
      (await createSession({ agentId: agent.id as string })) as unknown as SessionBody
    ).id;
    const card = await createCard(project.id as string);
    getDb()
      .prepare('UPDATE kanban_cards SET session_id = ?, pr_base_branch = ? WHERE id = ?')
      .run(sessionId, 'release/3.1', card.id);
    getDb()
      .prepare(
        'UPDATE sessions SET worktree_path = ?, worktree_branch = ?, pr_base_branch = NULL WHERE id = ?',
      )
      .run('/tmp/some/worktree', 'agent-hub/x/session-base', sessionId);
    const switchSpy = vi.spyOn(routeDeps, 'switchSessionWorkspaceBranch');
    try {
      const res = await request
        .put(`/api/sessions/${sessionId}/worktree-branch`)
        .send({ branch: 'release/3.1' });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/target branch/);
      expect(switchSpy).not.toHaveBeenCalled();
      const row = getDb()
        .prepare('SELECT worktree_branch FROM sessions WHERE id = ?')
        .get(sessionId) as { worktree_branch: string };
      expect(row.worktree_branch).toBe('agent-hub/x/session-base');
    } finally {
      switchSpy.mockRestore();
    }
  });

  it('refuses a branch another session holds when an unprovisioned session picks it, and at provisioning', async () => {
    const project = await createProject();
    const agent = await createAgent({ projectId: project.id as string });
    const newSession = async () =>
      ((await createSession({ agentId: agent.id as string })) as unknown as SessionBody).id;
    const holder = await newSession();
    getDb()
      .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
      .run('/tmp/holder-a', 'feature/owned-by-a', holder);

    const picker = await newSession();
    const res = await request
      .put(`/api/sessions/${picker}/worktree-branch`)
      .send({ branch: 'feature/owned-by-a' });
    expect(res.status).toBe(409);
    expect(res.body.heldBySessionId).toBe(holder);

    // A choice saved before A took the branch is refused when B is provisioned.
    getDb()
      .prepare('UPDATE sessions SET worktree_checkout_branch = ? WHERE id = ?')
      .run('feature/owned-by-a', picker);
    const path = await routeDeps.provisionSessionWorkspace!(picker);
    const row = getDb()
      .prepare('SELECT worktree_path, worktree_branch FROM sessions WHERE id = ?')
      .get(picker) as { worktree_path: string | null; worktree_branch: string | null };
    expect(row.worktree_branch).not.toBe('feature/owned-by-a');
    expect(path).not.toMatch(/session-/);
    const notes = getDb()
      .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'system'")
      .all(picker) as Array<{ content: string }>;
    expect(notes.map((n) => n.content).join('\n')).toContain(
      "Chosen branch 'feature/owned-by-a' belongs to another session",
    );
  });

  it('lets only one of two concurrent sessions take the same free branch', async () => {
    const project = await createProject();
    const agent = await createAgent({ projectId: project.id as string });
    const newSession = async () =>
      ((await createSession({ agentId: agent.id as string })) as unknown as SessionBody).id;
    const first = await newSession();
    const second = await newSession();
    const firstPath = repoWithSessionBranch('agent-hub/x/race-1');
    const secondPath = repoWithSessionBranch('agent-hub/x/race-2');
    getDb()
      .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
      .run(firstPath, 'agent-hub/x/race-1', first);
    getDb()
      .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
      .run(secondPath, 'agent-hub/x/race-2', second);

    let releaseSwitch!: () => void;
    let switchStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      switchStarted = resolve;
    });
    const switchSpy = vi
      .spyOn(routeDeps, 'switchSessionWorkspaceBranch')
      .mockImplementation(async (id: string, branch: string) => {
        switchStarted();
        await new Promise<void>((resolve) => {
          releaseSwitch = resolve;
        });
        return { worktreePath: id === first ? firstPath : secondPath, branch };
      });
    try {
      const firstResponse = request
        .put(`/api/sessions/${first}/worktree-branch`)
        .send({ branch: 'feature/contested' })
        .then((r) => r);
      await started;

      const secondResponse = await request
        .put(`/api/sessions/${second}/worktree-branch`)
        .send({ branch: 'feature/contested' });
      expect(secondResponse.status).toBe(409);
      expect(secondResponse.body.heldBySessionId).toBe(first);

      releaseSwitch();
      expect((await firstResponse).status).toBe(200);
      expect(switchSpy).toHaveBeenCalledTimes(1);
    } finally {
      switchSpy.mockRestore();
      rmSync(firstPath, { recursive: true, force: true });
      rmSync(secondPath, { recursive: true, force: true });
    }
  });

  it('does not count a session in another project as holding the branch', async () => {
    const holder = await freshWorktreeSession();
    getDb()
      .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
      .run('/tmp/holder', 'feature/elsewhere', holder);
    const sessionId = await freshWorktreeSession();
    const worktreePath = repoWithSessionBranch('agent-hub/x/session-z');
    const switchSpy = vi
      .spyOn(routeDeps, 'switchSessionWorkspaceBranch')
      .mockResolvedValue({ worktreePath, branch: 'feature/elsewhere' });
    try {
      getDb()
        .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
        .run(worktreePath, 'agent-hub/x/session-z', sessionId);

      const res = await request
        .put(`/api/sessions/${sessionId}/worktree-branch`)
        .send({ branch: 'feature/elsewhere' });
      expect(res.status).toBe(200);
      expect(switchSpy).toHaveBeenCalledWith(sessionId, 'feature/elsewhere');
    } finally {
      switchSpy.mockRestore();
      rmSync(worktreePath, { recursive: true, force: true });
    }
  });

  it('refuses a desktop-run session, whose worktree is on its machine', async () => {
    const sessionId = await freshWorktreeSession();
    getDb()
      .prepare("UPDATE sessions SET runner_kind = 'desktop', runner_machine_id = ? WHERE id = ?")
      .run('machine-1', sessionId);
    const res = await request
      .put(`/api/sessions/${sessionId}/worktree-branch`)
      .send({ branch: 'feature/foo' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/runs on its machine/);
    const row = getDb()
      .prepare('SELECT worktree_checkout_branch FROM sessions WHERE id = ?')
      .get(sessionId) as { worktree_checkout_branch: string | null };
    expect(row.worktree_checkout_branch ?? null).toBeNull();
  });

  it('returns 404 for an unknown session', async () => {
    await request
      .put(`/api/sessions/does-not-exist/worktree-branch`)
      .send({ branch: 'feature/foo' })
      .expect(404);
  });
});

describe('GET /api/sessions/:sessionId/git-branch', () => {
  it('reports the checked-out branch, its distance from the default and local branches', async () => {
    const sessionId = await freshWorktreeSession();
    const dir = mkdtempSync(join(tmpdir(), 'agent-hub-branch-'));
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Agent Hub Test', '-c', 'user.email=test@example.com', ...args],
        { cwd: dir },
      );
    try {
      git('init', '-q', '-b', 'main');
      git('commit', '-q', '--allow-empty', '-m', 'init');
      git('remote', 'add', 'origin', dir);
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      git('checkout', '-qb', 'feature/pet');
      git('commit', '-q', '--allow-empty', '-m', 'work');
      getDb()
        .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
        .run(dir, 'feature/pet', sessionId);

      const res = await request.get(`/api/sessions/${sessionId}/git-branch`).expect(200);
      expect(res.body).toEqual({
        branch: 'feature/pet',
        upstream: null,
        ahead: 1,
        behind: null,
        localBranches: ['feature/pet', 'main'],
      });

      git('branch', '--set-upstream-to=origin/main');
      const tracked = await request.get(`/api/sessions/${sessionId}/git-branch`).expect(200);
      expect(tracked.body).toMatchObject({ upstream: 'origin/main', ahead: 1, behind: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
