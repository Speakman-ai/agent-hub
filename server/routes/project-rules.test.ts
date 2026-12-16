import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteDeps } from '../types.js';

const canRead = vi.fn((_req: unknown, _id: string) => true);
const owns = vi.fn((_req: unknown, _id: string) => true);
vi.mock('../session-ownership.js', () => ({
  userCanReadSession: (req: unknown, id: string) => canRead(req, id),
  userOwnsSession: (req: unknown, id: string) => owns(req, id),
}));
vi.mock('../desktop-runner/turn-context.js', () => ({ desktopRunnerWorktreeFor: () => null }));
const personalRules = vi.fn((_userId: string, _projectId: string): unknown[] => []);
vi.mock('../user-rules.js', () => ({
  listPersonalRulesForSession: (userId: string, projectId: string) =>
    personalRules(userId, projectId),
}));

const { default: createProjectRulesRoutes } = await import('./project-rules.js');

let projectDir = '';
let worktreeDir = '';

function write(root: string, rel: string, text: string): void {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function buildApp(authUserId?: string) {
  const sessions: Record<string, { id: string; agent_id: string; worktree_path: string }> = {
    s1: { id: 's1', agent_id: 'a1', worktree_path: worktreeDir },
    bare: { id: 'bare', agent_id: 'a1', worktree_path: '' },
    other: { id: 'other', agent_id: 'a2', worktree_path: worktreeDir },
  };
  const deps = {
    findProject: (id: string) => (id === 'p1' ? { id: 'p1', cwd: projectDir } : null),
    findAgent: (id: string) =>
      id === 'a1' ? { project: { id: 'p1' } } : id === 'a2' ? { project: { id: 'p2' } } : null,
    stmts: { getSession: { get: (id: string) => sessions[id] } },
  } as unknown as RouteDeps;
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  if (authUserId) {
    app.use((req, _res, next) => {
      (req as unknown as { authUserId: string }).authUserId = authUserId;
      next();
    });
  }
  app.use(createProjectRulesRoutes(deps));
  return app;
}

beforeEach(() => {
  canRead.mockReturnValue(true);
  owns.mockReturnValue(true);
  personalRules.mockReset().mockReturnValue([]);
  projectDir = mkdtempSync(path.join(os.tmpdir(), 'rules-proj-'));
  worktreeDir = mkdtempSync(path.join(os.tmpdir(), 'rules-wt-'));
  write(projectDir, '.agent-hub/rules/style/react.md', '---\nglobs: "*.tsx"\n---\nReact body');
  write(projectDir, '.agent-hub/rules/bad.md', '---\nglobs: [x\n---\nBad');
  write(projectDir, 'CLAUDE.md', 'Root');
  write(worktreeDir, '.agent-hub/rules/branch-only.md', 'On the branch');
});
afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(worktreeDir, { recursive: true, force: true });
});

describe('project rules routes', () => {
  it('lists rules without bodies, with parse errors', async () => {
    const res = await supertest(buildApp()).get('/api/projects/p1/rules');
    expect(res.status).toBe(200);
    expect(res.body.session_id).toBeNull();
    expect(res.body.rules.map((r: { name: string }) => r.name)).toEqual([
      'bad',
      'style/react',
      'CLAUDE.md',
    ]);
    for (const rule of res.body.rules) expect(rule).not.toHaveProperty('body');
    expect(res.body.rules[0]).toMatchObject({ mode: 'manual' });
    expect(res.body.rules[0].parseError).toMatch(/Invalid frontmatter/);
    expect(res.body.errors).toEqual([]);
  });

  it('returns one body by a name with a slash, raw or encoded', async () => {
    const app = buildApp();
    for (const url of [
      '/api/projects/p1/rules/style/react',
      '/api/projects/p1/rules/style%2Freact',
    ]) {
      const res = await supertest(app).get(url);
      expect(res.status).toBe(200);
      expect(res.body.rule).toMatchObject({
        name: 'style/react',
        body: 'React body',
        mode: 'auto',
      });
    }
    expect((await supertest(app).get('/api/projects/p1/rules/CLAUDE.md')).body.rule.body).toBe(
      'Root',
    );
  });

  it('404s an unknown rule and an unknown project', async () => {
    const app = buildApp();
    expect((await supertest(app).get('/api/projects/p1/rules/nope')).status).toBe(404);
    expect((await supertest(app).get('/api/projects/zz/rules')).status).toBe(404);
  });

  it("reads a session's worktree with ?sessionId", async () => {
    const app = buildApp();
    const list = await supertest(app).get('/api/projects/p1/rules?sessionId=s1');
    expect(list.status).toBe(200);
    expect(list.body.session_id).toBe('s1');
    expect(list.body.rules.map((r: { name: string }) => r.name)).toEqual(['branch-only']);
    const one = await supertest(app).get('/api/projects/p1/rules/branch-only?sessionId=s1');
    expect(one.body.rule.body).toBe('On the branch');
  });

  it('404s a session the caller cannot read or that belongs to another project', async () => {
    const app = buildApp();
    expect((await supertest(app).get('/api/projects/p1/rules?sessionId=other')).status).toBe(404);
    expect((await supertest(app).get('/api/projects/p1/rules?sessionId=missing')).status).toBe(404);
    canRead.mockReturnValue(false);
    expect((await supertest(app).get('/api/projects/p1/rules?sessionId=s1')).status).toBe(404);
  });
});

describe('rule match route', () => {
  beforeEach(() => {
    write(projectDir, '.agent-hub/rules/server-only.md', '---\nglobs: "server/**/*.ts"\n---\nS');
    write(projectDir, '.agent-hub/rules/always-on.md', '---\nalwaysApply: true\n---\nAA');
  });

  it('returns always rules and the auto rules whose globs match, plus personal ones', async () => {
    personalRules.mockReturnValue([
      {
        name: 'personal:tsx-style',
        source: 'personal',
        path: '',
        description: null,
        globs: ['client/**'],
        alwaysApply: false,
        mode: 'auto',
        bytes: 3,
        parseError: null,
        body: 'abc',
      },
      {
        name: 'personal:other',
        source: 'personal',
        path: '',
        description: null,
        globs: ['docs/**'],
        alwaysApply: false,
        mode: 'auto',
        bytes: 1,
        parseError: null,
        body: 'x',
      },
    ]);
    const res = await supertest(buildApp('u1')).get(
      '/api/projects/p1/rule-match?path=./client/src/App.tsx',
    );
    expect(res.status).toBe(200);
    expect(personalRules).toHaveBeenCalledWith('u1', 'p1');
    expect(res.body.path).toBe('client/src/App.tsx');
    expect(res.body.rules).toEqual([
      expect.objectContaining({ name: 'always-on', reason: 'always', glob: null, bytes: 2 }),
      expect.objectContaining({ name: 'style/react', reason: 'glob', glob: '*.tsx' }),
      expect.objectContaining({ name: 'CLAUDE.md', reason: 'always' }),
      expect.objectContaining({
        name: 'personal:tsx-style',
        source: 'personal',
        glob: 'client/**',
      }),
    ]);
  });

  it('matches a path glob only against the whole path', async () => {
    const res = await supertest(buildApp()).get('/api/projects/p1/rule-match?path=server/a/b.ts');
    expect(res.body.rules.map((r: { name: string }) => r.name)).toEqual([
      'always-on',
      'server-only',
      'CLAUDE.md',
    ]);
    expect(personalRules).not.toHaveBeenCalled();
  });

  it('is not shadowed by a committed rule named match', async () => {
    write(projectDir, '.agent-hub/rules/match.md', 'M');
    const app = buildApp();
    expect((await supertest(app).get('/api/projects/p1/rules/match')).body.rule.body).toBe('M');
    expect((await supertest(app).get('/api/projects/p1/rule-match?path=a.md')).status).toBe(200);
  });

  it('rejects a missing path and reads the session worktree when asked', async () => {
    const app = buildApp();
    expect((await supertest(app).get('/api/projects/p1/rule-match')).status).toBe(400);
    expect((await supertest(app).get('/api/projects/p1/rule-match?path=%20')).status).toBe(400);
    write(worktreeDir, '.agent-hub/rules/wt.md', '---\nalwaysApply: true\n---\nW');
    const res = await supertest(app).get('/api/projects/p1/rule-match?path=x.ts&sessionId=s1');
    expect(res.body.session_id).toBe('s1');
    expect(res.body.rules.map((r: { name: string }) => r.name)).toEqual(['wt']);
  });
});

describe('rule write routes', () => {
  const ruleFile = (name: string) => path.join(worktreeDir, '.agent-hub/rules', `${name}.md`);

  it('adds a rule to the session worktree, not the project checkout', async () => {
    const res = await supertest(buildApp()).post('/api/projects/p1/rules?sessionId=s1').send({
      name: 'issues/brief',
      description: 'Keep issues brief',
      globs: 'docs/**, *.md',
      body: 'Describe the problem only.',
    });
    expect(res.status).toBe(201);
    expect(res.body.session_id).toBe('s1');
    expect(res.body.rule).toMatchObject({
      name: 'issues/brief',
      source: 'agent-hub',
      path: '.agent-hub/rules/issues/brief.md',
      description: 'Keep issues brief',
      globs: ['docs/**', '*.md'],
      mode: 'auto',
      parseError: null,
      body: 'Describe the problem only.',
    });
    expect(existsSync(ruleFile('issues/brief'))).toBe(true);
    expect(existsSync(path.join(projectDir, '.agent-hub/rules/issues/brief.md'))).toBe(false);
    const listed = await supertest(buildApp()).get('/api/projects/p1/rules?sessionId=s1');
    expect(listed.body.rules.map((r: { name: string }) => r.name)).toContain('issues/brief');
  });

  it('writes alwaysApply rules that load as always-on', async () => {
    const res = await supertest(buildApp())
      .post('/api/projects/p1/rules?sessionId=s1')
      .send({ name: 'always', alwaysApply: true, body: 'A' });
    expect(res.body.rule).toMatchObject({ mode: 'always', alwaysApply: true });
  });

  it('requires a session it owns and that has a worktree', async () => {
    const app = buildApp();
    const body = { name: 'x', body: 'X' };
    const noSession = await supertest(app).post('/api/projects/p1/rules').send(body);
    expect(noSession.status).toBe(400);
    expect(noSession.body.error).toMatch(/\/api\/me\/rules/);
    expect(
      (await supertest(app).post('/api/projects/p1/rules?sessionId=other').send(body)).status,
    ).toBe(404);
    expect(
      (await supertest(app).post('/api/projects/p1/rules?sessionId=bare').send(body)).status,
    ).toBe(409);
    owns.mockReturnValue(false);
    expect(
      (await supertest(app).post('/api/projects/p1/rules?sessionId=s1').send(body)).status,
    ).toBe(404);
    expect(existsSync(ruleFile('x'))).toBe(false);
  });

  it('rejects bad names, bodies and names already taken', async () => {
    const app = buildApp();
    const post = (b: object) => supertest(app).post('/api/projects/p1/rules?sessionId=s1').send(b);
    expect((await post({ name: '../escape', body: 'x' })).status).toBe(400);
    expect((await post({ name: 'ok' })).status).toBe(400);
    expect((await post({ name: 'branch-only', body: 'x' })).status).toBe(409);
    write(worktreeDir, 'CLAUDE.md', 'Root');
    expect((await post({ name: 'CLAUDE.md', body: 'x' })).status).toBe(409);
    expect(readFileSync(ruleFile('branch-only'), 'utf8')).toBe('On the branch');
  });

  it('refuses a rules directory that symlinks outside the worktree', async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'rules-out-'));
    try {
      symlinkSync(outside, path.join(worktreeDir, '.agent-hub/rules/linked'));
      const res = await supertest(buildApp())
        .post('/api/projects/p1/rules?sessionId=s1')
        .send({ name: 'linked/evil', body: 'x' });
      expect(res.status).toBe(400);
      expect(existsSync(path.join(outside, 'evil.md'))).toBe(false);
      const nested = await supertest(buildApp())
        .post('/api/projects/p1/rules?sessionId=s1')
        .send({ name: 'linked/new/rule', body: 'x' });
      expect(nested.status).toBe(400);
      expect(existsSync(path.join(outside, 'new'))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('creates rules concurrently when their parent directories are missing', async () => {
    rmSync(path.join(worktreeDir, '.agent-hub'), { recursive: true, force: true });
    const app = buildApp();
    const names = Array.from({ length: 12 }, (_, i) => `team/area/rule-${i}`);
    const results = await Promise.all(
      names.map((name) =>
        supertest(app).post('/api/projects/p1/rules?sessionId=s1').send({ name, body: name }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(names.map(() => 201));
    for (const name of names) expect(readFileSync(ruleFile(name), 'utf8')).toContain(name);
  });

  it('serializes overlapping replacements of different lengths', async () => {
    const app = buildApp();
    const bodies = Array.from({ length: 10 }, (_, i) =>
      i % 2 ? `short ${i}` : `long ${i} ${'x'.repeat(20000)}`,
    );
    const results = await Promise.all(
      bodies.map((body) =>
        supertest(app).put('/api/projects/p1/rules/branch-only?sessionId=s1').send({ body }),
      ),
    );
    results.forEach((r, i) => {
      expect(r.status).toBe(200);
      expect(r.body.rule.body).toBe(bodies[i]);
    });
    const text = readFileSync(ruleFile('branch-only'), 'utf8');
    expect(bodies.map((b) => `---\nalwaysApply: false\n---\n${b}\n`)).toContain(text);
    expect(
      readdirSync(path.dirname(ruleFile('branch-only'))).filter((f) => f.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('refuses to replace or delete a rule file that is a symlink', async () => {
    const target = path.join(worktreeDir, 'notes.md');
    writeFileSync(target, 'Not a rule');
    rmSync(ruleFile('branch-only'));
    symlinkSync(target, ruleFile('branch-only'));
    const app = buildApp();
    const put = await supertest(app)
      .put('/api/projects/p1/rules/branch-only?sessionId=s1')
      .send({ body: 'x' });
    expect(put.status).toBe(400);
    const del = await supertest(app).delete('/api/projects/p1/rules/branch-only?sessionId=s1');
    expect(del.status).toBe(400);
    expect(readFileSync(target, 'utf8')).toBe('Not a rule');
  });

  it('refuses to write through a rules folder linked to a read-only rule source', async () => {
    write(worktreeDir, '.claude/rules/example.md', 'Claude rule');
    symlinkSync(
      path.join(worktreeDir, '.claude/rules'),
      path.join(worktreeDir, '.agent-hub/rules/native'),
    );
    const app = buildApp();
    const listed = await supertest(app).get('/api/projects/p1/rules?sessionId=s1');
    expect(listed.body.rules.map((r: { name: string }) => r.name)).toContain('native/example');
    const put = await supertest(app)
      .put('/api/projects/p1/rules/native/example?sessionId=s1')
      .send({ body: 'overwritten' });
    expect(put.status).toBe(400);
    const del = await supertest(app).delete('/api/projects/p1/rules/native/example?sessionId=s1');
    expect(del.status).toBe(400);
    const created = await supertest(app)
      .post('/api/projects/p1/rules?sessionId=s1')
      .send({ name: 'native/added', body: 'x' });
    expect(created.status).toBe(400);
    expect(readFileSync(path.join(worktreeDir, '.claude/rules/example.md'), 'utf8')).toBe(
      'Claude rule',
    );
    expect(existsSync(path.join(worktreeDir, '.claude/rules/added.md'))).toBe(false);
  });

  it('refuses a create once the loader file limit is reached, writing nothing', async () => {
    for (let i = 1; i < 500; i++) {
      write(worktreeDir, `.agent-hub/rules/bulk/r${String(i).padStart(3, '0')}.md`, 'b');
    }
    const app = buildApp();
    for (const name of ['aaa', 'zzz']) {
      const res = await supertest(app)
        .post('/api/projects/p1/rules?sessionId=s1')
        .send({ name, body: 'x' });
      expect(res.status).toBe(409);
      expect(existsSync(ruleFile(name))).toBe(false);
    }
  });

  it('rejects a rule whose whole file would be over the loader limit, before writing', async () => {
    const app = buildApp();
    const body = 'x'.repeat(248 * 1024);
    const globs = ['g'.repeat(9 * 1024)];
    const created = await supertest(app)
      .post('/api/projects/p1/rules?sessionId=s1')
      .send({ name: 'huge', body, globs });
    expect(created.status).toBe(400);
    expect(existsSync(ruleFile('huge'))).toBe(false);
    const replaced = await supertest(app)
      .put('/api/projects/p1/rules/branch-only?sessionId=s1')
      .send({ body, globs });
    expect(replaced.status).toBe(400);
    expect(readFileSync(ruleFile('branch-only'), 'utf8')).toBe('On the branch');
  });

  it('replaces and deletes .agent-hub rules only', async () => {
    const app = buildApp();
    const put = await supertest(app)
      .put('/api/projects/p1/rules/branch-only?sessionId=s1')
      .send({ description: 'Now agent-requested', body: 'New text' });
    expect(put.status).toBe(200);
    expect(put.body.rule).toMatchObject({ mode: 'agent', body: 'New text' });
    write(worktreeDir, 'CLAUDE.md', 'Root');
    expect(
      (
        await supertest(app)
          .put('/api/projects/p1/rules/CLAUDE.md?sessionId=s1')
          .send({ body: 'x' })
      ).status,
    ).toBe(400);
    expect(
      (await supertest(app).put('/api/projects/p1/rules/nope?sessionId=s1').send({ body: 'x' }))
        .status,
    ).toBe(404);
    expect(
      (await supertest(app).delete('/api/projects/p1/rules/CLAUDE.md?sessionId=s1')).status,
    ).toBe(400);
    expect(
      (await supertest(app).delete('/api/projects/p1/rules/branch-only?sessionId=s1')).status,
    ).toBe(204);
    expect(existsSync(ruleFile('branch-only'))).toBe(false);
    expect(
      (await supertest(app).delete('/api/projects/p1/rules/branch-only?sessionId=s1')).status,
    ).toBe(404);
  });
});
