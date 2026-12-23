import type supertest from 'supertest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { execSync } from 'child_process';
import { getRequest, createProject } from './helpers.js';

// ═══════════════════════════════════════════════════════════════════
// GET /api/projects/:projectId/branches
//
// The card configuration UI's PR base-branch picker fetches every
// branch the project's `origin` remote knows about. The endpoint shells
// out to `git ls-remote --heads origin` from the project cwd; we mirror
// that contract here against a real (but local) bare repo.
// ═══════════════════════════════════════════════════════════════════

let request: supertest.Agent;

// A test run inside an Agent Hub session inherits that session's git guard,
// which refuses the pushes to the throwaway bare repo.
const savedPath = process.env.PATH;
beforeAll(() => {
  process.env.PATH = (savedPath ?? '')
    .split(path.delimiter)
    .filter((d) => !d.endsWith(`${path.sep}spawn-guards`))
    .join(path.delimiter);
});
afterAll(() => {
  process.env.PATH = savedPath;
});

beforeAll(async () => {
  request = await getRequest();
});

interface RepoFixture {
  workCwd: string;
  bareCwd: string;
  cleanup: () => void;
}

function createGitFixture(branches: string[]): RepoFixture {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-base-branches-'));
  const bareCwd = path.join(root, 'remote.git');
  const workCwd = path.join(root, 'work');
  execSync(`git init --bare --initial-branch=main ${JSON.stringify(bareCwd)}`);
  execSync(`git init --initial-branch=main ${JSON.stringify(workCwd)}`);
  // Configure local identity inside the work dir so commits don't fail in
  // sandboxed CI environments without a global git identity.
  execSync('git config user.email "test@example.com"', { cwd: workCwd });
  execSync('git config user.name "Test"', { cwd: workCwd });
  execSync('git commit --allow-empty -m initial', { cwd: workCwd });
  execSync(`git remote add origin ${JSON.stringify(bareCwd)}`, { cwd: workCwd });
  execSync('git push -u origin main', { cwd: workCwd });
  for (const branch of branches) {
    if (branch === 'main') continue;
    execSync(`git branch ${JSON.stringify(branch)} main`, { cwd: workCwd });
    execSync(`git push origin ${JSON.stringify(branch)}`, { cwd: workCwd });
  }
  return {
    workCwd,
    bareCwd,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('GET /api/projects/:projectId/branches', () => {
  let fixture: RepoFixture;
  let projectId: string;

  beforeAll(async () => {
    fixture = createGitFixture(['main', 'feature/parent', 'release/v1', 'bug/issue-42']);
    const project = await createProject({ cwd: fixture.workCwd });
    projectId = project.id as string;
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it('lists every remote branch and flags the default', async () => {
    const res = await request
      .get(`/api/projects/${projectId}/branches`)
      .query({ refresh: '1' })
      .expect(200);
    const body = res.body as {
      branches: Array<{ name: string; isDefault: boolean }>;
      defaultBranch?: string;
    };
    const names = body.branches.map((b) => b.name).sort();
    expect(names).toEqual(['bug/issue-42', 'feature/parent', 'main', 'release/v1']);
    const defaults = body.branches.filter((b) => b.isDefault).map((b) => b.name);
    expect(defaults).toEqual(['main']);
  });

  it('returns 404 for an unknown project', async () => {
    await request.get('/api/projects/does-not-exist-xyz/branches').expect(404);
  });

  it('returns 400 when the project has no origin remote', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'no-origin-'));
    try {
      execSync(`git init --initial-branch=main ${JSON.stringify(root)}`);
      execSync('git config user.email "t@e.com"', { cwd: root });
      execSync('git config user.name "T"', { cwd: root });
      execSync('git commit --allow-empty -m init', { cwd: root });
      const project = await createProject({ cwd: root });
      const res = await request.get(`/api/projects/${project.id as string}/branches`).expect(400);
      expect(String((res.body as { error: string }).error)).toMatch(/origin/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('POST /api/projects/:projectId/branches', () => {
  let fixture: RepoFixture;
  let projectId: string;
  const remoteSha = (branch: string) =>
    execSync(`git rev-parse refs/heads/${branch}`, { cwd: fixture.bareCwd }).toString().trim();
  const create = (name: unknown) =>
    request.post(`/api/projects/${projectId}/branches`).send({ name });

  beforeAll(async () => {
    fixture = createGitFixture(['main', 'feature/parent']);
    const project = await createProject({ cwd: fixture.workCwd });
    projectId = project.id as string;
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it('cuts the branch from the remote default tip and lists it at once', async () => {
    // Advance main from another clone, so the project checkout lacks the tip.
    const other = path.join(path.dirname(fixture.workCwd), 'other');
    execSync(`git clone -q ${JSON.stringify(fixture.bareCwd)} ${JSON.stringify(other)}`);
    execSync(
      'git -c user.email=t@e.com -c user.name=T commit -q --allow-empty -m next && git push -q origin main',
      { cwd: other },
    );
    // A pre-push hook in the project checkout must not run.
    writeFileSync(path.join(fixture.workCwd, '.git/hooks/pre-push'), '#!/bin/sh\nexit 1\n', {
      mode: 0o755,
    });
    await request.get(`/api/projects/${projectId}/branches`).expect(200);

    const res = await create(' feature/new ').expect(201);
    expect(res.body).toEqual({ name: 'feature/new', from: 'main' });
    expect(remoteSha('feature/new')).toBe(remoteSha('main'));

    const list = await request.get(`/api/projects/${projectId}/branches`).expect(200);
    expect((list.body.branches as Array<{ name: string }>).map((b) => b.name)).toContain(
      'feature/new',
    );
  });

  it('follows the remote default when the checkout still points at the old one', async () => {
    const own = createGitFixture(['main']);
    try {
      const sh = (cmd: string, cwd = own.workCwd) => execSync(cmd, { cwd }).toString().trim();
      sh('git remote set-head origin main');
      sh('git checkout -q -b trunk && git commit -q --allow-empty -m trunk');
      sh('git push -q origin trunk');
      sh('git symbolic-ref HEAD refs/heads/trunk', own.bareCwd);
      const project = await createProject({ cwd: own.workCwd });
      const url = `/api/projects/${project.id as string}/branches`;

      const stale = await request.post(url).send({ name: 'stale-head' }).expect(201);
      expect(stale.body.from).toBe('trunk');
      const trunk = sh('git rev-parse refs/heads/trunk', own.bareCwd);
      expect(trunk).not.toBe(sh('git rev-parse refs/heads/main', own.bareCwd));
      expect(sh('git rev-parse refs/heads/stale-head', own.bareCwd)).toBe(trunk);

      sh('git remote set-head origin --delete');
      const missing = await request.post(url).send({ name: 'no-head' }).expect(201);
      expect(missing.body.from).toBe('trunk');
      expect(sh('git rev-parse refs/heads/no-head', own.bareCwd)).toBe(trunk);
    } finally {
      own.cleanup();
    }
  });

  it('refuses an existing branch without moving it', async () => {
    const before = remoteSha('feature/parent');
    const res = await create('feature/parent').expect(409);
    expect(res.body.error).toMatch(/already exists/);
    expect(remoteSha('feature/parent')).toBe(before);
  });

  it('refuses a name nested under an existing branch', async () => {
    const res = await create('main/child').expect(409);
    expect(res.body.error).toMatch(/conflicts/);
  });

  it.each(['', '--delete', 'a..b', 'a b', 'a/.b', 'x:main', undefined])(
    'refuses the invalid name %j',
    async (name) => {
      await create(name).expect(400);
    },
  );

  it('returns 404 for an unknown project', async () => {
    await request.post('/api/projects/nope-xyz/branches').send({ name: 'x' }).expect(404);
  });
});
