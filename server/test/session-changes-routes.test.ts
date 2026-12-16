import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import type supertest from 'supertest';
import { getRequest, createSession } from './helpers.js';
import { getDb } from '../db.js';
import { routeDeps } from '../index.js';
import { fakeHostSharedIo } from './fake-worktree-io.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/sessions/:id/changes', () => {
  it('returns 404 for an unknown session', async () => {
    await request.get('/api/sessions/does-not-exist/changes').expect(404);
  });

  it('returns an empty change set for a session with no worktree', async () => {
    const session = await createSession();
    const res = await request.get(`/api/sessions/${session.id}/changes`).expect(200);
    expect(res.body).toMatchObject({
      baseSha: null,
      headSha: null,
      dirty: false,
      files: [],
      truncated: false,
    });
    expect(Array.isArray(res.body.files)).toBe(true);
  });
});

describe('GET /api/sessions/:id/changes/diff', () => {
  it('returns 404 for an unknown session', async () => {
    await request.get('/api/sessions/nope/changes/diff?file=x.ts').expect(404);
  });

  it('requires a file query parameter', async () => {
    const session = await createSession();
    await request.get(`/api/sessions/${session.id}/changes/diff`).expect(400);
  });

  it('returns 404 when the session has no worktree', async () => {
    const session = await createSession();
    await request.get(`/api/sessions/${session.id}/changes/diff?file=x.ts`).expect(404);
  });
});

/**
 * The Changes routes read the worktree through `getSessionWorktreeIo`, never
 * by running git on the recorded `worktree_path`. The path below deliberately
 * does not exist on disk, so a route that bypasses the seam surfaces as an
 * error or an empty file list rather than passing.
 */
describe('Changes pane reads through the worktree seam', () => {
  const NUL = '\0';

  async function sessionWithSeamWorktree() {
    const session = await createSession();
    getDb()
      .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
      .run('/nonexistent/host/worktree', 'agent-hub/dev/session-x', session.id);
    return session;
  }

  it('builds the summary from the worktree io, not the recorded path', async () => {
    const session = await sessionWithSeamWorktree();
    vi.spyOn(routeDeps, 'getSessionWorktreeIo').mockResolvedValue(
      fakeHostSharedIo({
        git: (args) => {
          if (args[0] === 'status') return { stdout: ' M src/a.ts\n' };
          if (args.includes('--name-status')) return { stdout: `M${NUL}src/a.ts${NUL}` };
          if (args.includes('--numstat')) return { stdout: `4\t2\tsrc/a.ts${NUL}` };
          if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: 'seamhead\n' };
          if (args.includes('--abbrev-ref')) return { stdout: 'feature/seam\n' };
          return { stdout: '' };
        },
      }),
    );

    const res = await request.get(`/api/sessions/${session.id}/changes`).expect(200);

    expect(res.body.headSha).toBe('seamhead');
    expect(res.body.branch).toBe('feature/seam');
    expect(res.body.dirty).toBe(true);
    expect(res.body.files).toEqual([
      expect.objectContaining({ path: 'src/a.ts', additions: 4, deletions: 2 }),
    ]);
  });

  it('serves a per-file diff from the worktree io', async () => {
    const session = await sessionWithSeamWorktree();
    const patch = 'diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
    vi.spyOn(routeDeps, 'getSessionWorktreeIo').mockResolvedValue(
      fakeHostSharedIo({
        git: (args) => {
          if (args.includes('--name-status')) return { stdout: `M${NUL}src/a.ts${NUL}` };
          if (args[0] === 'diff') return { stdout: patch };
          if (args[0] === 'rev-parse') return { stdout: 'basesha\n' };
          if (args[0] === 'merge-base') return { stdout: 'mergebase\n' };
          return { stdout: '' };
        },
      }),
    );

    const res = await request
      .get(`/api/sessions/${session.id}/changes/diff?file=src/a.ts`)
      .expect(200);

    expect(res.body.path).toBe('src/a.ts');
    expect(res.body.unifiedDiff).toBe(patch);
  });

  it('still refuses a path that escapes the worktree', async () => {
    const session = await sessionWithSeamWorktree();
    const io = fakeHostSharedIo();
    vi.spyOn(routeDeps, 'getSessionWorktreeIo').mockResolvedValue(io);

    await request
      .get(
        `/api/sessions/${session.id}/changes/diff?file=${encodeURIComponent('../../etc/passwd')}`,
      )
      .expect(400);
    // Rejected at the boundary, before git was consulted at all.
    expect(io.gitCalls).toHaveLength(0);
  });
});

/**
 * On the desktop app a Hub session that runs on this computer is a local row
 * with no `worktree_path`. Its Changes pane must diff the runner worktree
 * against the PR base, never the project folder against HEAD.
 */
describe('Changes pane for a desktop-run session', () => {
  const NUL = '\0';

  it('diffs the runner worktree against the target branch', async () => {
    const session = await createSession();
    const io = fakeHostSharedIo({
      git: (args) => {
        if (args.includes('--name-status')) return { stdout: `A${NUL}src/new.ts${NUL}` };
        if (args.includes('--numstat')) return { stdout: `7\t0\tsrc/new.ts${NUL}` };
        if (args[0] === 'merge-base') return { stdout: 'mergebase\n' };
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: 'runnerhead\n' };
        if (args.includes('--abbrev-ref')) return { stdout: 'agent-hub/dev/session-r\n' };
        if (args[0] === 'rev-parse') return { stdout: 'basesha\n' };
        return { stdout: '' };
      },
    });
    const worktreeIo = vi.spyOn(routeDeps, 'getSessionWorktreeIo');
    const prev = routeDeps.resolveDesktopRunnerChanges;
    routeDeps.resolveDesktopRunnerChanges = (id) =>
      id === session.id ? { io, baseBranch: 'release/2.0' } : null;
    try {
      const res = await request.get(`/api/sessions/${session.id}/changes`).expect(200);
      expect(res.body.diffBase).toBe('branch');
      expect(res.body.baseBranch).toBe('release/2.0');
      expect(res.body.files).toEqual([expect.objectContaining({ path: 'src/new.ts' })]);
      expect(io.gitCalls.some((c) => c.args.some((a: string) => a.includes('release/2.0')))).toBe(
        true,
      );
      expect(worktreeIo).not.toHaveBeenCalled();
    } finally {
      routeDeps.resolveDesktopRunnerChanges = prev;
    }
  });

  it('shows nothing, not the project folder, before the runner worktree exists', async () => {
    const session = await createSession();
    const prev = routeDeps.resolveDesktopRunnerChanges;
    routeDeps.resolveDesktopRunnerChanges = (id) =>
      id === session.id ? { io: null, baseBranch: null } : null;
    try {
      const res = await request.get(`/api/sessions/${session.id}/changes`).expect(200);
      expect(res.body).toMatchObject({ diffBase: 'branch', files: [] });
    } finally {
      routeDeps.resolveDesktopRunnerChanges = prev;
    }
  });
});

describe('Session commit routes', () => {
  const sha = (c: string) => c.repeat(40);
  const logLine = (s: string, subject: string) =>
    `${s}\x1f${s.slice(0, 7)}\x1f${subject}\x1fAna\x1f2026-01-02T00:00:00Z\0`;

  async function sessionWithCommits() {
    const session = await createSession();
    getDb()
      .prepare('UPDATE sessions SET worktree_path = ?, worktree_branch = ? WHERE id = ?')
      .run('/nonexistent/host/worktree', 'agent-hub/dev/session-c', session.id);
    const io = fakeHostSharedIo({
      git: (args) => {
        if (args[0] === 'rev-parse') return { stdout: `${sha('0')}\n` };
        if (args[0] === 'merge-base') return { stdout: `${sha('0')}\n` };
        if (args[0] === 'log') return { stdout: logLine(sha('a'), 'session work') };
        if (args.includes('--name-status')) return { stdout: 'A\0new.ts\0' };
        if (args.includes('--numstat')) return { stdout: '3\t0\tnew.ts\0' };
        if (args[0] === 'diff') return { stdout: '+x\n' };
        return { stdout: '' };
      },
    });
    vi.spyOn(routeDeps, 'getSessionWorktreeIo').mockResolvedValue(io);
    return { session, io };
  }

  it('lists the session commits', async () => {
    const { session } = await sessionWithCommits();
    const res = await request.get(`/api/sessions/${session.id}/changes/commits`).expect(200);
    expect(res.body.commits).toEqual([expect.objectContaining({ sha: sha('a') })]);
  });

  it('returns a session commit and its file diff', async () => {
    const { session } = await sessionWithCommits();
    const files = await request
      .get(`/api/sessions/${session.id}/changes/commits/${sha('a')}`)
      .expect(200);
    expect(files.body.files).toEqual([
      expect.objectContaining({ path: 'new.ts', status: 'added', additions: 3 }),
    ]);
    const diff = await request
      .get(`/api/sessions/${session.id}/changes/commits/${sha('a')}/diff?file=new.ts`)
      .expect(200);
    expect(diff.body.unifiedDiff).toBe('+x\n');
  });

  it('refuses a commit that is not one of the session commits', async () => {
    const { session, io } = await sessionWithCommits();
    await request.get(`/api/sessions/${session.id}/changes/commits/${sha('b')}`).expect(404);
    await request
      .get(`/api/sessions/${session.id}/changes/commits/${sha('b')}/diff?file=new.ts`)
      .expect(404);
    expect(io.gitCalls.some((call) => call.args.includes(sha('b')))).toBe(false);
  });

  it('refuses a short or symbolic ref before running git', async () => {
    const { session, io } = await sessionWithCommits();
    await request.get(`/api/sessions/${session.id}/changes/commits/HEAD`).expect(400);
    expect(io.gitCalls).toHaveLength(0);
  });

  it('returns 404 for a session without a worktree', async () => {
    const session = await createSession();
    await request.get(`/api/sessions/${session.id}/changes/commits`).expect(404);
  });
});
