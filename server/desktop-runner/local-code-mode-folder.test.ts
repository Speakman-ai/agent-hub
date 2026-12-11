import { describe, expect, it, vi } from 'vitest';
import {
  createLocalCodeModeFolders,
  LOCAL_CODE_MODE_WORKTREE_SLOW,
  localCodeModeFolder,
  localCodeModeNeedsWorktree,
  prepareLocalSessionWorktree,
  type LocalCodeModeSessionRow,
} from './local-code-mode-folder.js';
import {
  getSessionWorktreeLockOwner,
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
} from '../session-worktree-lock.js';
import { createLocalRunnerHost, type LocalRunnerHostDeps } from './local-host.js';
import { createLocalPreviewManager } from './local-preview.js';
import { localRunnerPreviewEvent } from './local-preview-state.js';
import {
  DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
  DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER,
  type LocalDevServerSpec,
} from '../../shared/utils/desktopRunnerProtocol.js';

const onDisk = (dirs: string[]) => (dir: string) => dirs.includes(dir);

describe('localCodeModeFolder', () => {
  it('answers with the worktree of a known session', () => {
    expect(
      localCodeModeFolder(
        { worktree_path: '/ws/session-1' },
        { isDirectory: onDisk(['/ws/session-1']) },
      ),
    ).toEqual({ ok: true, folder: '/ws/session-1' });
  });

  it('refuses an unknown or deleted session', () => {
    expect(localCodeModeFolder(undefined).ok).toBe(false);
    expect(
      localCodeModeFolder(
        { worktree_path: '/ws/session-1', deleted_at: '2026-12-01' },
        { isDirectory: () => true },
      ).ok,
    ).toBe(false);
  });

  it('refuses a session with no worktree, or one missing from disk', () => {
    const none = localCodeModeFolder({ worktree_path: null }, { isDirectory: () => true });
    expect(none).toEqual({ ok: false, error: 'This session has no worktree on this computer.' });
    const gone = localCodeModeFolder({ worktree_path: '/ws/gone' }, { isDirectory: () => false });
    expect(gone.ok).toBe(false);
  });
});

describe('localCodeModeFolder for a session that works in place', () => {
  const project = { id: 'folder-app', cwd: '/home/me/app' };
  const inPlace = { project_id: 'folder-app', worktree_path: null, use_worktree: 0 };
  const getProject = (id: string) => (id === project.id ? project : undefined);

  it('opens the project folder itself', () => {
    expect(
      localCodeModeFolder(inPlace, { getProject, isDirectory: onDisk(['/home/me/app']) }),
    ).toEqual({ ok: true, folder: '/home/me/app' });
  });

  it("finds the project through the session's agent, as session rows name no project", () => {
    const byAgent = { agent_id: 'folder-dev', worktree_path: null, use_worktree: 0 };
    const getProjectForAgent = (id: string) => (id === 'folder-dev' ? project : undefined);
    expect(
      localCodeModeFolder(byAgent, { getProjectForAgent, isDirectory: onDisk(['/home/me/app']) }),
    ).toEqual({ ok: true, folder: '/home/me/app' });
    // An agent of no project, or a row naming neither, has no folder here.
    expect(
      localCodeModeFolder(
        { ...byAgent, agent_id: 'stranger' },
        { getProjectForAgent, isDirectory: () => true },
      ),
    ).toEqual({ ok: false, error: 'This session has no worktree on this computer.' });
    expect(
      localCodeModeFolder(
        { worktree_path: null, use_worktree: 0 },
        { getProjectForAgent, isDirectory: () => true },
      ).ok,
    ).toBe(false);
  });

  it('keeps opening the worktree for a session that has one', () => {
    expect(
      localCodeModeFolder(
        { ...inPlace, worktree_path: '/ws/session-2', use_worktree: 1 },
        { getProject, isDirectory: onDisk(['/home/me/app', '/ws/session-2']) },
      ),
    ).toEqual({ ok: true, folder: '/ws/session-2' });
  });

  it('refuses when the project folder is gone from this computer', () => {
    expect(localCodeModeFolder(inPlace, { getProject, isDirectory: () => false })).toEqual({
      ok: false,
      error: 'The project folder is not on this computer any more.',
    });
  });

  it("only uses the folder of the session's own project", () => {
    const other = { id: 'other', cwd: '/etc' };
    expect(
      localCodeModeFolder(inPlace, { getProject: () => other, isDirectory: () => true }).ok,
    ).toBe(false);
  });

  it('refuses worktree sessions still waiting for one, sidebars and workflow projects', () => {
    const deps = { getProject, isDirectory: () => true };
    expect(localCodeModeFolder({ ...inPlace, use_worktree: 1 }, deps).ok).toBe(false);
    expect(localCodeModeFolder({ ...inPlace, sidebar_parent_id: 'p' }, deps).ok).toBe(false);
    expect(
      localCodeModeFolder(inPlace, {
        getProject: () => ({ ...project, mode: 'workflow' }),
        isDirectory: () => true,
      }).ok,
    ).toBe(false);
  });
});

describe('local Code mode folder over the runner IPC channel', () => {
  function host(sessions: Record<string, Record<string, unknown>>) {
    const sent: Array<Record<string, unknown>> = [];
    const deps = {
      getProjects: () => [{ id: 'p1', cwd: '/ws/s1', agents: [{ id: 'p1-dev' }] }],
      getSession: (id: string) =>
        sessions[id] ? { id, agent_id: 'a', ...sessions[id] } : undefined,
      isDirectory: onDisk(['/ws/s1']),
      send: (msg: unknown) => sent.push(msg as Record<string, unknown>),
      logger: { warn: () => {} },
    } as unknown as LocalRunnerHostDeps;
    return { host: createLocalRunnerHost(deps), sent };
  }

  it('replies with the folder for a known session and refuses the rest', async () => {
    const t = host({
      s1: { worktree_path: '/ws/s1' },
      s2: { worktree_path: null },
      s3: { worktree_path: null, project_id: 'p1', use_worktree: 0 },
      // A real row: no project column, the agent names the project.
      s4: { worktree_path: null, agent_id: 'p1-dev', use_worktree: 0 },
    });
    for (const [id, sessionId] of [
      ['q1', 's1'],
      ['q2', 's2'],
      ['q3', 'nope'],
      ['q4', 's3'],
      ['q5', 's4'],
    ]) {
      expect(
        t.host.handleMessage({ type: DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER, id, sessionId }),
      ).toBe(true);
    }
    await vi.waitFor(() => expect(t.sent).toHaveLength(5));
    expect(t.sent).toEqual([
      { type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT, id: 'q1', ok: true, folder: '/ws/s1' },
      expect.objectContaining({ id: 'q2', ok: false }),
      expect.objectContaining({ id: 'q3', ok: false }),
      { type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT, id: 'q4', ok: true, folder: '/ws/s1' },
      { type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT, id: 'q5', ok: true, folder: '/ws/s1' },
    ]);
  });
});

describe('local Code mode folder for a Hub session this app runs', () => {
  // The runner's local row never records worktree_path and has use_worktree 0,
  // so the local-session lookup alone refused it.
  function host(opts: { runner: boolean }) {
    const sent: Array<Record<string, unknown>> = [];
    const prepareWorktree = vi.fn(async (args: { sessionId: string }) => ({
      kind: 'worktree' as const,
      path: `/data/runner-worktrees/p1/session-${args.sessionId}`,
      note: null,
    }));
    const deps = {
      getProjects: () => [
        {
          id: 'p1',
          cwd: '/repo/p1',
          agents: [{ id: 'dev' }],
          remoteLink: { hubUrl: 'https://hub.test', projectId: 'p1' },
        },
      ],
      getSession: (id: string) =>
        id === 'cloud-1'
          ? {
              id,
              agent_id: 'dev',
              worktree_path: null,
              use_worktree: 0,
              engine_session_id: 'cli-1',
            }
          : undefined,
      isRunnerSession: (id: string) => opts.runner && id === 'cloud-1',
      prepareWorktree,
      isDirectory: () => true,
      addBroadcastTap: () => () => {},
      send: (msg: unknown) => sent.push(msg as Record<string, unknown>),
      logger: { warn: () => {} },
    } as unknown as LocalRunnerHostDeps;
    return { host: createLocalRunnerHost(deps), sent, prepareWorktree, deps };
  }

  it("opens the runner's worktree for the session", async () => {
    const t = host({ runner: true });
    t.host.handleMessage({
      type: DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER,
      id: 'q1',
      sessionId: 'cloud-1',
    });
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.sent[0]).toEqual({
      type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
      id: 'q1',
      ok: true,
      folder: '/data/runner-worktrees/p1/session-cloud-1',
    });
    expect(t.prepareWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ repoDir: '/repo/p1', sessionId: 'cloud-1', reuseOnly: true }),
    );
  });

  it('makes the runner row and worktree for a Hub session the local window opens before its first turn', async () => {
    const t = host({ runner: false });
    const created: unknown[] = [];
    const deps = t.deps;
    deps.createSession = vi.fn((row: unknown) => created.push(row));
    deps.defaultModel = () => 'default-model';
    t.host.handleMessage({
      type: DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER,
      id: 'q1',
      sessionId: 'cloud-2',
      projectId: 'p1',
    });
    // The host also reports the workspace to the Hub; only the reply is checked.
    const reply = () => t.sent.find((m) => m.type === DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT);
    await vi.waitFor(() => expect(reply()).toBeTruthy());
    expect(reply()).toEqual({
      type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
      id: 'q1',
      ok: true,
      folder: '/data/runner-worktrees/p1/session-cloud-2',
    });
    expect(created).toEqual([
      expect.objectContaining({ id: 'cloud-2', agentId: 'dev', name: 'Cloud session' }),
    ]);
    expect(t.prepareWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ repoDir: '/repo/p1', sessionId: 'cloud-2', reuseOnly: false }),
    );
  });

  it('leaves an unlinked project, or a session the server already has, to the local lookup', async () => {
    const t = host({ runner: false });
    t.host.handleMessage({
      type: DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER,
      id: 'q1',
      sessionId: 'cloud-2',
      projectId: 'unlinked',
    });
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.sent[0]).toMatchObject({ id: 'q1', ok: false });
    expect(t.prepareWorktree).not.toHaveBeenCalled();
  });

  /**
   * The real port detector, finding an API on 3000 and the frontend on 4200,
   * with the project's dev server configured for 4200 on the Hub.
   */
  function watchOnlyPreview(hubSpec: () => Promise<LocalDevServerSpec | null | undefined>) {
    const t = host({ runner: true });
    const deps = t.deps as unknown as Record<string, unknown>;
    deps.createPreview = () =>
      createLocalPreviewManager({
        platform: 'linux',
        detect: async () => ({ ports: [3000, 4200], owned: new Map(), listeners: [] }),
        devServers: {
          start: () => 'sh1',
          stop: async () => {},
          status: () => null,
          logTail: () => [],
          onEnded: () => () => {},
        },
        send: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
      });
    const hubDevServerSpec = vi.fn(hubSpec);
    deps.hubDevServerSpec = hubDevServerSpec;
    const h = createLocalRunnerHost(t.deps);
    const event = () =>
      localRunnerPreviewEvent(
        'cloud-1',
        {
          refresh: (id) => h.preview!.refresh(id),
          watchForWindow: h.watchPreviewForWindow,
        },
        { machineId: 'm-1', machineName: 'Laptop' },
      );
    return { h, event, hubDevServerSpec };
  }

  const frontendSpec: LocalDevServerSpec = {
    startCommand: 'npm run dev',
    buildCommand: null,
    cwd: null,
    env: {},
    port: 4200,
  };

  it("opens the project's configured primary port on a watch the window started, as the Hub does", async () => {
    const { event, hubDevServerSpec } = watchOnlyPreview(async () => frontendSpec);
    expect(await event()).toMatchObject({ kind: 'preview', port: 4200 });
    // Learned once; later polls do not ask the Hub again.
    expect(await event()).toMatchObject({ port: 4200 });
    expect(hubDevServerSpec).toHaveBeenCalledTimes(1);
  });

  it('learns the spec for a session already watched after a local server restart', async () => {
    const { h, event, hubDevServerSpec } = watchOnlyPreview(async () => frontendSpec);
    // A Hub preview-watch frame tracked it with no spec, as after a restart.
    h.preview!.watch('cloud-1', 'https://hub.test', '/data/runner-worktrees/p1/session-cloud-1');
    expect(await event()).toMatchObject({ port: 4200 });
    expect(hubDevServerSpec).toHaveBeenCalledTimes(1);
  });

  it('asks the Hub again on the next poll when it could not answer, and keeps a turn spec', async () => {
    let answer: LocalDevServerSpec | null | undefined = undefined;
    const { h, event, hubDevServerSpec } = watchOnlyPreview(async () => answer);
    expect(await event()).toMatchObject({ port: 3000 });
    answer = frontendSpec;
    expect(await event()).toMatchObject({ port: 4200 });
    expect(hubDevServerSpec).toHaveBeenCalledTimes(2);
    // A turn's spec is the project's newest word; the window never overrides it.
    h.preview!.setSpec('cloud-1', 'https://hub.test', '/data/runner-worktrees/p1/session-cloud-1', {
      ...frontendSpec,
      port: 3000,
    });
    expect(await event()).toMatchObject({ port: 3000 });
    expect(hubDevServerSpec).toHaveBeenCalledTimes(2);
  });

  it("starts the port detector's watch for the local window on a runner session", async () => {
    const watch = vi.fn();
    const t = host({ runner: true });
    const deps = t.deps as unknown as {
      createPreview?: unknown;
      getSession: (id: string) => unknown;
    };
    deps.createPreview = () => ({
      hubUrlOf: () => null,
      folderOf: () => null,
      specKnown: () => false,
      setSpecIfUnknown: vi.fn(),
      watch,
    });
    const h = createLocalRunnerHost(t.deps);
    expect(await h.watchPreviewForWindow('cloud-1')).toBe(true);
    expect(watch).toHaveBeenCalledWith(
      'cloud-1',
      'https://hub.test',
      '/data/runner-worktrees/p1/session-cloud-1',
    );
    // Not a runner session, or no local preview: nothing to watch.
    expect(await h.watchPreviewForWindow('other')).toBe(false);
    expect(await t.host.watchPreviewForWindow('cloud-1')).toBe(false);
  });

  it('leaves a session that is not a runner session to the local lookup', async () => {
    const t = host({ runner: false });
    t.host.handleMessage({
      type: DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER,
      id: 'q1',
      sessionId: 'cloud-1',
    });
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.prepareWorktree).not.toHaveBeenCalled();
  });
});

describe('local Code mode folder for a new worktree session', () => {
  const project = { id: 'app', cwd: '/repo/app' };

  /** A session table where `prepareWorktree` stores a worktree the way ensureWorktree does. */
  function setup(
    rows: Record<string, LocalCodeModeSessionRow>,
    opts: { prepare?: (id: string) => Promise<unknown>; replyWithinMs?: number } = {},
  ) {
    const sessions = { ...rows };
    let release: () => void = () => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const failureWatchers = new Map<string, (reason: string) => void>();
    const prepareWorktree = vi.fn(
      opts.prepare ??
        (async (id: string) => {
          await gate;
          sessions[id] = { ...sessions[id], worktree_path: `/ws/session-${id}` };
          return `/ws/session-${id}`;
        }),
    );
    const folders = createLocalCodeModeFolders({
      getSession: (id) => sessions[id],
      getProject: (id) => (id === project.id ? project : null),
      isDirectory: (dir) => dir.startsWith('/ws/') || dir === project.cwd,
      prepareWorktree,
      watchWorktreeFailure: (id, onFailure) => {
        failureWatchers.set(id, onFailure);
        return () => failureWatchers.delete(id);
      },
      ...(opts.replyWithinMs !== undefined ? { replyWithinMs: opts.replyWithinMs } : {}),
    });
    return { folders, prepareWorktree, release, sessions, failureWatchers };
  }

  const fresh: LocalCodeModeSessionRow = {
    project_id: 'app',
    worktree_path: null,
    use_worktree: 1,
  };

  it('creates the worktree once and answers with its path', async () => {
    const t = setup({ s1: fresh });
    const pending = t.folders.resolve('s1');
    t.release();
    await expect(pending).resolves.toEqual({ ok: true, folder: '/ws/session-s1' });
    expect(t.prepareWorktree).toHaveBeenCalledTimes(1);
    expect(t.prepareWorktree).toHaveBeenCalledWith('s1');
    // Later lookups find the worktree; nothing is made again.
    await expect(t.folders.resolve('s1')).resolves.toEqual({ ok: true, folder: '/ws/session-s1' });
    expect(t.prepareWorktree).toHaveBeenCalledTimes(1);
  });

  it('shares one creation between lookups that arrive together', async () => {
    const t = setup({ s1: fresh });
    const first = t.folders.resolve('s1');
    const second = t.folders.resolve('s1');
    expect(t.folders.isPreparing('s1')).toBe(true);
    t.release();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true, folder: '/ws/session-s1' },
      { ok: true, folder: '/ws/session-s1' },
    ]);
    expect(t.prepareWorktree).toHaveBeenCalledTimes(1);
    expect(t.folders.isPreparing('s1')).toBe(false);
  });

  it('uses the worktree a first turn already made', async () => {
    const t = setup({ s1: { ...fresh, worktree_path: '/ws/session-s1' } });
    await expect(t.folders.resolve('s1')).resolves.toEqual({ ok: true, folder: '/ws/session-s1' });
    expect(t.prepareWorktree).not.toHaveBeenCalled();
  });

  it('never makes one for sessions that must not have one', async () => {
    const t = setup({
      inPlace: { ...fresh, use_worktree: 0 },
      sidebar: { ...fresh, sidebar_parent_id: 'parent' },
      deleted: { ...fresh, deleted_at: '2026-12-01' },
      otherProject: { ...fresh, project_id: 'unknown' },
    });
    t.release();
    await expect(t.folders.resolve('inPlace')).resolves.toEqual({
      ok: true,
      folder: '/repo/app',
    });
    for (const id of ['sidebar', 'deleted', 'otherProject', 'missing']) {
      expect((await t.folders.resolve(id)).ok).toBe(false);
    }
    expect(t.prepareWorktree).not.toHaveBeenCalled();
  });

  it('excludes workflow projects and projects with no folder', () => {
    expect(localCodeModeNeedsWorktree(fresh, project)).toBe(true);
    expect(localCodeModeNeedsWorktree(fresh, { ...project, mode: 'workflow' })).toBe(false);
    expect(localCodeModeNeedsWorktree(fresh, { ...project, workspaceKind: 'organization' })).toBe(
      false,
    );
    expect(localCodeModeNeedsWorktree(fresh, { ...project, organizationId: 'org' })).toBe(false);
    expect(localCodeModeNeedsWorktree(fresh, { ...project, cwd: ' ' })).toBe(false);
    expect(localCodeModeNeedsWorktree(undefined, project)).toBe(false);
  });

  it('makes the worktree for a real row that names its agent, not a project', async () => {
    const byAgent: LocalCodeModeSessionRow = {
      agent_id: 'app-dev',
      worktree_path: null,
      use_worktree: 1,
    };
    const sessions: Record<string, LocalCodeModeSessionRow> = { s1: byAgent };
    const folders = createLocalCodeModeFolders({
      getSession: (id) => sessions[id],
      getProject: () => null,
      getProjectForAgent: (id) => (id === 'app-dev' ? project : null),
      isDirectory: (dir) => dir.startsWith('/ws/'),
      prepareWorktree: async (id) => {
        sessions[id] = { ...sessions[id], worktree_path: `/ws/session-${id}` };
      },
    });
    await expect(folders.resolve('s1')).resolves.toEqual({ ok: true, folder: '/ws/session-s1' });
    expect(localCodeModeNeedsWorktree(byAgent, project)).toBe(true);
  });

  it('reports the reason when creation fails', async () => {
    const t = setup(
      { s1: fresh },
      {
        prepare: async () => {
          throw new Error('fatal: unable to access origin');
        },
      },
    );
    await expect(t.folders.resolve('s1')).resolves.toEqual({
      ok: false,
      error: 'The session worktree could not be created: fatal: unable to access origin',
    });
  });

  it('reports a failure the worktree code recorded instead of throwing', async () => {
    const t = setup(
      { s1: fresh },
      {
        prepare: async (id) => {
          // ensureWorktree falls back to the project folder and flags the session.
          t.failureWatchers.get(id)?.('/repo/app is not a git repo');
          t.sessions[id] = { ...t.sessions[id], use_worktree: 0 };
          return '/repo/app';
        },
      },
    );
    await expect(t.folders.resolve('s1')).resolves.toEqual({
      ok: false,
      error: 'The session worktree could not be created: /repo/app is not a git repo',
    });
    expect(t.failureWatchers.size).toBe(0);
  });

  it('answers before main gives up, and a later lookup joins the creation still running', async () => {
    const t = setup({ s1: fresh }, { replyWithinMs: 5 });
    await expect(t.folders.resolve('s1')).resolves.toEqual({
      ok: false,
      error: LOCAL_CODE_MODE_WORKTREE_SLOW,
    });
    const retry = t.folders.resolve('s1');
    t.release();
    await expect(retry).resolves.toEqual({ ok: true, folder: '/ws/session-s1' });
    expect(t.prepareWorktree).toHaveBeenCalledTimes(1);
  });
});

describe('local Code mode folder for a new worktree session over IPC', () => {
  it('makes the worktree, then replies with it', async () => {
    const sessions: Record<string, Record<string, unknown>> = {
      s1: { project_id: 'p1', worktree_path: null, use_worktree: 1 },
    };
    const sent: Array<Record<string, unknown>> = [];
    const prepareLocalSessionWorktree = vi.fn(async (id: string) => {
      sessions[id] = { ...sessions[id], worktree_path: '/ws/session-s1' };
    });
    const deps = {
      getProjects: () => [{ id: 'p1', cwd: '/repo/p1', agents: [] }],
      getSession: (id: string) =>
        sessions[id] ? { id, agent_id: 'a', ...sessions[id] } : undefined,
      isDirectory: onDisk(['/ws/session-s1', '/repo/p1']),
      addBroadcastTap: () => () => {},
      prepareLocalSessionWorktree,
      send: (msg: unknown) => sent.push(msg as Record<string, unknown>),
      logger: { warn: () => {} },
    } as unknown as LocalRunnerHostDeps;
    const host = createLocalRunnerHost(deps);
    host.handleMessage({
      type: DESKTOP_RUNNER_IPC_LOCAL_CODE_MODE_FOLDER,
      id: 'q1',
      sessionId: 's1',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
      id: 'q1',
      ok: true,
      folder: '/ws/session-s1',
    });
    expect(prepareLocalSessionWorktree).toHaveBeenCalledWith('s1');
  });
});

describe('prepareLocalSessionWorktree', () => {
  it('waits for a first turn that is making the worktree, then reuses it', async () => {
    const sid = 'turn-and-lookup';
    // The first turn holds the lock while its own ensureWorktree runs.
    expect(tryAcquireSessionWorktreeLock(sid, 'turn-start')).toBe(true);
    let made: string | null = null;
    const provision = vi.fn(async () => made ?? '/repo/app');
    const drainQueue = vi.fn();
    const onReady = vi.fn();
    const pending = prepareLocalSessionWorktree(sid, { provision, onReady, drainQueue });
    await Promise.resolve();
    expect(provision).not.toHaveBeenCalled();
    made = '/ws/session-turn';
    releaseSessionWorktreeLock(sid, 'turn-start');
    await expect(pending).resolves.toBe('/ws/session-turn');
    expect(provision).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(sid, '/ws/session-turn');
    expect(getSessionWorktreeLockOwner(sid)).toBeNull();
    await vi.waitFor(() => expect(drainQueue).toHaveBeenCalledWith(sid));
  });

  it('holds the lock while it provisions, so a turn starting meanwhile queues', async () => {
    const sid = 'lookup-then-turn';
    let finish: (path: string) => void = () => {};
    const provision = vi.fn(
      () =>
        new Promise<string>((done) => {
          finish = done;
        }),
    );
    const pending = prepareLocalSessionWorktree(sid, { provision });
    await vi.waitFor(() => expect(provision).toHaveBeenCalled());
    expect(getSessionWorktreeLockOwner(sid)).toBe('workspace-setup');
    expect(tryAcquireSessionWorktreeLock(sid, 'turn-start')).toBe(false);
    finish('/ws/session-x');
    await expect(pending).resolves.toBe('/ws/session-x');
    expect(getSessionWorktreeLockOwner(sid)).toBeNull();
  });

  it('frees the lock when provisioning fails', async () => {
    const sid = 'lookup-fails';
    await expect(
      prepareLocalSessionWorktree(sid, {
        provision: async () => {
          throw new Error('no network');
        },
      }),
    ).rejects.toThrow('no network');
    expect(getSessionWorktreeLockOwner(sid)).toBeNull();
  });
});
