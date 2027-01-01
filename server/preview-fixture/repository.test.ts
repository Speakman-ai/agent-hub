import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type supertest from 'supertest';
import { createProject, getRequest } from '../test/helpers.js';
import { hasGithubChecksum } from '../security-audit/github-token-samples.mjs';
import {
  ENCODED_TOKEN_LINE,
  ENCODED_TOKEN_SOURCE,
  ENCODED_TOKEN_TEST,
  FIXTURE_PULL_REQUEST,
  seedFixtureRepository,
  VULNERABLE_LOCKFILE,
} from './repository.js';
import type { HubRequest } from './seed.js';

let request: supertest.Agent;
let cwd: string;

const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const hub: HubRequest = async (method, url, body) => {
  const req = request[method.toLowerCase() as 'get' | 'post' | 'put'](url);
  const res = await (body && 'json' in body ? req.send(body.json as object) : req);
  return { status: res.status, body: res.body };
};

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'fixture-repo-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T');
  git('config', 'user.email', 't@example.com');
  writeFileSync(path.join(cwd, 'a.txt'), '1\n');
  git('add', '.');
  git('commit', '-q', '-m', 'Checkout');
});

afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('preview fixture repository', () => {
  it('gives the Pull requests page an open pull request, once', async () => {
    const project = await createProject({ cwd });
    const projectId = project.id as string;
    const seed = () => seedFixtureRepository({ request: hub, projectId, cwd, pollMs: 20 });

    await request.get(`/api/projects/${projectId}/pulls`).expect(400);
    expect(await seed()).toBe(true);
    expect(await seed()).toBe(false);

    const { body } = await request.get(`/api/projects/${projectId}/pulls`).expect(200);
    expect(body.pulls.map((p: { title: string }) => p.title)).toEqual([FIXTURE_PULL_REQUEST.title]);
    expect(git('diff', '--name-only', 'main', FIXTURE_PULL_REQUEST.headBranch)).toBe(
      'docs/board-card-order.md',
    );
    expect(git('status', '--porcelain')).toBe('');
  }, 30_000);

  it('puts a lockfile with a vulnerable dependency on main, once', async () => {
    const project = await createProject({ cwd });
    const projectId = project.id as string;
    expect(await seedFixtureRepository({ request: hub, projectId, cwd, pollMs: 20 })).toBe(true);

    const lock = JSON.parse(git('show', `main:${VULNERABLE_LOCKFILE}`));
    expect(lock.packages['node_modules/lodash'].version).toBe('4.17.11');
    expect(git('log', '--format=%s', '-1', 'main')).toMatch(/vulnerable dependency/);
    expect(git('status', '--porcelain')).toBe('');
    // The pull request branch starts from it, so its diff stays one file.
    expect(git('diff', '--name-only', 'main', FIXTURE_PULL_REQUEST.headBranch)).toBe(
      'docs/board-card-order.md',
    );
  }, 30_000);

  it('puts GitHub tokens on main that show only once decoded', async () => {
    const project = await createProject({ cwd });
    const projectId = project.id as string;
    expect(await seedFixtureRepository({ request: hub, projectId, cwd, pollMs: 20 })).toBe(true);

    for (const [file, login] of [
      [ENCODED_TOKEN_SOURCE, ''],
      [ENCODED_TOKEN_TEST, 'x-access-token:'],
    ] as const) {
      const text = git('show', `main:${file}`);
      const line = text.split('\n')[ENCODED_TOKEN_LINE - 1]!;
      const decoded = Buffer.from(/[\w+/]{40,}=*/.exec(line)![0], 'base64').toString();
      expect(decoded.startsWith(login)).toBe(true);
      // Compared as a boolean, so a failure prints no token.
      expect(hasGithubChecksum(decoded.slice(login.length))).toBe(true);
      expect(/gh[pousr]_/.test(text)).toBe(false);
    }
    expect(git('status', '--porcelain')).toBe('');
  }, 30_000);

  it('leaves a checkout that has an origin alone', async () => {
    const origin = 'https://hub.example.com/git/real.git';
    git('remote', 'add', 'origin', origin);
    const project = await createProject({ cwd });
    const projectId = project.id as string;

    expect(await seedFixtureRepository({ request: hub, projectId, cwd })).toBe(false);
    expect(git('remote', 'get-url', 'origin')).toBe(origin);
    expect(git('branch', '--list', FIXTURE_PULL_REQUEST.headBranch)).toBe('');
    const { body } = await request.get(`/api/projects/${projectId}/git-host`).expect(200);
    expect(body.enabled).toBe(false);
  });
});
