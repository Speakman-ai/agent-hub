import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import {
  LOCAL_SESSION_ALLOWED_CHANNEL,
  LOCAL_SESSION_STATUS_CHANNEL,
  PREPARE_LOCAL_SESSION_CHANNEL,
  authorizeLocalSessionStatus,
  authorizeStartLocalSession,
  createLocalServerApi,
  isAllowedBridgeOrigin,
  localSessionStatus,
  prepareLocalSession,
  type BridgeDeps,
  type LinkCheckResult,
  type LocalProject,
  type RemoteRepoSourceInfo,
} from './local-session-bridge.js';

const HUB = 'https://hub.example.com';
const LOCAL = ['http://localhost:3051', 'http://127.0.0.1:3051', 'http://localhost:3050'];
const gate = { remoteBases: [HUB, 'https://other.example.com/prefix'], localOrigins: LOCAL };

describe('origin gating', () => {
  it('allows a configured remote Hub', () => {
    expect(isAllowedBridgeOrigin(HUB, gate)).toBe(true);
    expect(isAllowedBridgeOrigin('https://other.example.com', gate)).toBe(true);
  });

  it('rejects the local UI, unknown origins and non-http pages', () => {
    expect(isAllowedBridgeOrigin('http://localhost:3051', gate)).toBe(false);
    expect(
      isAllowedBridgeOrigin('http://localhost:3051', {
        ...gate,
        remoteBases: ['http://localhost:3051'],
      }),
    ).toBe(false);
    expect(isAllowedBridgeOrigin('https://evil.example.com', gate)).toBe(false);
    expect(isAllowedBridgeOrigin('file://', gate)).toBe(false);
    expect(isAllowedBridgeOrigin('null', gate)).toBe(false);
    expect(isAllowedBridgeOrigin(undefined, gate)).toBe(false);
  });

  it('only lets a Hub ask about its own projects', () => {
    expect(
      authorizeStartLocalSession(
        HUB,
        { hubUrl: 'https://other.example.com/prefix', projectId: 'p' },
        gate,
      ),
    ).toEqual({ ok: false, error: expect.stringContaining('its own projects') });
    expect(authorizeStartLocalSession(HUB, { hubUrl: `${HUB}/`, projectId: 'p' }, gate)).toEqual({
      ok: true,
      value: { hubUrl: HUB, projectId: 'p', agentId: null, projectName: null },
    });
  });

  it('validates the inputs', () => {
    expect(authorizeStartLocalSession(HUB, null, gate).ok).toBe(false);
    expect(
      authorizeStartLocalSession(HUB, { hubUrl: 'javascript:1', projectId: 'p' }, gate).ok,
    ).toBe(false);
    expect(authorizeStartLocalSession(HUB, { hubUrl: HUB, projectId: '../x' }, gate).ok).toBe(
      false,
    );
    expect(
      authorizeStartLocalSession(HUB, { hubUrl: HUB, projectId: 'p', agentId: 3 }, gate).ok,
    ).toBe(false);
  });

  it('preload exposes prepareLocalSession only when main allows the page', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.join(here, 'preload.cjs'), 'utf8');
    const run = (allowed: boolean) => {
      let api: Record<string, unknown> = {};
      const invoke = vi.fn();
      const electron = {
        contextBridge: {
          exposeInMainWorld: (_k: string, v: Record<string, unknown>) => {
            api = v;
          },
        },
        ipcRenderer: {
          invoke,
          on: vi.fn(),
          send: vi.fn(),
          removeListener: vi.fn(),
          sendSync: (channel: string) =>
            channel === LOCAL_SESSION_ALLOWED_CHANNEL ? allowed : null,
        },
      };
      new Function('require', 'process', src)(() => electron, { platform: 'darwin' });
      return { api, invoke };
    };

    const denied = run(false).api;
    expect('prepareLocalSession' in denied).toBe(false);
    expect('localSessionStatus' in denied).toBe(false);
    const { api, invoke } = run(true);
    (api.prepareLocalSession as (p: unknown) => void)({ hubUrl: HUB, projectId: 'p' });
    expect(invoke).toHaveBeenCalledWith(PREPARE_LOCAL_SESSION_CHANNEL, {
      hubUrl: HUB,
      projectId: 'p',
    });
    (api.localSessionStatus as (p: unknown) => void)({ hubUrl: HUB, projectId: 'p' });
    expect(invoke).toHaveBeenCalledWith(LOCAL_SESSION_STATUS_CHANNEL, {
      hubUrl: HUB,
      projectId: 'p',
    });
  });

  it('gates the status call like starting a session', () => {
    expect(authorizeLocalSessionStatus(HUB, { hubUrl: HUB, projectId: 'p' }, gate)).toEqual({
      ok: true,
      value: { hubUrl: HUB, projectId: 'p' },
    });
    expect(
      authorizeLocalSessionStatus('http://localhost:3051', { hubUrl: HUB, projectId: 'p' }, gate)
        .ok,
    ).toBe(false);
    expect(
      authorizeLocalSessionStatus(
        HUB,
        { hubUrl: 'https://other.example.com/prefix', projectId: 'p' },
        gate,
      ).ok,
    ).toBe(false);
    expect(authorizeLocalSessionStatus(HUB, { hubUrl: HUB, projectId: '../x' }, gate).ok).toBe(
      false,
    );
  });
});

const REQ = { hubUrl: HUB, projectId: 'remote-app', agentId: null, projectName: 'Remote App' };

function check(verdict: LinkCheckResult['verdict']): LinkCheckResult {
  return {
    verdict,
    expectedUrl: `${HUB}/git/remote-app.git`,
    suggestedRemoteName: 'agenthub',
    remoteProject: { id: 'remote-app', name: 'Remote App' },
    message: `verdict ${verdict}`,
  };
}

function project(over: Partial<LocalProject> = {}): LocalProject {
  return {
    id: 'app',
    cwd: '/work/app',
    agents: [
      { id: 'app-dev', role: 'dev' },
      { id: 'app-qa', role: 'qa' },
    ],
    ...over,
  };
}

function makeDeps(
  over: { projects?: LocalProject[]; created?: boolean; verdict?: LinkCheckResult['verdict'] } = {},
) {
  const opened = project();
  const deps = {
    api: {
      listProjects: vi.fn(async () => over.projects ?? []),
      openFolder: vi.fn(async () => ({ project: opened, created: over.created ?? true })),
      deleteProject: vi.fn(async () => {}),
      checkLink: vi.fn(async () => check(over.verdict ?? 'matched')),
      repoSource: vi.fn(
        async (): Promise<RemoteRepoSourceInfo> => ({
          remoteProject: { id: 'remote-app', name: 'Remote App' },
          source: 'hub',
        }),
      ),
      link: vi.fn(async () => {}),
    },
    hubs: {
      list: vi.fn(() => [{ id: 'hub-1', url: HUB, status: 'ok' }]),
      candidates: vi.fn(() => [] as Array<{ url: string }>),
      addReuse: vi.fn(async () => ({ hub: { id: 'hub-2', url: HUB, status: 'ok' } })),
    },
    dialogs: {
      chooseFolderSource: vi.fn(async () => 'pick' as 'pick' | 'clone' | null),
      pickFolder: vi.fn(async () => '/work/app' as string | null),
      confirmAddRemote: vi.fn(async () => true),
      confirmAllowLocalSessions: vi.fn(async () => true),
    },
    cloneRepo: vi.fn(
      async (
        _args: Parameters<BridgeDeps['cloneRepo']>[0],
      ): Promise<{ ok: true; path: string } | { ok: false; error: string }> => ({
        ok: true,
        path: '/work/app',
      }),
    ),
    progress: vi.fn(),
    runner: {
      machineId: vi.fn(() => 'mac-1'),
      machineName: vi.fn(() => 'Alice Mac'),
      isAllowed: vi.fn(() => true),
      allow: vi.fn(),
      refreshFolders: vi.fn(async () => {}),
    },
  } satisfies BridgeDeps;
  return deps;
}

describe('link resolution', () => {
  it('starts a project added from a Hub without a folder without asking for one', async () => {
    const folderless = project({
      id: 'remote-app',
      cwd: '',
      remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'remote-app' },
    });
    const deps = makeDeps({ projects: [folderless] });
    expect(await localSessionStatus(deps, REQ)).toEqual({ linked: true, folderName: 'remote-app' });
    const result = await prepareLocalSession(deps, REQ);
    expect(result).toMatchObject({ ok: true, folderName: 'remote-app' });
    expect(deps.dialogs.chooseFolderSource).not.toHaveBeenCalled();
    expect(deps.dialogs.pickFolder).not.toHaveBeenCalled();
    expect(deps.api.openFolder).not.toHaveBeenCalled();
  });

  it('uses an existing link without asking for a folder', async () => {
    const linked = project({
      remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'remote-app' },
    });
    const deps = makeDeps({ projects: [project({ id: 'x', cwd: '/x' }), linked] });
    const result = await prepareLocalSession(deps, REQ);
    expect(result).toEqual({
      ok: true,
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      folderName: 'app',
    });
    expect(deps.dialogs.pickFolder).not.toHaveBeenCalled();
    expect(deps.runner.refreshFolders).toHaveBeenCalled();
  });

  it('asks to allow local sessions when they are off, then turns them on and continues', async () => {
    const deps = makeDeps();
    deps.runner.isAllowed.mockReturnValue(false);
    const result = await prepareLocalSession(deps, REQ);
    expect(deps.dialogs.confirmAllowLocalSessions).toHaveBeenCalledWith({
      hubHost: 'hub.example.com',
    });
    expect(deps.runner.allow).toHaveBeenCalledWith(HUB);
    expect(result.ok).toBe(true);
  });

  it('stops before touching folders when the user declines to allow local sessions', async () => {
    const deps = makeDeps();
    deps.runner.isAllowed.mockReturnValue(false);
    deps.dialogs.confirmAllowLocalSessions.mockResolvedValue(false);
    const result = await prepareLocalSession(deps, REQ);
    expect(result).toMatchObject({ ok: false, cancelled: true });
    expect(deps.runner.allow).not.toHaveBeenCalled();
    expect(deps.dialogs.chooseFolderSource).not.toHaveBeenCalled();
    expect(deps.api.listProjects).not.toHaveBeenCalled();
  });

  it('refuses to allow local sessions for a public Hub over plain HTTP, without asking', async () => {
    const deps = makeDeps();
    deps.runner.isAllowed.mockReturnValue(false);
    const result = await prepareLocalSession(deps, { ...REQ, hubUrl: 'http://hub.example.com' });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/HTTPS/) });
    expect(deps.dialogs.confirmAllowLocalSessions).not.toHaveBeenCalled();
    expect(deps.runner.allow).not.toHaveBeenCalled();
  });

  it('does not ask again when local sessions are already on', async () => {
    const deps = makeDeps();
    expect((await prepareLocalSession(deps, REQ)).ok).toBe(true);
    expect(deps.dialogs.confirmAllowLocalSessions).not.toHaveBeenCalled();
    expect(deps.runner.allow).not.toHaveBeenCalled();
  });

  it('does not match a link to the same project id on another Hub', async () => {
    const OTHER = 'https://other.example.com';
    const onOther = project({
      id: 'b-app',
      cwd: '/work/b-app',
      remoteLink: { hubId: 'hub-b', hubUrl: OTHER, projectId: 'remote-app' },
    });
    const deps = makeDeps({ projects: [onOther] });
    deps.hubs.list.mockReturnValue([
      { id: 'hub-1', url: HUB, status: 'ok' },
      { id: 'hub-b', url: OTHER, status: 'ok' },
    ]);
    expect((await prepareLocalSession(deps, REQ)).ok).toBe(true);
    expect(deps.dialogs.pickFolder).toHaveBeenCalled();
    expect(deps.api.link).toHaveBeenCalled();
  });

  it('matches a link by Hub URL when the keystore id changed', async () => {
    const linked = project({
      remoteLink: { hubId: 'gone', hubUrl: `${HUB}/`, projectId: 'remote-app' },
    });
    const deps = makeDeps({ projects: [linked] });
    expect((await prepareLocalSession(deps, REQ)).ok).toBe(true);
    expect(deps.dialogs.pickFolder).not.toHaveBeenCalled();
  });

  it('with no link, picks a folder and links it', async () => {
    const deps = makeDeps();
    const result = await prepareLocalSession(deps, REQ);
    expect(result.ok).toBe(true);
    expect(deps.dialogs.pickFolder).toHaveBeenCalledWith(expect.stringContaining('Remote App'));
    expect(deps.api.openFolder).toHaveBeenCalledWith('/work/app');
    expect(deps.api.checkLink).toHaveBeenCalledWith('app', 'hub-1', 'remote-app');
    expect(deps.api.link).toHaveBeenCalledWith('app', {
      hubId: 'hub-1',
      remoteProjectId: 'remote-app',
    });
    expect(deps.api.deleteProject).not.toHaveBeenCalled();
  });

  it('stops quietly when the picker is cancelled', async () => {
    const deps = makeDeps();
    deps.dialogs.pickFolder.mockResolvedValueOnce(null);
    expect(await prepareLocalSession(deps, REQ)).toMatchObject({ ok: false, cancelled: true });
    expect(deps.api.openFolder).not.toHaveBeenCalled();
    expect(deps.runner.refreshFolders).not.toHaveBeenCalled();
  });

  it.each(['not_git_repo', 'not_hosted'] as const)(
    'aborts on %s and removes the new project',
    async (verdict) => {
      const deps = makeDeps({ verdict });
      expect(await prepareLocalSession(deps, REQ)).toEqual({
        ok: false,
        error: `verdict ${verdict}`,
      });
      expect(deps.api.link).not.toHaveBeenCalled();
      expect(deps.api.deleteProject).toHaveBeenCalledWith('app');
      expect(deps.runner.refreshFolders).not.toHaveBeenCalled();
    },
  );

  it('keeps a project that existed before when aborting', async () => {
    const deps = makeDeps({ verdict: 'not_git_repo', created: false });
    expect((await prepareLocalSession(deps, REQ)).ok).toBe(false);
    expect(deps.api.deleteProject).not.toHaveBeenCalled();
  });

  it('adds the git remote only after the user confirms', async () => {
    const deps = makeDeps({ verdict: 'missing' });
    expect((await prepareLocalSession(deps, REQ)).ok).toBe(true);
    expect(deps.dialogs.confirmAddRemote).toHaveBeenCalledWith({
      projectName: 'Remote App',
      remoteName: 'agenthub',
      url: `${HUB}/git/remote-app.git`,
      folder: '/work/app',
    });
    expect(deps.api.link).toHaveBeenCalledWith('app', {
      hubId: 'hub-1',
      remoteProjectId: 'remote-app',
      gitRemote: { action: 'add', name: 'agenthub' },
    });
  });

  it('declining the remote leaves nothing linked', async () => {
    const deps = makeDeps({ verdict: 'missing' });
    deps.dialogs.confirmAddRemote.mockResolvedValueOnce(false);
    expect(await prepareLocalSession(deps, REQ)).toMatchObject({ ok: false, cancelled: true });
    expect(deps.api.link).not.toHaveBeenCalled();
    expect(deps.api.deleteProject).toHaveBeenCalledWith('app');
  });

  it('removes the new project when linking fails', async () => {
    const deps = makeDeps();
    deps.api.link.mockRejectedValueOnce(new Error('git remote add failed'));
    expect(await prepareLocalSession(deps, REQ)).toEqual({
      ok: false,
      error: 'git remote add failed',
    });
    expect(deps.api.deleteProject).toHaveBeenCalledWith('app');
  });

  it('refuses a folder already linked to another remote project', async () => {
    const deps = makeDeps({ created: false });
    deps.api.openFolder.mockResolvedValueOnce({
      project: project({ remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'elsewhere' } }),
      created: false,
    });
    const result = await prepareLocalSession(deps, REQ);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('already linked to elsewhere'),
    });
    expect(deps.api.checkLink).not.toHaveBeenCalled();
  });

  it('signs in with a saved remote sign-in when the Hub is not in the keystore', async () => {
    const deps = makeDeps();
    deps.hubs.list.mockReturnValue([]);
    deps.hubs.candidates.mockReturnValue([{ url: HUB }]);
    expect((await prepareLocalSession(deps, REQ)).ok).toBe(true);
    expect(deps.hubs.addReuse).toHaveBeenCalledWith({ url: HUB });
    expect(deps.api.checkLink).toHaveBeenCalledWith('app', 'hub-2', 'remote-app');
  });

  it('asks the user to add the Hub when there is no sign-in to reuse', async () => {
    const deps = makeDeps();
    deps.hubs.list.mockReturnValue([]);
    const result = await prepareLocalSession(deps, REQ);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('Settings, Remote Hubs'),
    });
    expect(deps.dialogs.pickFolder).not.toHaveBeenCalled();
  });

  it('never throws: local server failures come back as errors', async () => {
    const deps = makeDeps();
    deps.api.listProjects.mockRejectedValueOnce(
      new Error('The local Agent Hub server did not answer'),
    );
    expect(await prepareLocalSession(deps, REQ)).toEqual({
      ok: false,
      error: 'The local Agent Hub server did not answer',
    });
  });
});

describe('first local session: pick or clone', () => {
  it('offers both choices and stops quietly when cancelled', async () => {
    const deps = makeDeps();
    deps.dialogs.chooseFolderSource.mockResolvedValueOnce(null);
    expect(await prepareLocalSession(deps, REQ)).toMatchObject({ ok: false, cancelled: true });
    expect(deps.dialogs.chooseFolderSource).toHaveBeenCalledWith({ projectName: 'Remote App' });
    expect(deps.dialogs.pickFolder).not.toHaveBeenCalled();
    expect(deps.cloneRepo).not.toHaveBeenCalled();
  });

  it('does not ask when the project is already linked', async () => {
    const deps = makeDeps({
      projects: [project({ remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'remote-app' } })],
    });
    expect((await prepareLocalSession(deps, REQ)).ok).toBe(true);
    expect(deps.dialogs.chooseFolderSource).not.toHaveBeenCalled();
  });

  it('clones into a chosen parent, then links the clone without the add-remote prompt', async () => {
    const deps = makeDeps();
    deps.dialogs.chooseFolderSource.mockResolvedValueOnce('clone');
    deps.dialogs.pickFolder.mockResolvedValueOnce('/work');
    deps.cloneRepo.mockImplementationOnce(async (args) => {
      args.onProgress('Receiving objects: 50%');
      return { ok: true as const, path: '/work/remote-app' };
    });
    const result = await prepareLocalSession(deps, REQ);
    expect(result).toMatchObject({ ok: true, folderName: 'app' });
    expect(deps.dialogs.pickFolder).toHaveBeenCalledWith('Choose where to clone Remote App');
    expect(deps.api.repoSource).toHaveBeenCalledWith('hub-1', 'remote-app');
    expect(deps.cloneRepo).toHaveBeenCalledWith(
      expect.objectContaining({
        hubUrl: HUB,
        projectId: 'remote-app',
        parent: '/work',
        repo: { source: 'hub' },
      }),
    );
    expect(deps.progress).toHaveBeenCalledWith('Receiving objects: 50%');
    expect(deps.api.openFolder).toHaveBeenCalledWith('/work/remote-app');
    expect(deps.dialogs.confirmAddRemote).not.toHaveBeenCalled();
    expect(deps.api.link).toHaveBeenCalledWith('app', {
      hubId: 'hub-1',
      remoteProjectId: 'remote-app',
    });
  });

  it('cancelling the parent picker clones nothing', async () => {
    const deps = makeDeps();
    deps.dialogs.chooseFolderSource.mockResolvedValueOnce('clone');
    deps.dialogs.pickFolder.mockResolvedValueOnce(null);
    expect(await prepareLocalSession(deps, REQ)).toMatchObject({ ok: false, cancelled: true });
    expect(deps.cloneRepo).not.toHaveBeenCalled();
  });

  it('clones a GitHub-only project from GitHub and links it without the add-remote prompt', async () => {
    const deps = makeDeps();
    deps.dialogs.chooseFolderSource.mockResolvedValueOnce('clone');
    deps.dialogs.pickFolder.mockResolvedValueOnce('/work');
    const githubUrls = {
      https: 'https://github.com/octo/app.git',
      ssh: 'git@github.com:octo/app.git',
    };
    deps.api.repoSource.mockResolvedValueOnce({
      remoteProject: { id: 'remote-app', name: 'Remote App' },
      source: 'github',
      githubRepo: 'octo/app',
      githubUrls,
    });
    deps.cloneRepo.mockResolvedValueOnce({ ok: true, path: '/work/remote-app' });
    expect(await prepareLocalSession(deps, REQ)).toMatchObject({ ok: true });
    expect(deps.cloneRepo).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: { source: 'github', githubRepo: 'octo/app', githubUrls },
        projectName: 'Remote App',
      }),
    );
    expect(deps.progress).toHaveBeenCalledWith('Cloning Remote App from GitHub (octo/app)...');
    expect(deps.dialogs.confirmAddRemote).not.toHaveBeenCalled();
  });

  it('says there is nothing to clone before asking for a folder when the project has no repo', async () => {
    const deps = makeDeps();
    deps.dialogs.chooseFolderSource.mockResolvedValueOnce('clone');
    deps.api.repoSource.mockResolvedValueOnce({
      remoteProject: { id: 'remote-app', name: 'Remote App' },
      source: null,
    });
    const result = await prepareLocalSession(deps, REQ);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/nothing to clone/);
    expect(!result.ok && result.error).toMatch(/GitHub repository/);
    expect(deps.dialogs.pickFolder).not.toHaveBeenCalled();
    expect(deps.cloneRepo).not.toHaveBeenCalled();
  });

  it('reports a failed repo lookup without cloning', async () => {
    const deps = makeDeps();
    deps.dialogs.chooseFolderSource.mockResolvedValueOnce('clone');
    deps.api.repoSource.mockRejectedValueOnce(new Error('The Hub answered HTTP 500.'));
    expect(await prepareLocalSession(deps, REQ)).toEqual({
      ok: false,
      error: "Could not find where Remote App's repository lives: The Hub answered HTTP 500.",
    });
    expect(deps.cloneRepo).not.toHaveBeenCalled();
  });

  it('returns the clone error and opens nothing when the clone fails', async () => {
    const deps = makeDeps();
    deps.dialogs.chooseFolderSource.mockResolvedValueOnce('clone');
    deps.dialogs.pickFolder.mockResolvedValueOnce('/work');
    deps.cloneRepo.mockResolvedValueOnce({ ok: false, error: 'Could not clone: not found' });
    expect(await prepareLocalSession(deps, REQ)).toEqual({
      ok: false,
      error: 'Could not clone: not found',
    });
    expect(deps.api.openFolder).not.toHaveBeenCalled();
    expect(deps.runner.refreshFolders).not.toHaveBeenCalled();
  });
});

describe('link status', () => {
  const STATUS_REQ = { hubUrl: HUB, projectId: 'remote-app' };

  it('reports a linked folder by name', async () => {
    const linked = project({
      cwd: '/Users/me/work/app',
      remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'remote-app' },
    });
    const deps = makeDeps({ projects: [project({ id: 'x', cwd: '/x' }), linked] });
    expect(await localSessionStatus(deps, STATUS_REQ)).toEqual({
      linked: true,
      folderName: 'app',
    });
  });

  it('is not linked for the same project id on another Hub', async () => {
    const OTHER = 'https://other.example.com';
    const deps = makeDeps({
      projects: [
        project({ remoteLink: { hubId: 'hub-b', hubUrl: OTHER, projectId: 'remote-app' } }),
      ],
    });
    deps.hubs.list.mockReturnValue([
      { id: 'hub-1', url: HUB, status: 'ok' },
      { id: 'hub-b', url: OTHER, status: 'ok' },
    ]);
    expect(await localSessionStatus(deps, STATUS_REQ)).toEqual({ linked: false });
  });

  it('reads as not linked when nothing matches or the local server fails', async () => {
    expect(await localSessionStatus(makeDeps(), STATUS_REQ)).toEqual({ linked: false });
    const deps = makeDeps();
    deps.api.listProjects.mockRejectedValueOnce(new Error('down'));
    expect(await localSessionStatus(deps, STATUS_REQ)).toEqual({ linked: false });
  });
});

describe('local server API', () => {
  it('tells a new project from an existing one and surfaces server errors', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(project()), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(project()), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Not a folder: /nope' }), { status: 400 }),
      );
    const api = createLocalServerApi(
      'http://127.0.0.1:3051/api',
      fetchImpl as unknown as typeof fetch,
    );
    expect((await api.openFolder('/work/app')).created).toBe(true);
    expect((await api.openFolder('/work/app')).created).toBe(false);
    await expect(api.openFolder('/nope')).rejects.toThrow('Not a folder: /nope');
    expect(fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:3051/api/projects/open-folder');
  });

  it('asks the repo-source route where a remote project lives', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ remoteProject: { id: 'a b', name: 'A' }, source: 'hub' })),
      );
    const api = createLocalServerApi(
      'http://127.0.0.1:3051/api',
      fetchImpl as unknown as typeof fetch,
    );
    expect((await api.repoSource('hub-1', 'a b')).source).toBe('hub');
    expect(fetchImpl.mock.calls[0][0]).toBe(
      'http://127.0.0.1:3051/api/local/remote-hubs/hub-1/projects/a%20b/repo-source',
    );
  });

  it('sends the link check query and project delete to the right routes', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(check('matched'))))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const api = createLocalServerApi(
      'http://127.0.0.1:3051/api/',
      fetchImpl as unknown as typeof fetch,
    );
    await api.checkLink('app', 'hub-1', 'remote-app');
    await api.deleteProject('app');
    expect(fetchImpl.mock.calls.map((c) => [c[1].method, c[0]])).toEqual([
      [
        'GET',
        'http://127.0.0.1:3051/api/local/projects/app/remote-link/check?hubId=hub-1&remoteProjectId=remote-app',
      ],
      ['DELETE', 'http://127.0.0.1:3051/api/projects/app'],
    ]);
  });
});
