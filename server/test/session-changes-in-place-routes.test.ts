/**
 * Changes pane for a local folder edited in place: no worktree, so the routes
 * read the project folder and report uncommitted work vs HEAD. Runs real git
 * in temp dirs (git is allowed under the no-real-CLI guard).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type supertest from 'supertest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { getRequest } from './helpers.js';

let request: supertest.Agent;
const tempDirs: string[] = [];

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
  });
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initRepo(dir: string): void {
  git(dir, ['-c', 'init.defaultBranch=main', 'init', '-q']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
}

/** A local work-in-place project on `cwd` plus one session in it. */
async function inPlaceSession(cwd: string): Promise<string> {
  vi.stubEnv('AGENT_HUB_MODE', 'local');
  const projId = `chg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await request
    .post('/api/projects/onboard')
    .send({
      project: { id: projId, name: 'Folder', cwd },
      agents: [{ id: `${projId}-dev`, name: 'Dev', engine: 'claude-code', systemPrompt: 'x' }],
    })
    .expect(201);
  const res = await request.post(`/api/agents/${projId}-dev/sessions`).send({}).expect(200);
  const body = res.body as { id: string; use_worktree: number };
  expect(Number(body.use_worktree)).toBe(0);
  return body.id;
}

describe('Changes routes for a work-in-place folder', () => {
  let repo: string;
  let sessionId: string;

  beforeAll(async () => {
    repo = tempDir('agenthub-inplace-');
    initRepo(repo);
    writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\n');
    writeFileSync(path.join(repo, 'edited.txt'), 'one\ntwo\n');
    writeFileSync(path.join(repo, 'staged.txt'), 'a\n');
    writeFileSync(path.join(repo, 'gone.txt'), 'bye\n');
    writeFileSync(path.join(repo, 'clean.txt'), 'untouched\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-qm', 'init']);
    // The user's own later commit: must not appear, since only uncommitted
    // work is reported.
    writeFileSync(path.join(repo, 'committed.txt'), 'already committed\n');
    git(repo, ['add', 'committed.txt']);
    git(repo, ['commit', '-qm', 'user work']);

    writeFileSync(path.join(repo, 'edited.txt'), 'one\ntwo changed\nthree\n');
    writeFileSync(path.join(repo, 'staged.txt'), 'a\nb\n');
    git(repo, ['add', 'staged.txt']);
    unlinkSync(path.join(repo, 'gone.txt'));
    writeFileSync(path.join(repo, 'brand-new.txt'), 'x\ny\n');
    writeFileSync(path.join(repo, 'ignored.log'), 'noise\n');
  });

  it('lists staged, unstaged, deleted and untracked changes vs HEAD', async () => {
    sessionId = await inPlaceSession(repo);
    const res = await request.get(`/api/sessions/${sessionId}/changes`).expect(200);
    expect(res.body.diffBase).toBe('working-tree');
    expect(res.body.notGitRepo).toBe(false);
    expect(res.body.dirty).toBe(true);
    expect(res.body.headSha).toBe(git(repo, ['rev-parse', 'HEAD']).trim());
    const byPath = Object.fromEntries(
      (res.body.files as Array<{ path: string; status: string; untracked: boolean }>).map((f) => [
        f.path,
        f,
      ]),
    );
    expect(Object.keys(byPath).sort()).toEqual([
      'brand-new.txt',
      'edited.txt',
      'gone.txt',
      'staged.txt',
    ]);
    expect(byPath['edited.txt']).toMatchObject({ status: 'modified', additions: 2, deletions: 1 });
    expect(byPath['staged.txt']).toMatchObject({ status: 'modified', untracked: false });
    expect(byPath['gone.txt']).toMatchObject({ status: 'deleted' });
    expect(byPath['brand-new.txt']).toMatchObject({ status: 'added', untracked: true });
  });

  it('serves a per-file diff for a changed tracked file and an untracked one', async () => {
    sessionId ??= await inPlaceSession(repo);
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const edited = await request
      .get(`/api/sessions/${sessionId}/changes/diff?file=edited.txt`)
      .expect(200);
    expect(edited.body.unifiedDiff).toContain('+two changed');
    expect(edited.body.unifiedDiff).toContain('-two');

    const added = await request
      .get(`/api/sessions/${sessionId}/changes/diff?file=brand-new.txt`)
      .expect(200);
    expect(added.body.status).toBe('added');
    expect(added.body.unifiedDiff).toContain('+x');
  });

  it('404s an unchanged, committed or ignored file and 400s a path escape', async () => {
    sessionId ??= await inPlaceSession(repo);
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    for (const file of ['clean.txt', 'committed.txt', 'ignored.log']) {
      await request.get(`/api/sessions/${sessionId}/changes/diff?file=${file}`).expect(404);
    }
    await request
      .get(`/api/sessions/${sessionId}/changes/diff?file=${encodeURIComponent('../outside.txt')}`)
      .expect(400);
    await request
      .get(`/api/sessions/${sessionId}/changes/diff?file=${encodeURIComponent('/etc/passwd')}`)
      .expect(400);
  });
});

describe('Changes routes for folders without a usable history', () => {
  it('reports notGitRepo with 200 for a plain folder', async () => {
    const plain = tempDir('agenthub-plain-');
    writeFileSync(path.join(plain, 'notes.md'), 'hi\n');
    const id = await inPlaceSession(plain);
    const res = await request.get(`/api/sessions/${id}/changes`).expect(200);
    expect(res.body).toMatchObject({ diffBase: 'working-tree', notGitRepo: true, files: [] });
    await request.get(`/api/sessions/${id}/changes/diff?file=notes.md`).expect(404);
  });

  it('treats every file as added in a repo with no commits yet', async () => {
    const unborn = tempDir('agenthub-unborn-');
    initRepo(unborn);
    writeFileSync(path.join(unborn, 'staged.txt'), 's\n');
    git(unborn, ['add', 'staged.txt']);
    writeFileSync(path.join(unborn, 'loose.txt'), 'l\n');
    const id = await inPlaceSession(unborn);
    const res = await request.get(`/api/sessions/${id}/changes`).expect(200);
    expect(res.body.notGitRepo).toBe(false);
    expect(res.body.headSha).toBeNull();
    const files = res.body.files as Array<{ path: string; status: string }>;
    expect(files.map((f) => [f.path, f.status])).toEqual([
      ['loose.txt', 'added'],
      ['staged.txt', 'added'],
    ]);
    const diff = await request.get(`/api/sessions/${id}/changes/diff?file=staged.txt`).expect(200);
    expect(diff.body.unifiedDiff).toContain('+s');
  });

  it('a hosted Hub ignores the in-place path and returns the empty branch summary', async () => {
    const repo = tempDir('agenthub-hosted-');
    initRepo(repo);
    writeFileSync(path.join(repo, 'f.txt'), 'f\n');
    const id = await inPlaceSession(repo);
    vi.stubEnv('AGENT_HUB_MODE', '');
    const res = await request.get(`/api/sessions/${id}/changes`).expect(200);
    expect(res.body).toMatchObject({ diffBase: 'branch', notGitRepo: false, files: [] });
  });
});
