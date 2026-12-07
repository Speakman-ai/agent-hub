import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import createLocalProjectLinkRoutes from './local-project-link.js';
import { gatewayLinkFor } from '../hub-gateway.js';
import { setRemoteHubBridge, type RemoteHub, type RemoteHubBridge } from '../remote-hubs.js';
import type { Project } from '../types.js';

const SECRET = 'ahub_neverinaremoteurl0000';
const HOSTED = 'https://hub.example.com/git/acme.git';

const hub: RemoteHub = {
  id: 'h1',
  url: 'https://hub.example.com',
  label: 'hub.example.com',
  keyId: 'k1',
  keyPrefix: 'ahub_never',
  mintedByUs: false,
  user: null,
  addedAt: '2026-12-01T00:00:00.000Z',
  lastVerifiedAt: null,
  status: 'ok',
  statusMessage: null,
};

let dir: string;
let project: Project;
let prevBridge: RemoteHubBridge;
let prevMode: string | undefined;
let gitHostBody: Record<string, unknown>;
let projectsStatus: number;
let remoteEntry: Record<string, unknown>;
const saveProjects = vi.fn();
const broadcast = vi.fn();
const fetchMock = vi.fn();

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
}

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(
    createLocalProjectLinkRoutes({
      findProject: (id) => (id === project.id ? project : null),
      saveProjects,
      broadcast,
    }),
  );
  return app;
}

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  dir = mkdtempSync(path.join(tmpdir(), 'link-'));
  git('init', '-q');
  project = {
    id: 'local-acme',
    name: 'acme',
    cwd: dir,
    ahw: dir,
    workInPlace: true,
    agents: [],
  } as unknown as Project;
  saveProjects.mockReset();
  broadcast.mockReset();
  gitHostBody = {
    enabled: true,
    repoExists: true,
    cloneUrl: 'https://bob@hub.example.com/git/acme.git',
  };
  projectsStatus = 200;
  remoteEntry = { id: 'acme', name: 'Acme' };
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('X-API-Key')).toBe(SECRET);
    if (url === 'https://hub.example.com/api/projects') {
      return new Response(JSON.stringify([remoteEntry]), {
        status: projectsStatus,
      });
    }
    if (url === 'https://hub.example.com/api/projects/acme/git-host') {
      return new Response(JSON.stringify(gitHostBody), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  prevBridge = setRemoteHubBridge({
    available: () => true,
    request: (async (op: string) => {
      if (op === 'list') return [hub];
      if (op === 'getKey') return { url: hub.url, hubId: hub.id, key: SECRET };
      if (op === 'markSignedOut') return {};
      throw new Error(`unexpected op ${op}`);
    }) as RemoteHubBridge['request'],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setRemoteHubBridge(prevBridge);
  rmSync(dir, { recursive: true, force: true });
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

const linkUrl = '/api/local/projects/local-acme/remote-link';

describe('local project link routes', () => {
  it('refuses outside local mode', async () => {
    delete process.env.AGENT_HUB_MODE;
    const res = await request(makeApp())
      .put(linkUrl)
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('project_link_requires_local_mode');
    const check = await request(makeApp()).get(`${linkUrl}/check?hubId=h1&remoteProjectId=acme`);
    expect(check.status).toBe(400);
  });

  it('refuses a project that does not work in place', async () => {
    project.workInPlace = false;
    const res = await request(makeApp())
      .put(linkUrl)
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('not_work_in_place');
  });

  it('refuses agent callers on link', async () => {
    const res = await request(makeApp())
      .put(linkUrl)
      .set('X-Agent-Hub-Session-Id', 's1')
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(res.status).toBe(403);
  });

  it('refuses a folder that is not a git repo', async () => {
    rmSync(path.join(dir, '.git'), { recursive: true, force: true });
    const check = await request(makeApp()).get(`${linkUrl}/check?hubId=h1&remoteProjectId=acme`);
    expect(check.status).toBe(200);
    expect(check.body.verdict).toBe('not_git_repo');
    const res = await request(makeApp())
      .put(linkUrl)
      .send({
        hubId: 'h1',
        remoteProjectId: 'acme',
        gitRemote: { action: 'add', name: 'agenthub' },
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('not_git_repo');
    expect(project.remoteLink).toBeUndefined();
  });

  it('reports missing, then adds the remote with the plain URL only and links', async () => {
    git('remote', 'add', 'origin', 'https://github.com/acme/acme.git');
    const check = await request(makeApp()).get(`${linkUrl}/check?hubId=h1&remoteProjectId=acme`);
    expect(check.body).toMatchObject({
      verdict: 'missing',
      expectedUrl: HOSTED,
      suggestedRemoteName: 'agenthub',
      remoteProject: { id: 'acme', name: 'Acme' },
    });

    const refused = await request(makeApp())
      .put(linkUrl)
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('git_remote_missing');

    const res = await request(makeApp())
      .put(linkUrl)
      .send({
        hubId: 'h1',
        remoteProjectId: 'acme',
        gitRemote: { action: 'add', name: 'agenthub' },
      });
    expect(res.status).toBe(200);
    expect(res.body.remoteLink).toMatchObject({
      hubId: 'h1',
      hubUrl: 'https://hub.example.com',
      projectId: 'acme',
      projectName: 'Acme',
      gitRemoteName: 'agenthub',
    });
    expect(git('remote', 'get-url', 'agenthub').trim()).toBe(HOSTED);
    const config = readFileSync(path.join(dir, '.git', 'config'), 'utf8');
    expect(config).not.toContain(SECRET);
    expect(config).not.toContain('bob@');
    expect(project.remoteLink?.projectId).toBe('acme');
    expect(saveProjects).toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'projects_updated' }));
  });

  it('repoints an existing remote with set-url', async () => {
    git('remote', 'add', 'origin', 'https://github.com/acme/acme.git');
    const res = await request(makeApp())
      .put(linkUrl)
      .send({
        hubId: 'h1',
        remoteProjectId: 'acme',
        gitRemote: { action: 'set-url', name: 'origin' },
      });
    expect(res.status).toBe(200);
    expect(res.body.remoteLink.gitRemoteName).toBe('origin');
    expect(git('remote', 'get-url', 'origin').trim()).toBe(HOSTED);
  });

  it('links without changes when origin already points at the hosted repo', async () => {
    git('remote', 'add', 'origin', 'http://alice@HUB.example.com/git/acme');
    const res = await request(makeApp())
      .put(linkUrl)
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(res.status).toBe(200);
    expect(res.body.check.verdict).toBe('matched');
    expect(res.body.remoteLink.gitRemoteName).toBe('origin');
  });

  it('turns the Hub gateway on only when the link asks for it', async () => {
    git('remote', 'add', 'origin', HOSTED);
    const plain = await request(makeApp())
      .put(linkUrl)
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(plain.status).toBe(200);
    expect(plain.body.remoteLink.gateway).toBeUndefined();
    expect(gatewayLinkFor(project)).toBeNull();

    const served = await request(makeApp())
      .put(linkUrl)
      .send({ hubId: 'h1', remoteProjectId: 'acme', gateway: true });
    expect(served.status).toBe(200);
    expect(served.body.remoteLink.gateway).toBe(true);
    expect(gatewayLinkFor(project)?.projectId).toBe('acme');
  });

  it('does not offer to add a remote when the remote project has no hosted repo', async () => {
    gitHostBody = { enabled: true, repoExists: false, cloneUrl: null };
    const check = await request(makeApp()).get(`${linkUrl}/check?hubId=h1&remoteProjectId=acme`);
    expect(check.body.verdict).toBe('not_hosted');
    const res = await request(makeApp())
      .put(linkUrl)
      .send({
        hubId: 'h1',
        remoteProjectId: 'acme',
        gitRemote: { action: 'add', name: 'agenthub' },
      });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('not_hosted');
    expect(git('remote').trim()).toBe('');
  });

  it('refuses to link an already-matching remote when the Hub hosts no repo', async () => {
    git('remote', 'add', 'origin', HOSTED);
    gitHostBody = { enabled: true, repoExists: false, cloneUrl: null };
    const check = await request(makeApp()).get(`${linkUrl}/check?hubId=h1&remoteProjectId=acme`);
    expect(check.body.verdict).toBe('not_hosted');
    const res = await request(makeApp())
      .put(linkUrl)
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('not_hosted');
    expect(project.remoteLink).toBeUndefined();
    expect(saveProjects).not.toHaveBeenCalled();
  });

  it('reports signed_out when the Hub rejects the key', async () => {
    projectsStatus = 401;
    const res = await request(makeApp()).get(`${linkUrl}/check?hubId=h1&remoteProjectId=acme`);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('signed_out');
  });

  it('unlink clears the link and leaves the git remote', async () => {
    git('remote', 'add', 'origin', HOSTED);
    await request(makeApp()).put(linkUrl).send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(project.remoteLink).toBeDefined();
    saveProjects.mockReset();
    const res = await request(makeApp()).delete(linkUrl);
    expect(res.status).toBe(200);
    expect(project.remoteLink).toBeUndefined();
    expect(saveProjects).toHaveBeenCalled();
    expect(git('remote', 'get-url', 'origin').trim()).toBe(HOSTED);
  });

  describe('GitHub-hosted remote project', () => {
    beforeEach(() => {
      gitHostBody = { enabled: false, repoExists: false, cloneUrl: null };
      remoteEntry = { id: 'acme', name: 'Acme', githubRepo: 'Acme/Web' };
    });

    it('reports the GitHub source and matches an ssh remote', async () => {
      git('remote', 'add', 'origin', 'git@github.com:acme/web.git');
      const check = await request(makeApp()).get(`${linkUrl}/check?hubId=h1&remoteProjectId=acme`);
      expect(check.body).toMatchObject({
        verdict: 'matched',
        source: 'github',
        githubRepo: 'Acme/Web',
        matchedRemote: 'origin',
        expectedUrl: 'git@github.com:Acme/Web.git',
        github: {
          transport: 'ssh',
          urls: {
            https: 'https://github.com/Acme/Web.git',
            ssh: 'git@github.com:Acme/Web.git',
          },
        },
      });
      const res = await request(makeApp())
        .put(linkUrl)
        .send({ hubId: 'h1', remoteProjectId: 'acme' });
      expect(res.status).toBe(200);
      expect(project.remoteLink).toMatchObject({
        source: 'github',
        githubRepo: 'Acme/Web',
        gitRemoteName: 'origin',
      });
    });

    it('takes the repo from a github.com repoUrl when githubRepo is unset', async () => {
      remoteEntry = { id: 'acme', name: 'Acme', repoUrl: 'https://github.com/acme/web.git' };
      const check = await request(makeApp()).get(`${linkUrl}/check?hubId=h1&remoteProjectId=acme`);
      expect(check.body).toMatchObject({
        verdict: 'missing',
        source: 'github',
        githubRepo: 'acme/web',
        expectedUrl: 'https://github.com/acme/web.git',
      });
    });

    it('adds a missing remote in the transport the folder already uses', async () => {
      git('remote', 'add', 'fork', 'ssh://git@github.com/me/web.git');
      const res = await request(makeApp())
        .put(linkUrl)
        .send({ hubId: 'h1', remoteProjectId: 'acme', gitRemote: { action: 'add', name: 'up' } });
      expect(res.status).toBe(200);
      expect(git('remote', 'get-url', 'up').trim()).toBe('git@github.com:Acme/Web.git');
      expect(res.body.remoteLink).toMatchObject({ source: 'github', gitRemoteName: 'up' });
    });

    it('adds a missing remote over https by default, or the transport asked for', async () => {
      const res = await request(makeApp())
        .put(linkUrl)
        .send({
          hubId: 'h1',
          remoteProjectId: 'acme',
          gitRemote: { action: 'add', name: 'agenthub' },
        });
      expect(res.status).toBe(200);
      expect(git('remote', 'get-url', 'agenthub').trim()).toBe('https://github.com/Acme/Web.git');

      git('remote', 'remove', 'agenthub');
      delete project.remoteLink;
      const ssh = await request(makeApp())
        .put(linkUrl)
        .send({
          hubId: 'h1',
          remoteProjectId: 'acme',
          transport: 'ssh',
          gitRemote: { action: 'add', name: 'agenthub' },
        });
      expect(ssh.status).toBe(200);
      expect(git('remote', 'get-url', 'agenthub').trim()).toBe('git@github.com:Acme/Web.git');
    });

    it('prefers the Hub-hosted repo when the Hub hosts one too', async () => {
      gitHostBody = { enabled: true, repoExists: true, cloneUrl: HOSTED };
      git('remote', 'add', 'origin', 'git@github.com:acme/web.git');
      const check = await request(makeApp()).get(`${linkUrl}/check?hubId=h1&remoteProjectId=acme`);
      expect(check.body).toMatchObject({
        verdict: 'missing',
        source: 'hub',
        githubRepo: null,
        github: null,
        expectedUrl: HOSTED,
      });
    });

    it('is not_hosted, naming both options, when neither exists', async () => {
      remoteEntry = { id: 'acme', name: 'Acme', repoUrl: 'https://gitlab.com/acme/web.git' };
      const check = await request(makeApp()).get(`${linkUrl}/check?hubId=h1&remoteProjectId=acme`);
      expect(check.body.verdict).toBe('not_hosted');
      expect(check.body.source).toBeNull();
      expect(check.body.message).toMatch(/hosted on that Hub and no GitHub repository/);
    });
  });

  it('records a Hub source on Hub-hosted links', async () => {
    git('remote', 'add', 'origin', HOSTED);
    const res = await request(makeApp())
      .put(linkUrl)
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(res.body.remoteLink.source).toBe('hub');
    expect(res.body.remoteLink.githubRepo).toBeUndefined();
    expect(res.body.check.source).toBe('hub');
  });
});

describe('remote project repo source', () => {
  const url = '/api/local/remote-hubs/h1/projects/acme/repo-source';

  it('reports a Hub-hosted repo', async () => {
    const res = await request(makeApp()).get(url);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      remoteProject: { id: 'acme', name: 'Acme' },
      source: 'hub',
      githubRepo: null,
      githubUrls: null,
    });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
  });

  it('reports the GitHub repo with both clone URLs when the Hub hosts none', async () => {
    gitHostBody = { enabled: false };
    remoteEntry = { id: 'acme', name: 'Acme', githubRepo: 'Octo/acme' };
    const res = await request(makeApp()).get(url);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      source: 'github',
      githubRepo: 'Octo/acme',
      githubUrls: {
        https: 'https://github.com/Octo/acme.git',
        ssh: 'git@github.com:Octo/acme.git',
      },
    });
  });

  it('reports a null source when there is nothing to clone', async () => {
    gitHostBody = { enabled: false };
    const res = await request(makeApp()).get(url);
    expect(res.status).toBe(200);
    expect(res.body.source).toBeNull();
    expect(res.body.githubUrls).toBeNull();
  });

  it('refuses outside local mode, agent callers, and unknown Hubs', async () => {
    expect((await request(makeApp()).get(url).set('X-Agent-Hub-Session-Id', 's1')).status).toBe(
      403,
    );
    const unknown = await request(makeApp()).get(
      '/api/local/remote-hubs/nope/projects/acme/repo-source',
    );
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('unknown_hub');
    delete process.env.AGENT_HUB_MODE;
    expect((await request(makeApp()).get(url)).status).toBe(400);
  });
});
