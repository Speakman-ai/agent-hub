import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import {
  LOCAL_SESSION_ALLOWED_CHANNEL,
  LOCAL_SESSION_STATUS_CHANNEL,
  START_LOCAL_SESSION_CHANNEL,
  authorizeLocalSessionStatus,
  authorizeStartLocalSession,
  chooseLocalAgent,
  createLocalServerApi,
  createLocalSessionWindows,
  isAllowedBridgeOrigin,
  isLocalUiUrl,
  localOwnerName,
  localSessionStatus,
  sessionDeepLinkHash,
  startLocalSession,
  type BridgeDeps,
  type LinkCheckResult,
  type LocalProject,
  type RemoteRepoSourceInfo,
  type WindowLike,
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

  it('preload exposes startLocalSession only when main allows the page', () => {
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
    expect('startLocalSession' in denied).toBe(false);
    expect('localSessionStatus' in denied).toBe(false);
    const { api, invoke } = run(true);
    (api.startLocalSession as (p: unknown) => void)({ hubUrl: HUB, projectId: 'p' });
    expect(invoke).toHaveBeenCalledWith(START_LOCAL_SESSION_CHANNEL, {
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

  it('keeps session windows on the exact local UI origins', () => {
    expect(isLocalUiUrl('http://localhost:3051/#/chat', LOCAL)).toBe(true);
    expect(isLocalUiUrl('http://127.0.0.1:3051/x', LOCAL)).toBe(true);
    expect(isLocalUiUrl('http://localhost:3051@evil.example/', LOCAL)).toBe(false);
    expect(isLocalUiUrl('http://user:pw@localhost:3051/', LOCAL)).toBe(false);
    expect(isLocalUiUrl('http://localhost:30510/', LOCAL)).toBe(false);
    expect(isLocalUiUrl('https://localhost:3051/', LOCAL)).toBe(false);
    expect(isLocalUiUrl('http://localhost.evil.example:3051/', LOCAL)).toBe(false);
    expect(isLocalUiUrl('not a url', LOCAL)).toBe(false);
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
      createSession: vi.fn(async () => ({ id: 'sess-1' })),
      ensureSetup: vi.fn(async () => {}),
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
    },
    openWindow: vi.fn(async () => ({ reused: false })),
    cloneRepo: vi.fn(
      async (
        _args: Parameters<BridgeDeps['cloneRepo']>[0],
      ): Promise<{ ok: true; path: string } | { ok: false; error: string }> => ({
        ok: true,
        path: '/work/app',
      }),
    ),
    progress: vi.fn(),
    localUsername: 'ryan',
  } satisfies BridgeDeps;
  return deps;
}

describe('link resolution', () => {
  it('uses an existing link without asking for a folder', async () => {
    const linked = project({
      remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'remote-app' },
    });
    const deps = makeDeps({ projects: [project({ id: 'x', cwd: '/x' }), linked] });
    const result = await startLocalSession(deps, REQ);
    expect(result).toEqual({ ok: true, sessionId: 'sess-1', windowReused: false });
    expect(deps.dialogs.pickFolder).not.toHaveBeenCalled();
    expect(deps.api.createSession).toHaveBeenCalledWith('app-dev');
    expect(deps.openWindow).toHaveBeenCalledWith({
      folder: '/work/app',
      sessionId: 'sess-1',
      agentId: 'app-dev',
    });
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
    expect((await startLocalSession(deps, REQ)).ok).toBe(true);
    expect(deps.dialogs.pickFolder).toHaveBeenCalled();
    expect(deps.openWindow).toHaveBeenCalledWith(expect.objectContaining({ folder: '/work/app' }));
  });

  it('matches a link by Hub URL when the keystore id changed', async () => {
    const linked = project({
      remoteLink: { hubId: 'gone', hubUrl: `${HUB}/`, projectId: 'remote-app' },
    });
    const deps = makeDeps({ projects: [linked] });
    expect((await startLocalSession(deps, REQ)).ok).toBe(true);
    expect(deps.dialogs.pickFolder).not.toHaveBeenCalled();
  });

  it('with no link, picks a folder and links it', async () => {
    const deps = makeDeps();
    const result = await startLocalSession(deps, REQ);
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
    expect(await startLocalSession(deps, REQ)).toMatchObject({ ok: false, cancelled: true });
    expect(deps.api.openFolder).not.toHaveBeenCalled();
    expect(deps.api.createSession).not.toHaveBeenCalled();
  });

  it.each(['not_git_repo', 'not_hosted'] as const)(
    'aborts on %s and removes the new project',
    async (verdict) => {
      const deps = makeDeps({ verdict });
      expect(await startLocalSession(deps, REQ)).toEqual({
        ok: false,
        error: `verdict ${verdict}`,
      });
      expect(deps.api.link).not.toHaveBeenCalled();
      expect(deps.api.deleteProject).toHaveBeenCalledWith('app');
      expect(deps.api.createSession).not.toHaveBeenCalled();
    },
  );

  it('keeps a project that existed before when aborting', async () => {
    const deps = makeDeps({ verdict: 'not_git_repo', created: false });
    expect((await startLocalSession(deps, REQ)).ok).toBe(false);
    expect(deps.api.deleteProject).not.toHaveBeenCalled();
  });

  it('adds the git remote only after the user confirms', async () => {
    const deps = makeDeps({ verdict: 'missing' });
    expect((await startLocalSession(deps, REQ)).ok).toBe(true);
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
    expect(await startLocalSession(deps, REQ)).toMatchObject({ ok: false, cancelled: true });
    expect(deps.api.link).not.toHaveBeenCalled();
    expect(deps.api.deleteProject).toHaveBeenCalledWith('app');
  });

  it('removes the new project when linking fails', async () => {
    const deps = makeDeps();
    deps.api.link.mockRejectedValueOnce(new Error('git remote add failed'));
    expect(await startLocalSession(deps, REQ)).toEqual({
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
    const result = await startLocalSession(deps, REQ);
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
    expect((await startLocalSession(deps, REQ)).ok).toBe(true);
    expect(deps.hubs.addReuse).toHaveBeenCalledWith({ url: HUB });
    expect(deps.api.checkLink).toHaveBeenCalledWith('app', 'hub-2', 'remote-app');
  });

  it('asks the user to add the Hub when there is no sign-in to reuse', async () => {
    const deps = makeDeps();
    deps.hubs.list.mockReturnValue([]);
    const result = await startLocalSession(deps, REQ);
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
    expect(await startLocalSession(deps, REQ)).toEqual({
      ok: false,
      error: 'The local Agent Hub server did not answer',
    });
  });
});

describe('first local session: pick or clone', () => {
  it('offers both choices and stops quietly when cancelled', async () => {
    const deps = makeDeps();
    deps.dialogs.chooseFolderSource.mockResolvedValueOnce(null);
    expect(await startLocalSession(deps, REQ)).toMatchObject({ ok: false, cancelled: true });
    expect(deps.dialogs.chooseFolderSource).toHaveBeenCalledWith({ projectName: 'Remote App' });
    expect(deps.dialogs.pickFolder).not.toHaveBeenCalled();
    expect(deps.cloneRepo).not.toHaveBeenCalled();
  });

  it('does not ask when the project is already linked', async () => {
    const deps = makeDeps({
      projects: [project({ remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'remote-app' } })],
    });
    expect((await startLocalSession(deps, REQ)).ok).toBe(true);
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
    const result = await startLocalSession(deps, REQ);
    expect(result).toEqual({ ok: true, sessionId: 'sess-1', windowReused: false });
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
    expect(await startLocalSession(deps, REQ)).toMatchObject({ ok: false, cancelled: true });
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
    expect(await startLocalSession(deps, REQ)).toMatchObject({ ok: true });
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
    const result = await startLocalSession(deps, REQ);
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
    expect(await startLocalSession(deps, REQ)).toEqual({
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
    expect(await startLocalSession(deps, REQ)).toEqual({
      ok: false,
      error: 'Could not clone: not found',
    });
    expect(deps.api.openFolder).not.toHaveBeenCalled();
    expect(deps.api.createSession).not.toHaveBeenCalled();
  });
});

describe('local server setup screen', () => {
  it('finishes local setup before opening the session window', async () => {
    const deps = makeDeps();
    const order: string[] = [];
    deps.api.ensureSetup.mockImplementationOnce(async () => {
      order.push('setup');
    });
    deps.api.createSession.mockImplementationOnce(async () => {
      order.push('session');
      return { id: 'sess-1' };
    });
    expect((await startLocalSession(deps, REQ)).ok).toBe(true);
    expect(deps.api.ensureSetup).toHaveBeenCalledWith('ryan');
    expect(order).toEqual(['setup', 'session']);
  });

  it('opens no window and creates no session when setup cannot be finished', async () => {
    const deps = makeDeps();
    deps.api.ensureSetup.mockRejectedValueOnce(new Error('HTTP 500'));
    expect(await startLocalSession(deps, REQ)).toEqual({
      ok: false,
      error: expect.stringContaining('first-run setup: HTTP 500'),
    });
    expect(deps.api.createSession).not.toHaveBeenCalled();
    expect(deps.openWindow).not.toHaveBeenCalled();
  });

  it('local Owner name keeps only characters the server accepts', () => {
    expect(localOwnerName('Ryan Speakman')).toBe('RyanSpeakman');
    expect(localOwnerName('r.s@x')).toBe('r.s@x');
    expect(localOwnerName('')).toBe('owner');
    expect(localOwnerName(null)).toBe('owner');
  });

  function setupApi(status: unknown, ...rest: Response[]) {
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(status)));
    for (const r of rest) fetchImpl.mockResolvedValueOnce(r);
    const api = createLocalServerApi(
      'http://127.0.0.1:3051/api',
      fetchImpl as unknown as typeof fetch,
    );
    const calls = () =>
      fetchImpl.mock.calls.map((c) => [c[1].method, c[0], c[1].body ?? null] as const);
    return { api, calls };
  }

  it('creates the local Owner on a fresh install', async () => {
    const { api, calls } = setupApi(
      { authConfigured: false, onboardingComplete: false },
      new Response(JSON.stringify({ ok: true, username: 'ryan' })),
    );
    await api.ensureSetup('ryan');
    expect(calls()).toEqual([
      ['GET', 'http://127.0.0.1:3051/api/setup/status', null],
      ['POST', 'http://127.0.0.1:3051/api/auth/local-setup', JSON.stringify({ username: 'ryan' })],
    ]);
  });

  it('marks onboarding complete when the Owner exists but setup was not finished', async () => {
    const { api, calls } = setupApi(
      { authConfigured: true, onboardingComplete: false },
      new Response(JSON.stringify({ ok: true, onboardingComplete: true })),
    );
    await api.ensureSetup('ryan');
    expect(calls().map((c) => c[1])).toEqual([
      'http://127.0.0.1:3051/api/setup/status',
      'http://127.0.0.1:3051/api/setup/complete',
    ]);
  });

  it('falls back to completing onboarding when another window created the Owner first', async () => {
    const { api, calls } = setupApi(
      { authConfigured: false, onboardingComplete: false },
      new Response(JSON.stringify({ error: 'Auth already configured' }), { status: 409 }),
      new Response(JSON.stringify({ ok: true, onboardingComplete: true })),
    );
    await api.ensureSetup('ryan');
    expect(calls().map((c) => c[1])).toEqual([
      'http://127.0.0.1:3051/api/setup/status',
      'http://127.0.0.1:3051/api/auth/local-setup',
      'http://127.0.0.1:3051/api/setup/complete',
    ]);
  });

  it('does nothing when setup is already done', async () => {
    const { api, calls } = setupApi({ authConfigured: true, onboardingComplete: true });
    await api.ensureSetup('ryan');
    expect(calls()).toHaveLength(1);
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

describe('agent choice', () => {
  it('uses the requested agent by id or role, else the dev agent', () => {
    const p = project();
    expect(chooseLocalAgent(p, 'app-qa')).toBe('app-qa');
    expect(chooseLocalAgent(p, 'qa')).toBe('app-qa');
    expect(chooseLocalAgent(p, 'remote-reviewer')).toBe('app-dev');
    expect(chooseLocalAgent(p, null)).toBe('app-dev');
    expect(chooseLocalAgent(project({ agents: [] }), null)).toBeNull();
  });
});

class FakeWindow implements WindowLike {
  static nextId = 1;
  webContents = { id: FakeWindow.nextId++ };
  destroyed = false;
  closed: (() => void) | null = null;
  loadURL = vi.fn(async (_url: string) => {});
  focus = vi.fn();
  constructor(readonly title: string) {}
  isDestroyed() {
    return this.destroyed;
  }
  once(_event: 'closed', listener: () => void) {
    this.closed = listener;
  }
  close() {
    this.destroyed = true;
    this.closed?.();
  }
}

function windows(realpaths: Record<string, string> = {}) {
  const created: FakeWindow[] = [];
  const reg = createLocalSessionWindows<FakeWindow>({
    realpath: (f) => realpaths[f] ?? f,
    basename: (f) => f.split('/').pop() ?? f,
    sessionUrl: (s, a) => `http://localhost:3051/${sessionDeepLinkHash(s, a)}`,
    createWindow: (title) => {
      const w = new FakeWindow(title);
      created.push(w);
      return w;
    },
  });
  return { reg, created };
}

describe('session windows', () => {
  it('opens a window titled with the folder name on the session', async () => {
    const { reg, created } = windows();
    expect(
      (await reg.open({ folder: '/work/app', sessionId: 's1', agentId: 'app-dev' })).reused,
    ).toBe(false);
    expect(created[0].title).toBe('app');
    expect(created[0].loadURL).toHaveBeenCalledWith(
      'http://localhost:3051/#/chat?session=s1&agent=app-dev',
    );
    expect(reg.ownsWebContents(created[0].webContents.id)).toBe(true);
    expect(reg.ownsWebContents(9999)).toBe(false);
  });

  it('reuses the window for the same folder by real path', async () => {
    const { reg, created } = windows({ '/link/app': '/work/app' });
    await reg.open({ folder: '/work/app', sessionId: 's1', agentId: 'a' });
    const second = await reg.open({ folder: '/link/app', sessionId: 's2', agentId: 'a' });
    expect(second.reused).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0].focus).toHaveBeenCalled();
    expect(created[0].loadURL).toHaveBeenLastCalledWith(expect.stringContaining('session=s2'));
  });

  it('opens separate windows for different folders', async () => {
    const { reg, created } = windows();
    await reg.open({ folder: '/work/a', sessionId: 's1', agentId: 'x' });
    await reg.open({ folder: '/work/b', sessionId: 's2', agentId: 'x' });
    expect(created).toHaveLength(2);
    expect(reg.size()).toBe(2);
  });

  it('forgets a window once it closes', async () => {
    const { reg, created } = windows();
    await reg.open({ folder: '/work/app', sessionId: 's1', agentId: 'a' });
    created[0].close();
    expect(reg.size()).toBe(0);
    expect(reg.ownsWebContents(created[0].webContents.id)).toBe(false);
    expect((await reg.open({ folder: '/work/app', sessionId: 's2', agentId: 'a' })).reused).toBe(
      false,
    );
    expect(created).toHaveLength(2);
  });

  it('still reports success when the page fails to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reg = createLocalSessionWindows<FakeWindow>({
      realpath: (f) => f,
      basename: (f) => f,
      sessionUrl: () => 'http://localhost:3051/',
      createWindow: (title) => {
        const w = new FakeWindow(title);
        w.loadURL.mockRejectedValueOnce(new Error('ERR_CONNECTION_REFUSED'));
        return w;
      },
    });
    await expect(
      reg.open({ folder: '/work/app', sessionId: 's1', agentId: 'a' }),
    ).resolves.toMatchObject({
      reused: false,
    });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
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

  it('sends the link check query and session create to the right routes', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(check('matched'))))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 's' }), { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const api = createLocalServerApi(
      'http://127.0.0.1:3051/api/',
      fetchImpl as unknown as typeof fetch,
    );
    await api.checkLink('app', 'hub-1', 'remote-app');
    await api.createSession('app-dev');
    await api.deleteProject('app');
    expect(fetchImpl.mock.calls.map((c) => [c[1].method, c[0]])).toEqual([
      [
        'GET',
        'http://127.0.0.1:3051/api/local/projects/app/remote-link/check?hubId=hub-1&remoteProjectId=remote-app',
      ],
      ['POST', 'http://127.0.0.1:3051/api/agents/app-dev/sessions'],
      ['DELETE', 'http://127.0.0.1:3051/api/projects/app'],
    ]);
  });
});
