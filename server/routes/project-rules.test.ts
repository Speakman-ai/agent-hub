import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteDeps } from '../types.js';

const canRead = vi.fn((_req: unknown, _id: string) => true);
vi.mock('../session-ownership.js', () => ({
  userCanReadSession: (req: unknown, id: string) => canRead(req, id),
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
    other: { id: 'other', agent_id: 'a2', worktree_path: worktreeDir },
  };
  const deps = {
    findProject: (id: string) => (id === 'p1' ? { id: 'p1', cwd: projectDir } : null),
    findAgent: (id: string) =>
      id === 'a1' ? { project: { id: 'p1' } } : id === 'a2' ? { project: { id: 'p2' } } : null,
    stmts: { getSession: { get: (id: string) => sessions[id] } },
  } as unknown as RouteDeps;
  const app = express();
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
