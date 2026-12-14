import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import createLocalProjectLinkRoutes from './local-project-link.js';
import { getDb } from '../db.js';
import { getLinkTransfer } from '../project-link-transfer.js';
import { gatewayLinkFor } from '../hub-gateway.js';
import { buildLinkedProjectRow } from '../linked-project-row.js';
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
let remoteEntries: Record<string, unknown>[] | null;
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
  getLinkTransfer(project.id);
  getDb().exec(
    'DELETE FROM project_link_transfers; DELETE FROM project_link_transfer_agents; DELETE FROM project_link_transfer_lines',
  );
  saveProjects.mockReset();
  broadcast.mockReset();
  gitHostBody = {
    enabled: true,
    repoExists: true,
    cloneUrl: 'https://bob@hub.example.com/git/acme.git',
  };
  projectsStatus = 200;
  remoteEntry = { id: 'acme', name: 'Acme' };
  remoteEntries = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get('X-API-Key')).toBe(SECRET);
    if (url.endsWith('/transfer/import')) {
      let body = '';
      for await (const chunk of init?.body as unknown as AsyncIterable<string>) body += chunk;
      return Response.json({
        bundleId: JSON.parse(body.split('\n')[0]).bundleId,
        status: 'completed',
      });
    }
    if (url === 'https://hub.example.com/api/projects') {
      return new Response(JSON.stringify(remoteEntries ?? [remoteEntry]), {
        status: projectsStatus,
      });
    }
    if (/^https:\/\/hub\.example\.com\/api\/projects\/[^/]+\/git-host$/.test(url)) {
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
      if (op === 'runnerMachine') return null;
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
  it('uploads before switching ownership and persists a read-only local archive', async () => {
    git('remote', 'add', 'origin', HOSTED);
    const res = await request(makeApp())
      .put(linkUrl)
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(res.status).toBe(200);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/transfer/import'))).toBe(
      true,
    );
    expect(project.remoteLink?.gateway).toBe(true);
    expect(getLinkTransfer(project.id)?.phase).toBe('archived');
    const status = await request(makeApp()).get(`${linkUrl}/status`);
    expect(status.status).toBe(200);
    expect(status.body.transfer).toMatchObject({
      phase: 'archived',
      bundleId: project.remoteLink?.archiveBundleId,
    });
  });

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

  it('always turns on the Hub gateway after upload, including for legacy callers', async () => {
    git('remote', 'add', 'origin', HOSTED);
    const plain = await request(makeApp())
      .put(linkUrl)
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(plain.status).toBe(200);
    expect(plain.body.remoteLink.gateway).toBe(true);
    expect(gatewayLinkFor(project)?.projectId).toBe('acme');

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

  it('does not expose an obsolete archive through the legacy unlink endpoint', async () => {
    git('remote', 'add', 'origin', HOSTED);
    await request(makeApp()).put(linkUrl).send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(project.remoteLink).toBeDefined();
    saveProjects.mockReset();
    const res = await request(makeApp()).delete(linkUrl);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('download_required');
    expect(project.remoteLink).toBeDefined();
    expect(saveProjects).not.toHaveBeenCalled();
    expect(git('remote', 'get-url', 'origin').trim()).toBe(HOSTED);
  });

  it('keeps the project linked when the unlink download fails', async () => {
    git('remote', 'add', 'origin', HOSTED);
    await request(makeApp()).put(linkUrl).send({ hubId: 'h1', remoteProjectId: 'acme' });
    const linked = project.remoteLink;
    expect(linked).toBeDefined();
    saveProjects.mockReset();
    const res = await request(makeApp()).post(`${linkUrl}/unlink`);
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('download_failed');
    expect(project.remoteLink).toEqual(linked);
    expect(saveProjects).not.toHaveBeenCalled();
  });

  it('refuses unlink with download for a project that is not linked', async () => {
    const res = await request(makeApp()).post(`${linkUrl}/unlink`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('not_linked');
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
      getDb().exec(
        'DELETE FROM project_link_transfers; DELETE FROM project_link_transfer_agents; DELETE FROM project_link_transfer_lines',
      );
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

describe('POST /api/local/linked-projects', () => {
  let projects: Project[];

  function makeCreateApp(opts: { real?: boolean; takenAgents?: string[] } = {}) {
    const app = express();
    app.use(express.json());
    app.use(
      createLocalProjectLinkRoutes({
        findProject: (id) => projects.find((p) => p.id === id) ?? null,
        getProjects: () => projects,
        findAgent: (id) => (opts.takenAgents?.includes(id) ? ({ id } as never) : null),
        saveProjects,
        broadcast,
        buildProject: opts.real
          ? buildLinkedProjectRow
          : (row) =>
              ({
                id: row.id,
                name: row.name,
                cwd: row.cwd,
                ahw: `/data/${row.id}`,
                agents: [{ id: `${row.id}-dev`, role: 'dev', engine: row.engine }],
              }) as unknown as Project,
      }),
    );
    return app;
  }

  beforeEach(() => {
    projects = [];
  });

  it('adds a folderless project linked through the gateway', async () => {
    const res = await request(makeCreateApp())
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(true);
    expect(projects).toHaveLength(1);
    const added = projects[0];
    expect(added.id).toBe('acme');
    expect(added.name).toBe('Acme');
    expect(added.cwd).toBe('');
    expect(added.remoteLink).toMatchObject({
      hubId: 'h1',
      hubUrl: 'https://hub.example.com',
      projectId: 'acme',
      gateway: true,
      gitRemoteName: '',
      source: 'hub',
    });
    expect(gatewayLinkFor(added)?.projectId).toBe('acme');
    expect(saveProjects).toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'projects_updated' }));
  });

  it('refuses a second add of the same Hub project', async () => {
    const app = makeCreateApp();
    await request(app)
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    const again = await request(app)
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('already_added');
    expect(again.body.projectId).toBe('acme');
    expect(projects).toHaveLength(1);
  });

  it("names the local dev agent after the Hub project's dev agent", async () => {
    remoteEntry = {
      id: 'acmeapp',
      name: 'Acme App',
      agents: [
        { id: 'acme-app-qa', role: 'qa' },
        { id: 'acme-app-dev', role: 'dev' },
      ],
    };
    const res = await request(makeCreateApp({ real: true }))
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acmeapp' });
    expect(res.status).toBe(201);
    expect(res.body.project.id).toBe('acmeapp');
    expect(res.body.project.agents.map((a: { id: string }) => a.id)).toEqual(['acme-app-dev']);
  });

  it('falls back to <project>-dev when the Hub dev agent id is taken locally', async () => {
    remoteEntry = {
      id: 'acmeapp',
      name: 'Acme App',
      agents: [{ id: 'acme-app-dev', role: 'dev' }],
    };
    const res = await request(makeCreateApp({ real: true, takenAgents: ['acme-app-dev'] }))
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acmeapp' });
    expect(res.status).toBe(201);
    expect(res.body.project.agents.map((a: { id: string }) => a.id)).toEqual(['acmeapp-dev']);
  });

  it('picks a free id when the remote id is taken locally', async () => {
    projects.push({ id: 'acme', name: 'other', cwd: '/x', agents: [] } as unknown as Project);
    const res = await request(makeCreateApp())
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(res.status).toBe(201);
    expect(res.body.project.id).toBe('acme-2');
  });

  it('refuses a project the user cannot see on the Hub', async () => {
    const res = await request(makeCreateApp())
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'secret' });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('unknown_remote_project');
    expect(projects).toHaveLength(0);
  });

  it('refuses a signed-out Hub', async () => {
    setRemoteHubBridge({
      available: () => true,
      request: (async (op: string) => {
        if (op === 'list') return [{ ...hub, status: 'signed_out' }];
        throw new Error(`unexpected op ${op}`);
      }) as RemoteHubBridge['request'],
    });
    const res = await request(makeCreateApp())
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('signed_out');
  });

  it('adds with a folder whose remote matches the Hub repo', async () => {
    git('remote', 'add', 'origin', HOSTED);
    const res = await request(makeCreateApp())
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acme', folder: dir });
    expect(res.status).toBe(201);
    expect(projects[0].cwd).toBe(path.resolve(dir));
    expect(projects[0].workInPlace).toBe(true);
    expect(projects[0].remoteLink?.gitRemoteName).toBe('origin');
  });

  it('refuses a folder whose remote does not match, and adds nothing', async () => {
    git('remote', 'add', 'origin', 'https://github.com/someone/else.git');
    const res = await request(makeCreateApp())
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acme', folder: dir });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('git_remote_missing');
    expect(res.body.check.verdict).toBe('missing');
    expect(projects).toHaveLength(0);
  });

  it('refuses a folder that is not a git repo', async () => {
    rmSync(path.join(dir, '.git'), { recursive: true, force: true });
    const res = await request(makeCreateApp())
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acme', folder: dir });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('not_git_repo');
    expect(projects).toHaveLength(0);
  });

  it('refuses a folder another project already uses', async () => {
    git('remote', 'add', 'origin', HOSTED);
    projects.push({ id: 'mine', name: 'Mine', cwd: dir, agents: [] } as unknown as Project);
    const res = await request(makeCreateApp())
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acme', folder: dir });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('folder_in_use');
    expect(res.body.projectId).toBe('mine');
  });

  it('attaches a folder to the project added without one', async () => {
    const app = makeCreateApp();
    await request(app)
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    git('remote', 'add', 'origin', HOSTED);
    const res = await request(app)
      .post('/api/local/linked-projects')
      .send({ hubId: 'h1', remoteProjectId: 'acme', folder: dir });
    expect(res.status).toBe(200);
    expect(res.body.created).toBe(false);
    expect(projects).toHaveLength(1);
    expect(projects[0].cwd).toBe(path.resolve(dir));
    expect(projects[0].remoteLink?.gateway).toBe(true);
  });

  it('adds one row when the same project is added twice at once', async () => {
    git('remote', 'add', 'origin', HOSTED);
    const app = makeCreateApp();
    const [a, b] = await Promise.all([
      request(app)
        .post('/api/local/linked-projects')
        .send({ hubId: 'h1', remoteProjectId: 'acme', folder: dir }),
      request(app)
        .post('/api/local/linked-projects')
        .send({ hubId: 'h1', remoteProjectId: 'acme', folder: dir }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a.body.code, b.body.code]).toContain('already_added');
    expect(projects).toHaveLength(1);
  });

  it('gives a folder to one project when two Hub projects claim it at once', async () => {
    // Two Hub projects naming the same GitHub repo: the folder matches both.
    git('remote', 'add', 'origin', 'https://github.com/octo/acme.git');
    gitHostBody = { enabled: false };
    remoteEntries = [
      { id: 'acme', name: 'Acme', githubRepo: 'octo/acme' },
      { id: 'beta', name: 'Beta', githubRepo: 'octo/acme' },
    ];
    const app = makeCreateApp();
    const [a, b] = await Promise.all([
      request(app)
        .post('/api/local/linked-projects')
        .send({ hubId: 'h1', remoteProjectId: 'acme', folder: dir }),
      request(app)
        .post('/api/local/linked-projects')
        .send({ hubId: 'h1', remoteProjectId: 'beta', folder: dir }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a.body.code, b.body.code]).toContain('folder_in_use');
    expect(projects).toHaveLength(1);
  });

  it('refuses agent callers', async () => {
    const res = await request(makeCreateApp())
      .post('/api/local/linked-projects')
      .set('X-Agent-Hub-Session-Id', 's1')
      .send({ hubId: 'h1', remoteProjectId: 'acme' });
    expect(res.status).toBe(403);
  });
});
