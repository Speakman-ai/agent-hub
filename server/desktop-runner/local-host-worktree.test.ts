import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createLocalRunnerHost,
  DESKTOP_RUNNER_IPC_IN,
  type HostOutboundMessage,
  type HostSessionRow,
  type LocalRunnerHostDeps,
} from './local-host.js';
import type { LocalPreviewManager } from './local-preview.js';
import {
  ensureLocalSessionWorktree,
  removeLocalSessionWorktree,
  type LocalWorktreeResult,
} from './local-worktree.js';
import { desktopRunnerWorktreeFor, setDesktopRunnerWorktree } from './turn-context.js';
import {
  DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER,
  DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
  DESKTOP_RUNNER_IPC_HUB_CLOSED,
  type RunnerWorktreeCleanupResultFrame,
  type HubTurnFrame,
  type RunnerWorkspaceFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';

const HUB = 'https://hub.example.com';
const SESSION = 'abcd1234-0000-4000-8000-000000000000';

// A test run inside an Agent Hub session inherits that session's git guard.
const GUARD_VARS = [
  'PATH',
  'AGENT_HUB_REAL_GIT',
  'AGENT_HUB_SESSION_ID',
  'AGENT_HUB_PROTECT_SESSION_BRANCH',
  'AGENT_HUB_BLOCK_GIT_WRITES',
] as const;
const savedEnv: Record<string, string | undefined> = {};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  }).trim();
}

let tmp: string;
let linked: string;
let root: string;

beforeEach(() => {
  for (const k of GUARD_VARS) {
    savedEnv[k] = process.env[k];
    if (k !== 'PATH') delete process.env[k];
  }
  process.env.PATH = (savedEnv.PATH ?? '')
    .split(path.delimiter)
    .filter((d) => !d.endsWith(`${path.sep}spawn-guards`))
    .join(path.delimiter);
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'host-wt-')));
  const origin = path.join(tmp, 'origin.git');
  linked = path.join(tmp, 'linked');
  root = path.join(tmp, 'runner-worktrees');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, linked);
  git(linked, 'checkout', '-q', '-b', 'main');
  writeFileSync(path.join(linked, 'a.txt'), 'one');
  git(linked, 'add', 'a.txt');
  git(linked, 'commit', '-q', '-m', 'one');
  git(linked, 'push', '-q', 'origin', 'main');
});

afterEach(() => {
  for (const k of GUARD_VARS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  setDesktopRunnerWorktree(SESSION, null);
  rmSync(tmp, { recursive: true, force: true });
});

/** A runner host wired to a fake Hub transport (`sent`) and a real temp repo. */
function makeHost(overrides: Partial<LocalRunnerHostDeps> = {}) {
  const sessions = new Map<string, HostSessionRow>();
  const sent: HostOutboundMessage[] = [];
  const chatCwds: Array<string | null> = [];
  const prepare = vi.fn(
    (args: Parameters<NonNullable<LocalRunnerHostDeps['prepareWorktree']>>[0]) =>
      ensureLocalSessionWorktree({ ...args, rootDir: root }),
  );
  const deps: LocalRunnerHostDeps = {
    getProjects: () => [
      {
        id: 'local-proj',
        cwd: linked,
        agents: [{ id: 'local-proj-dev', role: 'dev', engine: 'claude-code' }],
        remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'cloud-proj' },
      },
    ],
    getSession: (id) => sessions.get(id),
    createSession: ({ id, agentId, engine, model }) => {
      sessions.set(id, { id, agent_id: agentId, engine, model });
    },
    setSessionEngine: () => {},
    defaultModel: (e) => `${e}-default`,
    setEngineSessionId: (id, cli) => {
      const row = sessions.get(id)!;
      sessions.set(id, { ...row, engine_session_id: cli });
    },
    isKnownEngine: () => true,
    // Where chat.ts would spawn the CLI: its pinned cwd comes from this registry.
    handleChat: vi.fn(async (msg) => {
      chatCwds.push(desktopRunnerWorktreeFor(msg.sessionId));
    }),
    handleCancel: vi.fn(),
    isSessionBusy: () => false,
    addBroadcastTap: () => () => {},
    setSystemPrompt: () => {},
    clearSystemPrompt: () => {},
    ptyHost: {
      attach: vi.fn(async () => ({ snapshot: '', detach: () => {} })),
      get: vi.fn(() => ({ write: vi.fn(), resize: vi.fn(), onExit: () => () => {} })),
    },
    send: (msg) => sent.push(msg as HostOutboundMessage),
    prepareWorktree: prepare,
    setSessionWorktree: setDesktopRunnerWorktree,
    idlePollMs: 1,
    idleChecks: 1,
    logger: { warn: () => {} },
    ...overrides,
  };
  const host = createLocalRunnerHost(deps);
  const workspaces = () =>
    sent.map((m) => m.frame).filter((f): f is RunnerWorkspaceFrame => f.type === 'workspace');
  const done = (turnId = 't1') =>
    vi.waitFor(() =>
      expect(
        sent.some(
          (m) =>
            (m.frame.type === 'turn-done' || m.frame.type === 'turn-error') &&
            'turnId' in m.frame &&
            m.frame.turnId === turnId,
        ),
      ).toBe(true),
    );
  return { host, deps, sessions, sent, chatCwds, prepare, workspaces, done };
}

function turn(overrides: Partial<HubTurnFrame> = {}) {
  const frame: HubTurnFrame = {
    type: 'turn',
    turnId: 't1',
    sessionId: SESSION,
    remoteProjectId: 'cloud-proj',
    agentId: 'cloud-proj-dev',
    agentRole: 'dev',
    engine: 'claude-code',
    model: 'opus',
    message: 'fix the bug',
    systemPrompt: 'HUB PROMPT',
    ...overrides,
  };
  return { type: DESKTOP_RUNNER_IPC_IN, hubUrl: HUB, hubId: 'hub-1', frame };
}

function ptyOpen() {
  return {
    type: DESKTOP_RUNNER_IPC_IN,
    hubUrl: HUB,
    hubId: 'hub-1',
    frame: {
      type: 'pty-open',
      sessionId: SESSION,
      remoteProjectId: 'cloud-proj',
      cols: 80,
      rows: 24,
    },
  };
}

const worktreeDir = () => path.join(root, 'local-proj', 'session-abcd1234');
const sessionBranch = 'agent-hub/local-proj-dev/session-abcd1234';

describe('desktop-run sessions in a local worktree', () => {
  it('gives a project added without a folder its runner checkout on the first turn', async () => {
    const project = {
      id: 'local-proj',
      cwd: '',
      agents: [{ id: 'local-proj-dev', role: 'dev', engine: 'claude-code' }],
      remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'cloud-proj' },
    };
    const provisionFolder = vi.fn(async () => linked);
    const h = makeHost({ getProjects: () => [project], provisionFolder });
    h.host.handleMessage(turn());
    h.host.handleMessage(turn({ turnId: 't2', sessionId: 'ffff0000-0000-4000-8000-000000000000' }));
    await h.done();
    await h.done('t2');
    expect(h.sent.find((m) => m.frame.type === 'turn-error')).toBeUndefined();
    expect(provisionFolder).toHaveBeenCalledTimes(1);
    expect(provisionFolder).toHaveBeenCalledWith('local-proj');
    expect(h.chatCwds).toContain(worktreeDir());
  });

  it('fails the turn without a local path when the checkout cannot be made', async () => {
    const project = {
      id: 'local-proj',
      name: 'Proj',
      cwd: '',
      agents: [{ id: 'local-proj-dev', role: 'dev', engine: 'claude-code' }],
      remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'cloud-proj' },
    };
    const provisionFolder = vi.fn(async () => {
      throw Object.assign(new Error(`${tmp}/x already exists`), { code: 'folder_in_use' });
    });
    const h = makeHost({ getProjects: () => [project], provisionFolder });
    h.host.handleMessage(turn());
    await h.done();
    const error = h.sent.find((m) => m.frame.type === 'turn-error');
    expect(JSON.stringify(error)).toContain('Could not prepare a checkout of Proj');
    expect(JSON.stringify(h.sent)).not.toContain(tmp);
    expect(h.chatCwds).toEqual([]);
  });

  it('runs a new session turn in its own worktree and reports the branch and folder name', async () => {
    const h = makeHost();
    h.host.handleMessage(turn());
    await h.done();
    expect(h.sent.find((m) => m.frame.type === 'turn-error')).toBeUndefined();
    expect(h.chatCwds).toEqual([worktreeDir()]);
    expect(git(worktreeDir(), 'symbolic-ref', '--short', 'HEAD')).toBe(sessionBranch);
    // The linked folder stays on the user's branch.
    expect(git(linked, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(h.workspaces()[0]).toEqual({
      type: 'workspace',
      sessionId: SESSION,
      branch: sessionBranch,
      folderName: 'session-abcd1234',
    });
    // Only basenames leave the machine.
    expect(JSON.stringify(h.workspaces())).not.toContain(tmp);
  });

  it('reports a branch the agent switched to during the turn', async () => {
    const h = makeHost();
    h.deps.handleChat = vi.fn(async () => {
      git(worktreeDir(), 'checkout', '-q', '-b', 'agent-picked');
    });
    h.host.handleMessage(turn());
    await h.done();
    expect(h.workspaces().map((f) => f.branch)).toEqual([sessionBranch, 'agent-picked']);
  });

  it('cuts from the local branch with a note when the fetch fails', async () => {
    git(linked, 'remote', 'set-url', 'origin', path.join(tmp, 'missing.git'));
    const h = makeHost();
    h.host.handleMessage(turn());
    await h.done();
    expect(h.workspaces()[0]).toMatchObject({ branch: sessionBranch });
    expect(h.workspaces()[0]?.note).toMatch(/Could not fetch origin/);
    expect(h.chatCwds).toEqual([worktreeDir()]);
  });

  it('never sends a local path to the Hub when the fetch fails on a file-path origin', async () => {
    // Git names this path in its error: "'<tmp>/private/repo.git' does not appear to be a git repository".
    git(linked, 'remote', 'set-url', 'origin', path.join(tmp, 'private', 'repo.git'));
    const h = makeHost();
    h.host.handleMessage(turn());
    await h.done();
    expect(h.workspaces()[0]?.note).toMatch(
      /Could not fetch origin \(origin is missing or is not a git repository\)/,
    );
    const wire = JSON.stringify(h.sent.map((m) => m.frame));
    expect(wire).not.toContain(tmp);
    expect(wire).not.toContain('private');
  });

  it('keeps a session whose CLI conversation began in the linked folder there', async () => {
    const h = makeHost();
    h.sessions.set(SESSION, {
      id: SESSION,
      agent_id: 'local-proj-dev',
      engine: 'claude-code',
      model: 'opus',
      engine_session_id: 'cli-1',
    });
    h.host.handleMessage(turn());
    await h.done();
    expect(h.chatCwds).toEqual([null]);
    expect(h.prepare).toHaveBeenCalledWith(expect.objectContaining({ reuseOnly: true }));
    expect(h.workspaces()[0]).toMatchObject({ branch: 'main', folderName: 'linked' });
  });

  it('opens the terminal in the worktree and re-reports the branch when it closes', async () => {
    const h = makeHost();
    let cwdAtAttach: string | null = null;
    h.deps.ptyHost.attach = vi.fn(async () => {
      cwdAtAttach = desktopRunnerWorktreeFor(SESSION);
      return { snapshot: '', detach: () => {} };
    });
    h.host.handleMessage(ptyOpen());
    await vi.waitFor(() => expect(h.deps.ptyHost.attach).toHaveBeenCalled());
    expect(cwdAtAttach).toBe(worktreeDir());
    await vi.waitFor(() => expect(h.workspaces()).toHaveLength(1));

    git(worktreeDir(), 'switch', '-q', '-c', 'typed-in-terminal');
    h.host.handleMessage({
      type: DESKTOP_RUNNER_IPC_IN,
      hubUrl: HUB,
      hubId: 'hub-1',
      frame: { type: 'pty-close', sessionId: SESSION },
    });
    await vi.waitFor(() => expect(h.workspaces()).toHaveLength(2));
    expect(h.workspaces()[1]?.branch).toBe('typed-in-terminal');
  });

  it('re-reports a branch change whose report was lost when the Hub connection ended', async () => {
    const h = makeHost();
    h.host.handleMessage(ptyOpen());
    await vi.waitFor(() => expect(h.workspaces()).toHaveLength(1));
    git(worktreeDir(), 'switch', '-q', '-c', 'before-disconnect');
    // The connection ends: the terminal closes, but its report has nowhere to go.
    h.host.handleMessage({ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: HUB });
    await new Promise((r) => setTimeout(r, 50));
    expect(h.workspaces()).toHaveLength(1);

    // Reconnected: the next turn reports the branch the Hub never saw.
    h.host.handleMessage(turn());
    await h.done();
    expect(h.workspaces().map((f) => f.branch)).toEqual([sessionBranch, 'before-disconnect']);
  });

  describe('a preview start that is still setting up the worktree', () => {
    function pendingStart() {
      let release!: (r: LocalWorktreeResult) => void;
      const manager = {
        watch: vi.fn(),
        start: vi.fn(() => ({ ok: true })),
        stop: vi.fn(),
        hold: vi.fn(() => () => {}),
        setSpec: vi.fn(),
        hubUrlOf: vi.fn((): string | null => null),
        folderOf: vi.fn((): string | null => null),
      };
      const prepareWorktree = vi.fn(
        () => new Promise<LocalWorktreeResult>((resolve) => (release = resolve)),
      );
      const h = makeHost({
        prepareWorktree,
        createPreview: () => manager as unknown as LocalPreviewManager,
      });
      h.host.handleMessage({
        type: DESKTOP_RUNNER_IPC_IN,
        hubUrl: HUB,
        hubId: 'hub-1',
        frame: {
          type: 'preview-start',
          sessionId: SESSION,
          remoteProjectId: 'cloud-proj',
          devServer: {
            startCommand: 'npm run dev',
            buildCommand: null,
            cwd: null,
            env: {},
            port: 3000,
          },
        },
      });
      const resolveWorktree = async () => {
        await vi.waitFor(() => expect(prepareWorktree).toHaveBeenCalled());
        release({
          kind: 'worktree',
          path: worktreeDir(),
          branch: sessionBranch,
          created: true,
          note: null,
        });
        await new Promise((r) => setTimeout(r, 20));
      };
      return { h, manager, resolveWorktree };
    }

    it('starts once the worktree is ready', async () => {
      const t = pendingStart();
      await t.resolveWorktree();
      expect(t.manager.start).toHaveBeenCalledWith(
        SESSION,
        expect.objectContaining({ folder: worktreeDir() }),
        expect.anything(),
      );
    });

    it('does not start after a preview-stop arrived meanwhile', async () => {
      const t = pendingStart();
      await vi.waitFor(() => expect(t.h.deps.prepareWorktree).toHaveBeenCalled());
      t.h.host.handleMessage({
        type: DESKTOP_RUNNER_IPC_IN,
        hubUrl: HUB,
        hubId: 'hub-1',
        frame: { type: 'preview-stop', sessionId: SESSION },
      });
      await t.resolveWorktree();
      expect(t.manager.start).not.toHaveBeenCalled();
      expect(t.h.workspaces()).toEqual([]);
    });

    it('does not start after the Hub connection ended, even if it reconnected', async () => {
      const t = pendingStart();
      await vi.waitFor(() => expect(t.h.deps.prepareWorktree).toHaveBeenCalled());
      t.h.host.handleMessage({ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: HUB });
      // A frame from the reconnected Hub.
      t.h.host.handleMessage({
        type: DESKTOP_RUNNER_IPC_IN,
        hubUrl: HUB,
        hubId: 'hub-1',
        frame: { type: 'cancel', turnId: 'none' },
      });
      await t.resolveWorktree();
      expect(t.manager.start).not.toHaveBeenCalled();
    });
  });

  it('creates one worktree when the terminal and a turn arrive together', async () => {
    const h = makeHost();
    h.host.handleMessage(ptyOpen());
    h.host.handleMessage(turn());
    await h.done();
    const results = await Promise.all(
      h.prepare.mock.results.map((r) => r.value as Promise<LocalWorktreeResult>),
    );
    expect(results.filter((r) => r.kind === 'worktree' && r.created)).toHaveLength(1);
    expect(h.chatCwds).toEqual([worktreeDir()]);
  });

  it('fails the turn, without running it, when the worktree cannot be made', async () => {
    const h = makeHost({
      prepareWorktree: vi.fn(async () =>
        Promise.reject(
          new Error(`Command failed: git worktree add ${tmp}/secret/wt\nfatal: could not create`),
        ),
      ),
    });
    h.host.handleMessage(turn());
    await h.done();
    const err = h.sent.find((m) => m.frame.type === 'turn-error')?.frame;
    expect(err).toMatchObject({ code: 'failed' });
    expect(err && 'message' in err && err.message).toBe(
      "Could not create the session worktree: git failed. Details are in the desktop app's log.",
    );
    expect(h.deps.handleChat).not.toHaveBeenCalled();
  });

  it('strips the worktree and home paths from a terminal error', async () => {
    const h = makeHost();
    h.deps.ptyHost.attach = vi.fn(async () => {
      throw new Error(`spawn /bin/zsh ENOENT (cwd ${worktreeDir()}, helper ${tmp}/x)`);
    });
    h.host.handleMessage(ptyOpen());
    await vi.waitFor(() => expect(h.sent.some((m) => m.frame.type === 'pty-error')).toBe(true));
    const err = h.sent.find((m) => m.frame.type === 'pty-error')?.frame;
    const message = err && 'message' in err ? err.message : '';
    expect(message).toContain('cwd session-abcd1234');
    expect(message).not.toContain(worktreeDir());
  });

  it('reports nothing and stays in the linked folder without worktree support', async () => {
    const h = makeHost({ prepareWorktree: undefined });
    h.host.handleMessage(turn());
    await h.done();
    expect(h.workspaces()).toEqual([]);
    expect(h.chatCwds).toEqual([null]);
  });
});

describe('Code mode folder requests from Electron main', () => {
  const request = (overrides: Record<string, unknown> = {}) => ({
    type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER,
    id: 'req-1',
    hubUrl: HUB,
    hubId: 'hub-1',
    sessionId: SESSION,
    remoteProjectId: 'cloud-proj',
    ...overrides,
  });
  const replies = (sent: unknown[]) =>
    sent.filter(
      (m) => (m as { type?: string }).type === DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
    ) as Array<{ id: string; ok: boolean; folder?: string; error?: string }>;

  it('answers main with the session worktree, creating it on first use', async () => {
    const h = makeHost();
    expect(h.host.handleMessage(request())).toBe(true);
    await vi.waitFor(() => expect(replies(h.sent)).toHaveLength(1));
    expect(replies(h.sent)[0]).toMatchObject({ id: 'req-1', ok: true, folder: worktreeDir() });
    expect(git(worktreeDir(), 'symbolic-ref', '--short', 'HEAD')).toBe(sessionBranch);
    // The Hub only ever hears the folder name.
    const hubFrames = () => h.sent.filter((m) => 'frame' in m).map((m) => m.frame);
    await vi.waitFor(() =>
      expect(hubFrames().filter((f) => f.type === 'workspace')).toHaveLength(1),
    );
    expect(JSON.stringify(hubFrames())).not.toContain(tmp);
  });

  it('refuses a project that no folder on this machine is linked to', async () => {
    const h = makeHost();
    h.host.handleMessage(request({ remoteProjectId: 'other-proj' }));
    await vi.waitFor(() => expect(replies(h.sent)).toHaveLength(1));
    expect(replies(h.sent)[0]).toMatchObject({ ok: false });
    expect(replies(h.sent)[0].error).toMatch(/No folder on this computer is linked/);
    expect(h.prepare).not.toHaveBeenCalled();
  });

  it('refuses a session id that belongs to another local project', async () => {
    const h = makeHost();
    h.sessions.set(SESSION, { id: SESSION, agent_id: 'someone-else' });
    h.host.handleMessage(request());
    await vi.waitFor(() => expect(replies(h.sent)).toHaveLength(1));
    expect(replies(h.sent)[0]).toMatchObject({ ok: false });
  });

  it('rejects a malformed request', async () => {
    const h = makeHost();
    h.host.handleMessage(request({ sessionId: 42 }));
    await vi.waitFor(() => expect(replies(h.sent)).toHaveLength(1));
    expect(replies(h.sent)[0]).toEqual({
      type: DESKTOP_RUNNER_IPC_CODE_MODE_FOLDER_RESULT,
      id: 'req-1',
      ok: false,
      error: 'Malformed Code mode request.',
    });
  });
});

describe('removing a session worktree for the Hub', () => {
  const cleanupFrame = (over: Record<string, unknown> = {}) => ({
    type: DESKTOP_RUNNER_IPC_IN,
    hubUrl: HUB,
    hubId: 'hub-1',
    frame: {
      type: 'worktree-cleanup',
      cleanupId: 'c1',
      sessionId: SESSION,
      remoteProjectId: 'cloud-proj',
      worktreeName: 'session-abcd1234',
      pushedSha: null,
      ...over,
    },
  });
  /**
   * `hub.proceed` is how the fake Hub answers a removal confirm: true, false
   * (the session was restored) or null (never answers).
   */
  const makeCleanupHost = (
    overrides: Partial<LocalRunnerHostDeps> = {},
    hub: { proceed: boolean | null } = { proceed: true },
  ) => {
    const remove = vi.fn(
      (args: Parameters<NonNullable<LocalRunnerHostDeps['removeWorktree']>>[0]) =>
        removeLocalSessionWorktree({ ...args, rootDir: root }),
    );
    const h = makeHost({ removeWorktree: remove, ...overrides });
    const send = h.deps.send;
    h.deps.send = (msg) => {
      send(msg);
      const frame = (msg as HostOutboundMessage).frame;
      if (frame?.type !== 'worktree-cleanup-confirm' || hub.proceed === null) return;
      const proceed = hub.proceed;
      queueMicrotask(() =>
        h.host.handleMessage({
          type: DESKTOP_RUNNER_IPC_IN,
          hubUrl: HUB,
          hubId: 'hub-1',
          frame: {
            type: 'worktree-cleanup-confirmed',
            cleanupId: frame.cleanupId,
            sessionId: frame.sessionId,
            proceed,
          },
        }),
      );
    };
    const result = () =>
      h.sent
        .map((m) => m.frame)
        .find((f): f is RunnerWorktreeCleanupResultFrame => f.type === 'worktree-cleanup-result');
    const confirms = () => h.sent.filter((m) => m.frame?.type === 'worktree-cleanup-confirm');
    return { ...h, remove, result, confirms };
  };
  const hasBranch = (branch: string) => git(linked, 'branch', '--list', branch).length > 0;

  it('removes the worktree and branch a turn made, and forgets the folder', async () => {
    const h = makeCleanupHost();
    h.host.handleMessage(turn());
    await h.done();
    expect(desktopRunnerWorktreeFor(SESSION)).toBe(worktreeDir());

    h.host.handleMessage(cleanupFrame());
    await vi.waitFor(() => expect(h.result()).toBeDefined());

    expect(h.remove).toHaveBeenCalledWith({
      projectId: 'local-proj',
      sessionId: SESSION,
      worktreeName: 'session-abcd1234',
      pushedSha: null,
      confirm: expect.any(Function),
    });
    expect(h.confirms()).toHaveLength(1);
    expect(h.result()).toMatchObject({
      cleanupId: 'c1',
      outcome: 'removed',
      branch: sessionBranch,
      branchKept: false,
    });
    expect(existsSync(worktreeDir())).toBe(false);
    expect(hasBranch(sessionBranch)).toBe(false);
    expect(desktopRunnerWorktreeFor(SESSION)).toBeNull();
    expect(git(linked, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
  });

  it('keeps a worktree with uncommitted work and says so, without its path', async () => {
    const h = makeCleanupHost();
    h.host.handleMessage(turn());
    await h.done();
    writeFileSync(path.join(worktreeDir(), 'wip.txt'), 'draft');

    h.host.handleMessage(cleanupFrame());
    await vi.waitFor(() => expect(h.result()).toBeDefined());

    expect(h.result()).toMatchObject({ outcome: 'kept-dirty', branchKept: true });
    expect(h.result()!.message).toContain('session-abcd1234 has 1 uncommitted change');
    expect(h.result()!.message).not.toContain(tmp);
    expect(existsSync(path.join(worktreeDir(), 'wip.txt'))).toBe(true);
  });

  it('removes nothing when the session was restored while the request was on its way', async () => {
    // Pause before the machine's checks, restore on the Hub, then resume.
    let resume!: () => void;
    const paused = new Promise<void>((r) => {
      resume = r;
    });
    const hub = { proceed: true as boolean | null };
    const h = makeCleanupHost(
      {
        removeWorktree: vi.fn(async (args) => {
          await paused;
          return removeLocalSessionWorktree({ ...args, rootDir: root });
        }),
      },
      hub,
    );
    h.host.handleMessage(turn());
    await h.done();
    h.host.handleMessage(cleanupFrame());
    hub.proceed = false;
    resume();
    await vi.waitFor(() => expect(h.result()).toBeDefined());

    expect(h.confirms()).toHaveLength(1);
    expect(h.result()).toMatchObject({ outcome: 'cancelled' });
    expect(existsSync(worktreeDir())).toBe(true);
    expect(git(linked, 'branch', '--list', sessionBranch)).not.toBe('');

    // The restored session keeps working in the same folder.
    h.host.handleMessage(turn({ turnId: 't2' }));
    await h.done('t2');
    expect(h.chatCwds).toEqual([worktreeDir(), worktreeDir()]);
  });

  it('answers busy, removing nothing, when the desktop app says the folder is in use', async () => {
    const h = makeCleanupHost();
    const send = h.deps.send;
    // Electron main answers the confirm itself while a Code mode window is open.
    h.deps.send = (msg) => {
      const frame = (msg as HostOutboundMessage).frame;
      if (frame?.type !== 'worktree-cleanup-confirm') return send(msg);
      queueMicrotask(() =>
        h.host.handleMessage({
          type: DESKTOP_RUNNER_IPC_IN,
          hubUrl: HUB,
          hubId: 'hub-1',
          frame: {
            type: 'worktree-cleanup-confirmed',
            cleanupId: frame.cleanupId,
            sessionId: frame.sessionId,
            proceed: false,
            inUse: true,
          },
        }),
      );
    };
    h.host.handleMessage(turn());
    await h.done();
    h.host.handleMessage(cleanupFrame());
    await vi.waitFor(() => expect(h.result()).toBeDefined());
    expect(h.result()).toMatchObject({ outcome: 'busy' });
    expect(existsSync(worktreeDir())).toBe(true);
  });

  it('removes nothing when the Hub never confirms', async () => {
    const h = makeCleanupHost({ cleanupConfirmTimeoutMs: 20 }, { proceed: null });
    h.host.handleMessage(turn());
    await h.done();
    h.host.handleMessage(cleanupFrame());
    await vi.waitFor(() => expect(h.result()).toBeDefined());
    expect(h.result()).toMatchObject({ outcome: 'cancelled' });
    expect(existsSync(worktreeDir())).toBe(true);
  });

  it('removes the folder on the retry after a confirm that timed out', async () => {
    const hub = { proceed: null as boolean | null };
    const h = makeCleanupHost({ cleanupConfirmTimeoutMs: 20 }, hub);
    h.host.handleMessage(turn());
    await h.done();
    h.host.handleMessage(cleanupFrame());
    await vi.waitFor(() => expect(h.result()).toMatchObject({ outcome: 'cancelled' }));
    expect(existsSync(worktreeDir())).toBe(true);

    // The Hub kept the entry and sends it again; this time the confirm is answered.
    hub.proceed = true;
    h.host.handleMessage(cleanupFrame());
    await vi.waitFor(() =>
      expect(
        h.sent.some(
          (m) => m.frame?.type === 'worktree-cleanup-result' && m.frame.outcome === 'removed',
        ),
      ).toBe(true),
    );
    expect(existsSync(worktreeDir())).toBe(false);
  });

  it('removes nothing when the Hub connection ends before it confirms', async () => {
    const h = makeCleanupHost({}, { proceed: null });
    h.host.handleMessage(turn());
    await h.done();
    h.host.handleMessage(cleanupFrame());
    await vi.waitFor(() => expect(h.confirms()).toHaveLength(1));
    h.host.handleMessage({ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: HUB });
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(worktreeDir())).toBe(true);
  });

  it('makes a turn sent during removal wait, then run in a fresh worktree', async () => {
    let resume!: () => void;
    const paused = new Promise<void>((r) => {
      resume = r;
    });
    const h = makeCleanupHost({
      removeWorktree: vi.fn(async (args) => {
        await paused;
        return removeLocalSessionWorktree({ ...args, rootDir: root });
      }),
    });
    h.host.handleMessage(turn());
    await h.done();
    const first = git(worktreeDir(), 'rev-parse', '--git-dir');

    h.host.handleMessage(cleanupFrame());
    h.host.handleMessage(turn({ turnId: 't2' }));
    // A second request for the same session while one runs is answered busy.
    h.host.handleMessage(cleanupFrame({ cleanupId: 'c2' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(h.deps.handleChat).toHaveBeenCalledTimes(1);
    expect(existsSync(worktreeDir())).toBe(true);

    resume();
    await h.done('t2');
    const results = h.sent
      .map((m) => m.frame)
      .filter((f): f is RunnerWorktreeCleanupResultFrame => f.type === 'worktree-cleanup-result');
    expect(results.map((r) => [r.cleanupId, r.outcome])).toEqual([
      ['c2', 'busy'],
      ['c1', 'removed'],
    ]);
    // The waiting turn ran after removal, in a worktree made again for it.
    expect(h.deps.handleChat).toHaveBeenCalledTimes(2);
    expect(h.chatCwds).toEqual([worktreeDir(), worktreeDir()]);
    expect(existsSync(worktreeDir())).toBe(true);
    expect(git(worktreeDir(), 'rev-parse', '--git-dir')).toBe(first);
  });

  it('answers busy while a turn runs, without touching the folder', async () => {
    const h = makeCleanupHost({ isSessionBusy: () => true });
    h.host.handleMessage(cleanupFrame());
    await vi.waitFor(() => expect(h.result()).toBeDefined());
    expect(h.result()).toMatchObject({ outcome: 'busy' });
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('answers not_linked for a project this machine has no folder for', async () => {
    const h = makeCleanupHost();
    h.host.handleMessage(cleanupFrame({ remoteProjectId: 'other-proj' }));
    await vi.waitFor(() => expect(h.result()).toBeDefined());
    expect(h.result()).toMatchObject({ outcome: 'not_linked' });
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('drops a cleanup naming a folder other than the session worktree', async () => {
    const h = makeCleanupHost();
    h.host.handleMessage(turn());
    await h.done();
    for (const worktreeName of ['../linked', 'session-ffffffff', 'linked']) {
      h.host.handleMessage(cleanupFrame({ worktreeName }));
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(h.result()).toBeUndefined();
    expect(h.remove).not.toHaveBeenCalled();
    expect(existsSync(worktreeDir())).toBe(true);
  });
});
