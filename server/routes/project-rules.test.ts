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

const { default: createProjectRulesRoutes } = await import('./project-rules.js');

let projectDir = '';
let worktreeDir = '';

function write(root: string, rel: string, text: string): void {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function buildApp() {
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
  app.use(createProjectRulesRoutes(deps));
  return app;
}

beforeEach(() => {
  canRead.mockReturnValue(true);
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
