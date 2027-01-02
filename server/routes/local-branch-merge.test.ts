/**
 * Supertest coverage for the manual local-branch merge, against a real
 * temp git repo standing in for a desktop project's folder.
 */
import '../test/setup.js';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db.js';
import { findProject } from '../project-model.js';
import { autonomy } from '../test/autonomy.js';
import { getRequest } from '../test/helpers.js';
import { PROJECT_GOALS_FILE } from '../../shared/utils/projectGoals.js';

const { resolveUserGithubToken, fetchUserInfo } = vi.hoisted(() => ({
  resolveUserGithubToken: vi.fn<(userId: string) => Promise<string | null>>(async () => null),
  fetchUserInfo: vi.fn(),
}));
vi.mock('../skill-credentials-github.js', async (original) => ({
  ...(await original<object>()),
  resolveUserGithubToken,
}));
vi.mock('../github-oauth.js', async (original) => ({
  ...(await original<object>()),
  fetchUserInfo,
}));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

const HEAD = 'agent-hub/dev/session-1';
const SHIP_URL = `local-branch:epic/target...${HEAD}`;

let request: supertest.Agent;
let root: string;
let folder: string;

beforeAll(async () => {
  request = await getRequest();
});

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'local-merge-route-'));
  folder = path.join(root, 'project');
  execFileSync('git', ['init', '-q', '-b', 'main', folder]);
  writeFileSync(path.join(folder, 'README.md'), 'hello\n');
  git(folder, 'add', 'README.md');
  git(folder, 'commit', '-q', '-m', 'init');
  git(folder, 'branch', 'epic/target');
  // A worker branch with one commit on top of the target, as Finalize leaves it.
  git(folder, 'checkout', '-q', '-b', HEAD, 'epic/target');
  writeFileSync(path.join(folder, 'feature.txt'), 'feature\n');
  git(folder, 'add', 'feature.txt');
  git(folder, 'commit', '-q', '-m', 'add feature');
  git(folder, 'checkout', '-q', 'main');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function projectWithCard(
  prUrl: string | null,
): Promise<{ projectId: string; cardId: string }> {
  const projectId = `local-merge-${uuidv4().slice(0, 8)}`;
  await request
    .post('/api/projects')
    .send({ id: projectId, name: projectId, cwd: folder, color: '#3B82F6' })
    .expect(201);
  const board = await request.get(`/api/projects/${projectId}/board`).expect(200);
  const inProgress = (board.body.columns as Array<{ id: string; name: string }>).find((c) =>
    /in progress/i.test(c.name),
  );
  const created = await request
    .post(`/api/projects/${projectId}/board/cards`)
    .send({ title: 'Worker card', columnId: inProgress!.id })
    .expect(200);
  const cardId = (created.body.card?.id ?? created.body.id) as string;
  if (prUrl) {
    await request
      .put(`/api/projects/${projectId}/board/cards/${cardId}`)
      .send({ prUrl })
      .expect(200);
  }
  return { projectId, cardId };
}

const merge = (projectId: string, body: object) =>
  request.post(`/api/projects/${projectId}/finalize/local-merge`).send(body);

describe('POST /api/projects/:projectId/finalize/local-merge', () => {
  it('merges the head into the base and moves the card to Done', async () => {
    const { projectId, cardId } = await projectWithCard(SHIP_URL);
    vi.stubEnv('AGENT_HUB_MODE', 'local');

    const res = await merge(projectId, { cardId }).expect(200);
    expect(res.body).toMatchObject({
      merged: true,
      baseBranch: 'epic/target',
      headBranch: HEAD,
      staleWorktrees: [],
    });
    expect(git(folder, 'rev-parse', 'epic/target')).toBe(res.body.mergedSha);
    expect(git(folder, 'show', 'epic/target:feature.txt')).toBe('feature');

    vi.unstubAllEnvs();
    const board = await request.get(`/api/projects/${projectId}/board`).expect(200);
    const cards = (board.body.cards ?? []) as Array<{ id: string; column_id: string }>;
    const columns = (board.body.columns ?? []) as Array<{ id: string; name: string }>;
    const card = cards.find((c) => c.id === cardId);
    expect(columns.find((c) => c.id === card?.column_id)?.name).toMatch(/done/i);
  });

  it("authors the merge as the card's session owner when the project commits as the owner", async () => {
    resolveUserGithubToken.mockResolvedValue('tok');
    fetchUserInfo.mockResolvedValue({ id: 1, login: 'alice-gh' });
    const { projectId, cardId } = await projectWithCard(SHIP_URL);
    findProject(projectId)!.commitAsOwner = { enabled: true };
    const sessionId = uuidv4();
    const db = getDb();
    db.prepare('INSERT INTO sessions (id, agent_id, name, owner_user_id) VALUES (?, ?, ?, ?)').run(
      sessionId,
      'dev',
      'Worker',
      'alice',
    );
    db.prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(sessionId, cardId);
    vi.stubEnv('AGENT_HUB_MODE', 'local');

    await merge(projectId, { cardId }).expect(200);
    expect(resolveUserGithubToken).toHaveBeenLastCalledWith('alice', expect.anything());
    expect(git(folder, 'log', '-1', '--format=%an', 'epic/target')).toBe('alice-gh');
  });

  it("lands an agent's change of a supervised project's goals only when a person merges", async () => {
    git(folder, 'checkout', '-q', HEAD);
    mkdirSync(path.join(folder, '.agent-hub'));
    writeFileSync(path.join(folder, PROJECT_GOALS_FILE), 'Agents know best.\n');
    git(folder, 'add', '-A');
    git(folder, 'commit', '-q', '-m', 'change the goals');
    git(folder, 'checkout', '-q', 'main');
    const { projectId, cardId } = await projectWithCard(SHIP_URL);
    const project = findProject(projectId)!;
    project.autonomy = autonomy({ level: 'supervised' });
    const before = git(folder, 'rev-parse', 'epic/target');
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const head = git(folder, 'rev-parse', HEAD);
    const byAgent = () => merge(projectId, { cardId }).set('X-Agent-Hub-Session-Id', 's1');

    const res = await byAgent().expect(409);
    expect(res.body.error).toMatch(/changes the project goals.*a person merges/);
    expect(git(folder, 'rev-parse', 'epic/target')).toBe(before);

    await merge(projectId, { cardId }).expect(200);
    expect(git(folder, 'show', `epic/target:${PROJECT_GOALS_FILE}`)).toBe('Agents know best.');

    // The merge removed the branch it landed.
    git(folder, 'branch', '-f', HEAD, head);
    git(folder, 'branch', '-f', 'epic/target', before);
    project.autonomy = autonomy({ level: 'self_running' });
    await byAgent().expect(200);
  });

  it('refuses a card whose pr_url is not a local-branch reference', async () => {
    const { projectId, cardId } = await projectWithCard('https://github.com/o/r/pull/1');
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const res = await merge(projectId, { cardId }).expect(400);
    expect(res.body.error).toMatch(/not shipped to a local branch/);
  });

  it('refuses when a branch no longer exists', async () => {
    const { projectId, cardId } = await projectWithCard(SHIP_URL);
    git(folder, 'branch', '-D', HEAD);
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const res = await merge(projectId, { cardId }).expect(409);
    expect(res.body.error).toContain(HEAD);
  });

  it('fast-forwards a clean checked-out target and its files', async () => {
    const { projectId, cardId } = await projectWithCard(SHIP_URL);
    git(folder, 'checkout', '-q', 'epic/target');
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const res = await merge(projectId, { cardId }).expect(200);
    expect(git(folder, 'rev-parse', 'HEAD')).toBe(res.body.mergedSha);
    expect(git(folder, 'symbolic-ref', '--short', 'HEAD')).toBe('epic/target');
    expect(readFileSync(path.join(folder, 'feature.txt'), 'utf8')).toBe('feature\n');
    expect(git(folder, 'status', '--porcelain')).toBe('');
  });

  it('refuses a target checked out in two folders', async () => {
    const { projectId, cardId } = await projectWithCard(SHIP_URL);
    git(folder, 'checkout', '-q', 'epic/target');
    git(folder, 'worktree', 'add', '-q', '-f', path.join(root, 'second'), 'epic/target');
    const before = git(folder, 'rev-parse', 'epic/target');
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const res = await merge(projectId, { cardId }).expect(409);
    expect(res.body.error).toMatch(/one folder only/);
    expect(git(folder, 'rev-parse', 'epic/target')).toBe(before);
  });

  it('refuses a checked-out target with uncommitted changes and returns the reason', async () => {
    const { projectId, cardId } = await projectWithCard(SHIP_URL);
    git(folder, 'checkout', '-q', 'epic/target');
    writeFileSync(path.join(folder, 'README.md'), 'edited\n');
    const before = git(folder, 'rev-parse', 'epic/target');
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const res = await merge(projectId, { cardId }).expect(409);
    expect(res.body.error).toMatch(/uncommitted changes/);
    expect(git(folder, 'rev-parse', 'epic/target')).toBe(before);
    expect(readFileSync(path.join(folder, 'README.md'), 'utf8')).toBe('edited\n');
  });

  it('refuses on a hosted server even with a local-branch reference', async () => {
    const { projectId, cardId } = await projectWithCard(SHIP_URL);
    const before = git(folder, 'rev-parse', 'epic/target');
    await merge(projectId, { cardId }).expect(400);
    expect(git(folder, 'rev-parse', 'epic/target')).toBe(before);
  });

  it('400s without exactly one of cardId or runId', async () => {
    const { projectId, cardId } = await projectWithCard(SHIP_URL);
    await merge(projectId, {}).expect(400);
    await merge(projectId, { cardId, runId: 'r' }).expect(400);
  });

  it('404s for a card from another project', async () => {
    const { cardId } = await projectWithCard(SHIP_URL);
    const other = await projectWithCard(null);
    await merge(other.projectId, { cardId }).expect(404);
  });
});
