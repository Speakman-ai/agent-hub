import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { initDb } from '../db.js';
import type { Agent, Project } from '../types.js';
import { FINALIZE_QA_SKIP_MESSAGES } from '../../shared/utils/finalizeQa.js';
import createFinalizeQaSetupRoutes from './finalize-qa-setup.js';

const PREVIEW = 'version: 1\npreview:\n  compose: c.yml\n  service: app\n  port: 3000\n';
const qaAgent = { id: 'p1-qa', role: 'qa' } as Agent;
const dev = { id: 'dev', role: 'dev' } as Agent;
const devServer = { prEnv: { devServer: { startCommand: 'npm run dev' } } } as Partial<Project>;

beforeAll(() => {
  initDb(mkdtempSync(path.join(tmpdir(), 'ah-qa-setup-db-')));
});

/** A repo on `main` with this deploy.yaml committed (none when null). */
function repo(deployYaml: string | null): string {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ah-qa-setup-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd });
  git('init', '-q', '-b', 'main');
  if (deployYaml !== null) {
    mkdirSync(path.join(cwd, '.agent-hub'));
    writeFileSync(path.join(cwd, '.agent-hub/deploy.yaml'), deployYaml);
    git('add', '.');
  }
  git('commit', '-q', '--allow-empty', '-m', 'init');
  return cwd;
}

function setup(project: Partial<Project>, ensureQaAgents = vi.fn(() => false)) {
  const row = { id: 'p1', name: 'P', agents: [dev, qaAgent], ...project } as Project;
  const app = express();
  app.use(express.json());
  app.use(
    createFinalizeQaSetupRoutes({
      findProject: ((id: string) => (id === 'p1' ? row : null)) as never,
      ensureQaAgents,
    }),
  );
  return { app, row, ensureQaAgents };
}

async function read(project: Partial<Project>) {
  const res = await request(setup(project).app)
    .get('/api/projects/p1/finalize/qa-setup')
    .expect(200);
  return { ...res.body, codes: res.body.gaps.map((g: { code: string }) => g.code) };
}

describe('GET /api/projects/:projectId/finalize/qa-setup', () => {
  it('finds the preview stack on the default branch, not in uncommitted edits', async () => {
    const cwd = repo(PREVIEW);
    writeFileSync(path.join(cwd, '.agent-hub/deploy.yaml'), 'version: 1\n');
    expect(await read({ cwd })).toMatchObject({
      branch: 'main',
      environment: 'preview',
      gaps: [],
      configError: null,
    });
  });

  it('falls back to the dev server, whatever the saved mode', async () => {
    const cwd = repo(null);
    for (const mode of ['off', 'required'] as const) {
      expect(await read({ cwd, ...devServer, finalizeQa: { mode } })).toMatchObject({
        environment: 'dev_server',
        gaps: [],
      });
    }
  });

  it('lists every gap, not only the first', async () => {
    const setupResult = await read({ cwd: repo(null), agents: [dev] });
    expect(setupResult.environment).toBeNull();
    expect(setupResult.gaps).toEqual([
      { code: 'no_environment', message: FINALIZE_QA_SKIP_MESSAGES.no_environment },
      { code: 'no_qa_agent', message: FINALIZE_QA_SKIP_MESSAGES.no_qa_agent },
    ]);
  });

  it('reports browser tools turned off for the QA agent or by the project default', async () => {
    const cwd = repo(PREVIEW);
    const off = { ...qaAgent, browserToolsEnabled: false } as Agent;
    expect((await read({ cwd, agents: [off] })).codes).toEqual(['browser_tools_off']);
    expect((await read({ cwd, browserToolsDefaultEnabled: false })).codes).toEqual([
      'browser_tools_off',
    ]);
  });

  it('reports an invalid deploy.yaml as unreadable, with the reason, even with a dev server', async () => {
    const result = await read({ cwd: repo(`${PREVIEW}  bogus: [`), ...devServer });
    expect(result.codes).toEqual(['preview_config_unreadable']);
    expect(result.environment).toBeNull();
    expect(result.configError).toBeTruthy();
  });

  it('reports a project without a repo as unreadable, not as missing a stack', async () => {
    const result = await read({ cwd: '/nonexistent/repo' });
    expect(result).toMatchObject({ branch: null, codes: ['preview_config_unreadable'] });
  });

  it('404s an unknown project', async () => {
    await request(setup({}).app).get('/api/projects/nope/finalize/qa-setup').expect(404);
    await request(setup({}).app).post('/api/projects/nope/qa/agent').expect(404);
  });
});

describe('POST /api/projects/:projectId/qa/agent', () => {
  it('adds the seeded QA agent', async () => {
    const { app, row, ensureQaAgents } = setup({ agents: [dev] });
    ensureQaAgents.mockImplementation(() => {
      row.agents.push(qaAgent);
      return true;
    });
    const res = await request(app).post('/api/projects/p1/qa/agent').expect(200);
    expect(res.body).toEqual({ agentId: 'p1-qa' });
    expect(ensureQaAgents).toHaveBeenCalledWith('p1');
  });

  it('409s when none could be added', async () => {
    const res = await request(setup({ agents: [] }).app).post('/api/projects/p1/qa/agent');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/could not be added/);
  });
});
