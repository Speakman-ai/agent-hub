import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { DESKTOP_RUNNER_IPC_TURN_SNAPSHOT } from '../shared/utils/desktopRunnerProtocol.js';
import { createTurnChanges } from './code-mode-turn-changes.js';
import {
  CodeServerError,
  type CodeServerInstance,
  type StartCodeServerOptions,
} from './code-server-runtime.js';
import {
  CODE_MODE_FOLDER_ATTEMPTS,
  codeModeSessionKey,
  createCodeModeSessions,
  type CodeModeStatus,
  type CodeModeSessionHandle,
  type CodeModeSessionsDeps,
} from './code-mode-sessions.js';
import type { ComposerInsert, EditorSelection } from './code-mode-editor-protocol.js';

const TARGET = { sessionId: 's-1', hubUrl: 'https://hub.example.com', projectId: 'proj' };
const FOLDER = '/work/proj/session-s-1';
const owner = (sessionId: string) => codeModeSessionKey(TARGET.hubUrl, sessionId);

function instance(folder = FOLDER): CodeServerInstance {
  return {
    folder,
    port: 41234,
    origin: 'http://127.0.0.1:41234',
    url: `http://127.0.0.1:41234/?folder=${encodeURIComponent(folder)}`,
    pid: 999,
    cookie: { name: 'code-server-session-abc', value: 'secret' },
  };
}

interface FakeWindow extends CodeModeSessionHandle {
  calls: string[];
  statuses: CodeModeStatus[];
  close(): void;
  retry(): void;
  /** Fire the window's focus listeners, as the OS focusing it would. */
  gainFocus(): void;
  focused: number;
  hasFocus: boolean;
  panelCalls: string[];
  inserted: ComposerInsert[];
  panelOffline: boolean;
  closeGuard: { needed(): boolean; confirm(): Promise<boolean> } | null;
  pane: 'editor' | 'panel' | 'browser' | null;
  /** Close as the user would: through the close guard. */
  requestClose(): Promise<boolean>;
}

function fakeWindow(log: string[]): FakeWindow {
  const closed: Array<() => void> = [];
  const retry: Array<() => void> = [];
  const onFocus: Array<() => void> = [];
  let destroyed = false;
  const w: FakeWindow = {
    calls: [],
    statuses: [],
    focused: 0,
    hasFocus: false,
    panelCalls: [],
    inserted: [],
    panelOffline: false,
    closeGuard: null,
    pane: null,
    switchFocus: () => {
      w.panelCalls.push('switch');
    },
    focusedPane: () => w.pane,
    setCloseGuard: (guard) => {
      w.closeGuard = guard;
    },
    requestClose: async () => {
      if (w.closeGuard?.needed() && !(await w.closeGuard.confirm())) return false;
      w.close();
      return true;
    },
    focusEditor: () => {
      w.panelCalls.push('editor');
    },
    insertIntoComposer: (selection) => {
      if (w.panelOffline) return { ok: false, message: 'The Agent Hub panel is offline.' };
      w.inserted.push(selection);
      return { ok: true };
    },
    focus: () => {
      w.focused += 1;
    },
    isDestroyed: () => destroyed,
    isFocused: () => w.hasFocus,
    togglePanel: () => {
      w.panelCalls.push('toggle');
    },
    toggleBrowser: (show?: boolean) => {
      w.panelCalls.push(show === undefined ? 'toggle-browser' : `toggle-browser:${show}`);
    },
    showChanges: () => {
      w.panelCalls.push('show-changes');
    },
    openInBrowser: (url) => {
      w.panelCalls.push(`browse ${url}`);
      return url.startsWith('file:')
        ? { ok: false, message: 'The browser opens web addresses (http and https) only.' }
        : { ok: true };
    },
    debugBrowser: () => null,
    browserCapture: () => null,
    browserControl: () => null,
    browserDebugger: () => null,
    focusPanelTab: (tab, target) => {
      w.panelCalls.push(target ? `tab ${tab} ${JSON.stringify(target)}` : `tab ${tab}`);
    },
    onClosed: (l) => closed.push(l),
    onFocused: (l) => onFocus.push(l),
    gainFocus: () => {
      for (const l of onFocus) l();
    },
    onRetry: (l) => retry.push(l),
    showStatus: (s) => {
      w.statuses.push(s);
    },
    setCookie: vi.fn(async (origin: string, cookie: { name: string }) => {
      log.push(`cookie ${origin} ${cookie.name}`);
    }),
    loadEditor: vi.fn(async (url: string) => {
      log.push(`load ${url}`);
    }),
    close: () => {
      destroyed = true;
      for (const l of closed) l();
    },
    retry: () => {
      for (const l of retry) l();
    },
  };
  return w;
}

function setup(overrides: Partial<CodeModeSessionsDeps> = {}) {
  const log: string[] = [];
  const windows: FakeWindow[] = [];
  const created: Array<Parameters<CodeModeSessionsDeps['createHostedView']>[0]> = [];
  const runtime = {
    startCodeServer: vi.fn(async ({ folder }: StartCodeServerOptions) => {
      log.push(`start ${folder}`);
      return instance(folder);
    }),
    stopCodeServer: vi.fn(async (folder: string) => {
      log.push(`stop ${folder}`);
    }),
  };
  const resolveFolder = vi.fn(async () => ({ ok: true as const, folder: FOLDER }));
  const manager = createCodeModeSessions({
    runtime,
    resolveFolder,
    createHostedView: (opts) => {
      created.push(opts);
      const w = fakeWindow(log);
      windows.push(w);
      return w;
    },
    ...overrides,
  });
  return { manager, runtime, resolveFolder, windows, created, log };
}

describe('Code views', () => {
  it('gives the window its Hub, project and folder, so the panel loads the session there and flows save in it', async () => {
    const h = setup();
    await h.manager.open(TARGET);
    expect(h.created).toEqual([
      {
        sessionId: 's-1',
        hubUrl: TARGET.hubUrl,
        projectId: 'proj',
        hub: 'remote',
        folder: FOLDER,
      },
    ]);
  });

  it('follows the session ship state while its window is open, and stops on close', async () => {
    const shipState = { start: vi.fn(), stop: vi.fn() };
    const h = setup({ shipState });
    await h.manager.open(TARGET);
    await h.manager.open(TARGET);
    expect(shipState.start).toHaveBeenCalledTimes(1);
    expect(shipState.start).toHaveBeenCalledWith(TARGET);
    expect(shipState.stop).not.toHaveBeenCalled();
    h.windows[0].close();
    expect(shipState.stop).toHaveBeenCalledWith('s-1');
  });

  it('follows the session epic while its window is open, refreshes on focus, stops on close', async () => {
    const epicProgress = { start: vi.fn(), stop: vi.fn(), refresh: vi.fn() };
    const h = setup({ epicProgress });
    await h.manager.open(TARGET);
    expect(epicProgress.start).toHaveBeenCalledWith(TARGET);
    expect(h.manager.isFocused('s-1')).toBe(false);
    h.windows[0].hasFocus = true;
    expect(h.manager.isFocused('s-1')).toBe(true);
    h.windows[0].gainFocus();
    expect(epicProgress.refresh).toHaveBeenCalledWith('s-1');
    h.windows[0].close();
    expect(epicProgress.stop).toHaveBeenCalledWith('s-1');
    expect(h.manager.isFocused('s-1')).toBe(false);
  });

  it('opens the panel on a card or an epic the editor names', async () => {
    const h = setup();
    await h.manager.open(TARGET);
    expect(h.manager.focusPanelTab('s-1', 'board', { cardId: 'c-1' })).toBe(true);
    expect(h.manager.focusPanelTab('s-1', 'epic', { epicId: 'e-1' })).toBe(true);
    expect(h.windows[0].panelCalls).toEqual([
      'tab board {"cardId":"c-1"}',
      'tab epic {"epicId":"e-1"}',
    ]);
  });

  it('toggles the panel only in the focused Code view', async () => {
    const h = setup();
    await h.manager.open(TARGET);
    expect(h.manager.togglePanel()).toBe(false);
    h.windows[0].hasFocus = true;
    expect(h.manager.togglePanel()).toBe(true);
    expect(h.windows[0].panelCalls).toEqual(['toggle']);
  });

  it('toggles the browser only in the focused Code view', async () => {
    const h = setup();
    await h.manager.open(TARGET);
    expect(h.manager.toggleBrowser()).toBe(false);
    h.windows[0].hasFocus = true;
    expect(h.manager.toggleBrowser()).toBe(true);
    expect(h.windows[0].panelCalls).toEqual(['toggle-browser']);
  });

  it("shows the session window's browser once its editor is up", async () => {
    const h = setup();
    expect(h.manager.showBrowser('s-1')).toEqual({
      ok: false,
      error: 'The Code view for this session is closed.',
    });
    await h.manager.open(TARGET);
    expect(h.manager.showBrowser('s-1')).toEqual({ ok: true });
    expect(h.windows[0].panelCalls).toContain('toggle-browser:true');
  });

  it("reveals the session window's Agent changes view once its editor is up", async () => {
    const h = setup();
    expect(h.manager.showChanges('s-1')).toEqual({
      ok: false,
      error: 'The Code view for this session is closed.',
    });
    await h.manager.open(TARGET);
    expect(h.manager.showChanges('s-1')).toEqual({ ok: true });
    expect(h.windows[0].panelCalls).toContain('show-changes');
  });

  it("opens a suggested URL in the session window's browser", async () => {
    const h = setup();
    expect(h.manager.openInBrowser('s-1', 'http://localhost:3000/')).toEqual({
      ok: false,
      error: 'The Code view for this session is closed.',
    });
    await h.manager.open(TARGET);
    expect(h.manager.openInBrowser('s-1', 'http://localhost:3000/')).toEqual({ ok: true });
    expect(h.manager.openInBrowser('s-1', 'file:///etc/hosts')).toMatchObject({ ok: false });
    expect(h.windows[0].panelCalls).toContain('browse http://localhost:3000/');
    expect(h.manager.browserOf('s-1')).toBeNull();
  });

  it('focuses a session window on a panel tab, and reports when there is none', async () => {
    const h = setup();
    expect(h.manager.focusPanelTab('s-1', 'chat')).toBe(false);
    await h.manager.open(TARGET);
    const before = h.windows[0].focused;
    expect(h.manager.focusPanelTab('s-1', 'chat')).toBe(true);
    expect(h.windows[0].panelCalls).toEqual(['tab chat']);
    expect(h.windows[0].focused).toBe(before + 1);
  });

  it('starts code-server, sets the cookie, then loads the editor, in that order', async () => {
    const h = setup();
    await expect(h.manager.open(TARGET)).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(h.windows[0].statuses.at(-1)).toEqual({ state: 'ready' }));
    const inst = instance();
    expect(h.log).toEqual([
      `start ${FOLDER}`,
      `cookie ${inst.origin} ${inst.cookie.name}`,
      `load ${inst.url}`,
    ]);
    expect(h.windows[0].setCookie).toHaveBeenCalledWith(inst.origin, inst.cookie);
  });

  it('never loads the editor before startCodeServer resolves', async () => {
    let release!: (i: CodeServerInstance) => void;
    const h = setup();
    h.runtime.startCodeServer.mockImplementationOnce(
      () => new Promise<CodeServerInstance>((resolve) => (release = resolve)),
    );
    await h.manager.open(TARGET);
    await Promise.resolve();
    expect(h.windows[0].loadEditor).not.toHaveBeenCalled();
    expect(h.windows[0].setCookie).not.toHaveBeenCalled();
    release(instance());
    await vi.waitFor(() => expect(h.windows[0].loadEditor).toHaveBeenCalledTimes(1));
  });

  it('shows download progress while the editor is fetched', async () => {
    const h = setup();
    h.runtime.startCodeServer.mockImplementationOnce(async ({ folder, onProgress }) => {
      onProgress?.({ phase: 'download', receivedBytes: 5, totalBytes: 10 });
      onProgress?.({ phase: 'verify' });
      onProgress?.({ phase: 'extract' });
      onProgress?.({ phase: 'start' });
      return instance(folder);
    });
    await h.manager.open(TARGET);
    await vi.waitFor(() => expect(h.windows[0].statuses.at(-1)).toEqual({ state: 'ready' }));
    expect(h.windows[0].statuses).toEqual([
      { state: 'starting' },
      { state: 'download', receivedBytes: 5, totalBytes: 10 },
      { state: 'verify' },
      { state: 'extract' },
      { state: 'starting' },
      { state: 'ready' },
    ]);
  });

  it('keeps one window per session: reopening focuses it', async () => {
    const h = setup();
    await h.manager.open(TARGET);
    await h.manager.open(TARGET);
    expect(h.windows).toHaveLength(1);
    expect(h.windows[0].focused).toBe(2);
    expect(h.runtime.startCodeServer).toHaveBeenCalledTimes(1);
    expect(h.manager.sessions()).toEqual(['s-1']);
  });

  it('makes one window when open is called twice before the folder resolves', async () => {
    const h = setup();
    await Promise.all([h.manager.open(TARGET), h.manager.open(TARGET)]);
    expect(h.windows).toHaveLength(1);
    expect(h.resolveFolder).toHaveBeenCalledTimes(1);
  });

  it('opens a separate window for another session', async () => {
    const h = setup();
    h.resolveFolder
      .mockResolvedValueOnce({ ok: true, folder: FOLDER })
      .mockResolvedValueOnce({ ok: true, folder: '/work/proj/session-s-2' });
    await h.manager.open(TARGET);
    await h.manager.open({ ...TARGET, sessionId: 's-2' });
    expect(h.windows).toHaveLength(2);
    expect(h.manager.sessions()).toEqual(['s-1', 's-2']);
  });

  it('stops the folder server when the window closes, and reopens fresh after', async () => {
    const h = setup();
    await h.manager.open(TARGET);
    await vi.waitFor(() => expect(h.windows[0].statuses.at(-1)).toEqual({ state: 'ready' }));
    h.windows[0].close();
    expect(h.runtime.stopCodeServer).toHaveBeenCalledWith(FOLDER);
    expect(h.manager.sessions()).toEqual([]);
    await h.manager.open(TARGET);
    expect(h.windows).toHaveLength(2);
  });

  it('closing while code-server starts stops it and never loads the editor', async () => {
    let release!: (i: CodeServerInstance) => void;
    const h = setup();
    h.runtime.startCodeServer.mockImplementationOnce(
      () => new Promise<CodeServerInstance>((resolve) => (release = resolve)),
    );
    await h.manager.open(TARGET);
    h.windows[0].close();
    expect(h.runtime.stopCodeServer).toHaveBeenCalledWith(FOLDER);
    release(instance());
    await new Promise((r) => setTimeout(r, 0));
    expect(h.windows[0].setCookie).not.toHaveBeenCalled();
    expect(h.windows[0].loadEditor).not.toHaveBeenCalled();
  });

  it('shows the readable error and starts again on Retry', async () => {
    const h = setup();
    h.runtime.startCodeServer.mockRejectedValueOnce(
      new CodeServerError('download', 'Could not download the code editor: offline'),
    );
    await h.manager.open(TARGET);
    await vi.waitFor(() =>
      expect(h.windows[0].statuses.at(-1)).toEqual({
        state: 'error',
        message: 'Could not download the code editor: offline',
      }),
    );
    expect(h.windows[0].loadEditor).not.toHaveBeenCalled();
    h.windows[0].retry();
    await vi.waitFor(() => expect(h.windows[0].statuses.at(-1)).toEqual({ state: 'ready' }));
    expect(h.runtime.startCodeServer).toHaveBeenCalledTimes(2);
  });

  it('shows an error when the editor page fails to load', async () => {
    const h = setup({
      createHostedView: () => {
        const w = fakeWindow([]);
        (w.loadEditor as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
          new Error('ERR_CONNECTION_REFUSED'),
        );
        h.windows.push(w);
        return w;
      },
    });
    await h.manager.open(TARGET);
    const w = h.windows[0];
    await vi.waitFor(() =>
      expect(w.statuses.at(-1)).toEqual({
        state: 'error',
        message: 'The code editor did not open: ERR_CONNECTION_REFUSED',
      }),
    );
    w.retry();
    await vi.waitFor(() => expect(w.statuses.at(-1)).toEqual({ state: 'ready' }));
  });

  it('refuses a session with no local worktree and opens no window', async () => {
    const h = setup();
    h.resolveFolder.mockResolvedValueOnce({
      ok: false,
      error: 'No folder on this computer is linked to proj.',
    } as never);
    await expect(h.manager.open(TARGET)).resolves.toEqual({
      ok: false,
      error: 'No folder on this computer is linked to proj.',
    });
    expect(h.windows).toHaveLength(0);
    expect(h.runtime.startCodeServer).not.toHaveBeenCalled();
  });

  it('focusLast focuses the most recent window, or reports none', async () => {
    const h = setup();
    expect(h.manager.focusLast()).toBe(false);
    await h.manager.open(TARGET);
    const before = h.windows[0].focused;
    expect(h.manager.focusLast()).toBe(true);
    expect(h.windows[0].focused).toBe(before + 1);
  });

  describe('opening a new local session (waitForEditor)', () => {
    const LAUNCH = { ...TARGET, tab: 'chat' as const, waitForEditor: true };

    it('resolves once the editor is up, with the panel on the chat tab and focused last', async () => {
      const h = setup();
      await expect(h.manager.open(LAUNCH)).resolves.toEqual({ ok: true });
      expect(h.windows[0].statuses.at(-1)).toEqual({ state: 'ready' });
      expect(h.windows[0].loadEditor).toHaveBeenCalledTimes(1);
      expect(h.windows[0].panelCalls).toEqual(['tab chat', 'tab chat']);
    });

    it('retries the folder lookup while the new worktree is not ready yet', async () => {
      const wait = vi.fn(async () => {});
      const h = setup({ wait });
      h.resolveFolder
        .mockResolvedValueOnce({ ok: false, error: 'not yet' } as never)
        .mockResolvedValueOnce({ ok: false, error: 'not yet' } as never);
      await expect(h.manager.open(LAUNCH)).resolves.toEqual({ ok: true });
      expect(h.resolveFolder).toHaveBeenCalledTimes(3);
      expect(wait).toHaveBeenCalledTimes(2);
      expect(h.windows).toHaveLength(1);
    });

    it('gives up on the folder after a few tries with the last reason', async () => {
      const h = setup({ wait: async () => {} });
      h.resolveFolder.mockResolvedValue({ ok: false, error: 'no worktree' } as never);
      await expect(h.manager.open(LAUNCH)).resolves.toEqual({ ok: false, error: 'no worktree' });
      expect(h.resolveFolder).toHaveBeenCalledTimes(CODE_MODE_FOLDER_ATTEMPTS);
      expect(h.windows).toHaveLength(0);
    });

    it('does not retry a local session, so the reason its worktree failed shows', async () => {
      const h = setup({ wait: async () => {} });
      const error = 'The session worktree could not be created: no network';
      h.resolveFolder
        .mockResolvedValueOnce({ ok: false, error } as never)
        .mockResolvedValue({ ok: true, folder: '/repo/app' } as never);
      await expect(h.manager.open({ ...LAUNCH, hub: 'local' })).resolves.toEqual({
        ok: false,
        error,
      });
      expect(h.resolveFolder).toHaveBeenCalledTimes(1);
      expect(h.windows).toHaveLength(0);
    });

    it('does not retry the folder for a plain open', async () => {
      const h = setup({ wait: async () => {} });
      h.resolveFolder.mockResolvedValue({ ok: false, error: 'no worktree' } as never);
      await h.manager.open(TARGET);
      expect(h.resolveFolder).toHaveBeenCalledTimes(1);
    });

    it('closes the window and reports the reason when code-server cannot start', async () => {
      const h = setup();
      h.runtime.startCodeServer.mockRejectedValueOnce(
        new CodeServerError('download', 'Could not download the code editor: offline'),
      );
      await expect(h.manager.open(LAUNCH)).resolves.toEqual({
        ok: false,
        error: 'Could not download the code editor: offline',
      });
      expect(h.windows[0].isDestroyed()).toBe(true);
      expect(h.manager.sessions()).toEqual([]);
      // A retry from the page opens a fresh window.
      await expect(h.manager.open(LAUNCH)).resolves.toEqual({ ok: true });
      expect(h.windows).toHaveLength(2);
    });

    it('focuses an already open window on the chat tab', async () => {
      const h = setup();
      await h.manager.open(TARGET);
      await vi.waitFor(() => expect(h.windows[0].statuses.at(-1)).toEqual({ state: 'ready' }));
      await expect(h.manager.open(LAUNCH)).resolves.toEqual({ ok: true });
      expect(h.windows).toHaveLength(1);
      expect(h.windows[0].panelCalls).toEqual(['tab chat', 'tab chat']);
    });

    it('starts a failed existing window again instead of reporting success', async () => {
      const h = setup();
      h.runtime.startCodeServer.mockRejectedValueOnce(
        new CodeServerError('download', 'Could not download the code editor: offline'),
      );
      // Opened from the header: the failed window stays open with its own Retry.
      await h.manager.open(TARGET);
      await vi.waitFor(() => expect(h.windows[0].statuses.at(-1)?.state).toBe('error'));
      await expect(h.manager.open(LAUNCH)).resolves.toEqual({ ok: true });
      expect(h.windows).toHaveLength(1);
      expect(h.runtime.startCodeServer).toHaveBeenCalledTimes(2);
      expect(h.windows[0].statuses.at(-1)).toEqual({ state: 'ready' });
    });

    it('closes a failed existing window when starting it again fails too', async () => {
      const h = setup();
      h.runtime.startCodeServer.mockRejectedValue(
        new CodeServerError('download', 'Could not download the code editor: offline'),
      );
      await h.manager.open(TARGET);
      await vi.waitFor(() => expect(h.windows[0].statuses.at(-1)?.state).toBe('error'));
      await expect(h.manager.open(LAUNCH)).resolves.toEqual({
        ok: false,
        error: 'Could not download the code editor: offline',
      });
      expect(h.windows[0].isDestroyed()).toBe(true);
    });

    it('waits for an existing window that is still starting', async () => {
      let release!: (i: CodeServerInstance) => void;
      const h = setup();
      h.runtime.startCodeServer.mockImplementationOnce(
        () => new Promise<CodeServerInstance>((resolve) => (release = resolve)),
      );
      await h.manager.open(TARGET);
      let settled = false;
      const launched = h.manager.open(LAUNCH).then((r) => {
        settled = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(settled).toBe(false);
      release(instance());
      await expect(launched).resolves.toEqual({ ok: true });
      expect(h.runtime.startCodeServer).toHaveBeenCalledTimes(1);
    });

    it('keeps its own tab and wait when it joins a plain open still resolving the folder', async () => {
      let resolveFolderNow!: (r: { ok: true; folder: string }) => void;
      const h = setup();
      h.resolveFolder.mockImplementationOnce(
        () => new Promise((resolve) => (resolveFolderNow = resolve)),
      );
      h.runtime.startCodeServer.mockRejectedValueOnce(
        new CodeServerError('download', 'Could not download the code editor: offline'),
      );
      const plain = h.manager.open(TARGET);
      const launched = h.manager.open(LAUNCH);
      resolveFolderNow({ ok: true, folder: FOLDER });
      await expect(plain).resolves.toEqual({ ok: true });
      // The start failed after the window opened: the waiting caller hears it,
      // and no error window is left behind.
      await expect(launched).resolves.toEqual({
        ok: false,
        error: 'Could not download the code editor: offline',
      });
      expect(h.windows).toHaveLength(1);
      expect(h.resolveFolder).toHaveBeenCalledTimes(1);
      expect(h.windows[0].panelCalls).toContain('tab chat');
      expect(h.windows[0].isDestroyed()).toBe(true);
    });

    it('gets its folder retries when the plain lookup it joined fails', async () => {
      let resolveFolderNow!: (r: { ok: false; error: string }) => void;
      const h = setup({ wait: async () => {} });
      h.resolveFolder.mockImplementationOnce(
        () => new Promise((resolve) => (resolveFolderNow = resolve as never)),
      );
      const plain = h.manager.open(TARGET);
      const launched = h.manager.open(LAUNCH);
      resolveFolderNow({ ok: false, error: 'not yet' });
      await expect(plain).resolves.toEqual({ ok: false, error: 'not yet' });
      await expect(launched).resolves.toEqual({ ok: true });
      expect(h.windows).toHaveLength(1);
    });

    it('reports a still-starting window that then fails, without starting it twice', async () => {
      let fail!: (e: Error) => void;
      const h = setup();
      h.runtime.startCodeServer.mockImplementationOnce(
        () => new Promise<CodeServerInstance>((_r, reject) => (fail = reject)),
      );
      await h.manager.open(TARGET);
      const launched = h.manager.open(LAUNCH);
      fail(new CodeServerError('spawn', 'The code editor did not start.'));
      await expect(launched).resolves.toEqual({
        ok: false,
        error: 'The code editor did not start.',
      });
      expect(h.runtime.startCodeServer).toHaveBeenCalledTimes(1);
      expect(h.windows[0].isDestroyed()).toBe(true);
    });
  });
});

describe('editor bridge registration', () => {
  function bridge(env: Promise<Record<string, string>>) {
    const revoke = vi.fn();
    const register = vi.fn(() => ({ settings: env, revoke }));
    return { register, revoke };
  }

  it("gives each window a bridge token and writes it into the window's workspace", async () => {
    const b = bridge(Promise.resolve({ 'agentHub.bridge.token': 'tok' }));
    const workspaces = {
      write: vi.fn(async () => '/data/w.code-workspace'),
      remove: vi.fn(async () => {}),
    };
    const { manager, runtime, windows } = setup({
      editorBridge: { register: b.register },
      workspaces,
    });
    expect(await manager.open({ ...TARGET, waitForEditor: true })).toEqual({ ok: true });
    expect(b.register).toHaveBeenCalledWith(TARGET);
    expect(runtime.startCodeServer.mock.calls[0][0]).not.toHaveProperty('env');
    expect(workspaces.write).toHaveBeenCalledWith({
      key: owner('s-1'),
      folder: FOLDER,
      settings: { 'agentHub.bridge.token': 'tok' },
    });
    expect(windows[0].loadEditor).toHaveBeenCalledWith(
      `http://127.0.0.1:41234/?workspace=${encodeURIComponent('/data/w.code-workspace')}`,
    );
    windows[0].close();
    expect(workspaces.remove).toHaveBeenCalledWith('/data/w.code-workspace');
  });

  it("gives a local session's window the editor's own sidebar through its workspace file", async () => {
    const b = bridge(Promise.resolve({ 'agentHub.bridge.token': 'tok' }));
    const workspaces = {
      write: vi.fn(async () => '/data/w.code-workspace'),
      remove: vi.fn(async () => {}),
    };
    const { manager } = setup({ editorBridge: { register: b.register }, workspaces });
    expect(await manager.open({ ...TARGET, hub: 'local', waitForEditor: true })).toEqual({
      ok: true,
    });
    expect(workspaces.write).toHaveBeenCalledWith({
      key: owner('s-1'),
      folder: FOLDER,
      settings: {
        'agentHub.bridge.token': 'tok',
        'workbench.activityBar.location': 'default',
        'agentHub.editorSidebar': 'editor',
      },
    });
  });

  it('revokes the token when the window closes', async () => {
    const b = bridge(Promise.resolve({}));
    const { manager, windows } = setup({ editorBridge: { register: b.register } });
    await manager.open({ ...TARGET, waitForEditor: true });
    expect(b.revoke).not.toHaveBeenCalled();
    windows[0].close();
    expect(b.revoke).toHaveBeenCalledTimes(1);
  });

  it('still opens the editor when the bridge cannot listen', async () => {
    const b = bridge(Promise.reject(new Error('EADDRINUSE')));
    const logs: string[] = [];
    const { manager, runtime } = setup({
      editorBridge: { register: b.register },
      log: (m) => logs.push(m),
    });
    expect(await manager.open({ ...TARGET, waitForEditor: true })).toEqual({ ok: true });
    expect(runtime.startCodeServer.mock.calls[0][0]).not.toHaveProperty('env');
    expect(logs.join('\n')).toMatch(/editor bridge unavailable: EADDRINUSE/);
  });

  it('opens through a workspace file even without the bridge, so folder settings cannot re-enable chat', async () => {
    const b = bridge(Promise.reject(new Error('EADDRINUSE')));
    const workspaces = {
      write: vi.fn(async () => '/data/w.code-workspace'),
      remove: vi.fn(async () => {}),
    };
    const { manager, windows } = setup({ editorBridge: { register: b.register }, workspaces });
    expect(await manager.open({ ...TARGET, waitForEditor: true })).toEqual({ ok: true });
    expect(workspaces.write).toHaveBeenCalledWith({
      key: owner('s-1'),
      folder: FOLDER,
      settings: {},
    });
    expect(windows[0].loadEditor).toHaveBeenCalledWith(
      `http://127.0.0.1:41234/?workspace=${encodeURIComponent('/data/w.code-workspace')}`,
    );
  });
});

describe('panel and editor routing', () => {
  const SELECTION: EditorSelection = {
    path: 'src/a.ts',
    startLine: 3,
    endLine: 5,
    languageId: 'typescript',
    text: 'const a = 1;',
  };

  function routed(pushResult: { ok: true } | { ok: false; error: string } = { ok: true }) {
    const push = vi.fn(async () => pushResult);
    const resolvePath = vi.fn(async (worktree: string, requested: string) =>
      requested.includes('..')
        ? { ok: false as const, error: `${requested} is outside this session's worktree.` }
        : { ok: true as const, path: `${worktree}/${requested}`, relative: requested },
    );
    const ctx = setup({
      editorBridge: {
        register: () => ({ settings: Promise.resolve({}), revoke: vi.fn() }),
        push,
      },
      resolvePath,
    });
    return { ...ctx, push, resolvePath };
  }

  it('resolves a panel path in the worktree, pushes openFile and focuses the editor', async () => {
    const { manager, push, resolvePath, windows } = routed();
    await manager.open({ ...TARGET, waitForEditor: true });
    expect(await manager.openFile('s-1', { path: 'src/a.ts', line: 12, column: 4 })).toEqual({
      ok: true,
    });
    expect(resolvePath).toHaveBeenCalledWith(FOLDER, 'src/a.ts');
    expect(push).toHaveBeenCalledWith('s-1', {
      type: 'openFile',
      path: `${FOLDER}/src/a.ts`,
      line: 12,
      column: 4,
    });
    expect(windows[0].panelCalls).toContain('editor');
  });

  it('leaves keyboard focus alone when the agent opens a file', async () => {
    const { manager, push, windows } = routed();
    await manager.open({ ...TARGET, waitForEditor: true });
    const before = windows[0].panelCalls.length;
    expect(await manager.openFile('s-1', { path: 'src/a.ts' }, { preserveFocus: true })).toEqual({
      ok: true,
    });
    expect(push).toHaveBeenCalledWith('s-1', {
      type: 'openFile',
      path: `${FOLDER}/src/a.ts`,
      line: 1,
      column: 1,
      preserveFocus: true,
    });
    expect(windows[0].panelCalls).toHaveLength(before);
  });

  it('pushes openDiff with worktree-relative paths, a deleted file included', async () => {
    const { manager, push, windows } = routed();
    const resolveTarget = vi.fn(async (worktree: string, relative: string) =>
      relative.includes('..')
        ? { ok: false as const, error: `${relative} is outside this session's worktree.` }
        : { ok: true as const, path: `${worktree}/${relative}`, relative },
    );
    const ctx = setup({
      editorBridge: { register: () => ({ settings: Promise.resolve({}), revoke: vi.fn() }), push },
      resolveTarget,
    });
    await ctx.manager.open({ ...TARGET, waitForEditor: true });
    const base = 'a'.repeat(40);
    const head = 'b'.repeat(40);
    expect(
      await ctx.manager.openDiff('s-1', { path: 'src/new.ts', oldPath: 'src/old.ts', base, head }),
    ).toEqual({ ok: true });
    expect(push).toHaveBeenCalledWith('s-1', {
      type: 'openDiff',
      root: FOLDER,
      path: 'src/new.ts',
      oldPath: 'src/old.ts',
      base,
      head,
    });
    expect(ctx.windows[0].panelCalls).toContain('editor');
    push.mockClear();
    expect(await ctx.manager.openDiff('s-1', { path: '../x', base })).toMatchObject({ ok: false });
    expect(push).not.toHaveBeenCalled();
    expect(await manager.openDiff('nope', { path: 'a.ts', base })).toMatchObject({ ok: false });
    expect(windows).toHaveLength(0);
  });

  it('refuses a disk side that links out of the worktree, and sends the realpath otherwise', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'ah-diff-'));
    try {
      const folder = path.join(tmp, 'wt');
      mkdirSync(path.join(folder, 'src'), { recursive: true });
      writeFileSync(path.join(folder, 'src', 'a.ts'), 'in');
      writeFileSync(path.join(tmp, 'secret.txt'), 'out');
      symlinkSync(path.join(tmp, 'secret.txt'), path.join(folder, 'escape.txt'));
      const push = vi.fn(async () => ({ ok: true as const }));
      const h = setup({
        resolveFolder: vi.fn(async () => ({ ok: true as const, folder })),
        editorBridge: {
          register: () => ({ settings: Promise.resolve({}), revoke: vi.fn() }),
          push,
        },
      });
      await h.manager.open({ ...TARGET, waitForEditor: true });
      const base = 'a'.repeat(40);
      const escaped = await h.manager.openDiff('s-1', { path: 'escape.txt', base });
      expect(escaped).toEqual({ ok: false, error: expect.stringMatching(/outside/) });
      expect(push).not.toHaveBeenCalled();

      const real = realpathSync(folder);
      expect(await h.manager.openDiff('s-1', { path: 'src/a.ts', base })).toEqual({ ok: true });
      expect(push).toHaveBeenLastCalledWith('s-1', {
        type: 'openDiff',
        root: real,
        path: 'src/a.ts',
        base,
        disk: path.join(real, 'src', 'a.ts'),
      });
      // A deleted file has no disk side; a commit diff never reads the disk.
      expect(await h.manager.openDiff('s-1', { path: 'gone.ts', base })).toEqual({ ok: true });
      expect(push).toHaveBeenLastCalledWith(
        's-1',
        expect.not.objectContaining({ disk: expect.anything() }),
      );
      const head = 'b'.repeat(40);
      expect(await h.manager.openDiff('s-1', { path: 'escape.txt', base, head })).toEqual({
        ok: true,
      });
      expect(push).toHaveBeenLastCalledWith(
        's-1',
        expect.not.objectContaining({ disk: expect.anything() }),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('defaults to line 1, column 1', async () => {
    const { manager, push } = routed();
    await manager.open({ ...TARGET, waitForEditor: true });
    await manager.openFile('s-1', { path: 'README.md' });
    expect(push).toHaveBeenCalledWith('s-1', expect.objectContaining({ line: 1, column: 1 }));
  });

  it('refuses a path outside the worktree without pushing', async () => {
    const { manager, push } = routed();
    await manager.open({ ...TARGET, waitForEditor: true });
    const result = await manager.openFile('s-1', { path: '../../etc/passwd' });
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/outside/) });
    expect(push).not.toHaveBeenCalled();
  });

  it('passes on a push failure and leaves focus alone', async () => {
    const { manager, windows } = routed({ ok: false, error: 'The editor did not answer.' });
    await manager.open({ ...TARGET, waitForEditor: true });
    expect(await manager.openFile('s-1', { path: 'a.ts' })).toEqual({
      ok: false,
      error: 'The editor did not answer.',
    });
    expect(windows[0].panelCalls).not.toContain('editor');
  });

  it('writes an image outside the worktree, opens it in the image viewer and removes it on close', async () => {
    const push = vi.fn(async () => ({ ok: true as const }));
    const media = {
      write: vi.fn(async () => '/data/media/abc/shot.png'),
      remove: vi.fn(async () => {}),
    };
    const { manager, windows } = setup({
      editorBridge: { register: () => ({ settings: Promise.resolve({}), revoke: vi.fn() }), push },
      media,
    });
    await manager.open({ ...TARGET, waitForEditor: true });
    const image = { name: 'shot.png', contentType: 'image/png', bytes: new Uint8Array([1]) };
    expect(await manager.openImage('s-1', image)).toEqual({ ok: true });
    expect(media.write).toHaveBeenCalledWith('s-1', image);
    expect(push).toHaveBeenCalledWith('s-1', {
      type: 'openFile',
      path: '/data/media/abc/shot.png',
      preview: false,
      line: 1,
      column: 1,
    });
    expect(windows[0].panelCalls).toContain('editor');
    windows[0].close();
    expect(media.remove).toHaveBeenCalledWith('s-1');
    expect(await manager.openImage('s-1', image)).toMatchObject({ ok: false });
  });

  it('does not open an image whose window closed during the write', async () => {
    const push = vi.fn(async () => ({ ok: true as const }));
    let finishWrite: (file: string) => void = () => {};
    const media = {
      write: vi.fn(() => new Promise<string>((resolve) => (finishWrite = resolve))),
      remove: vi.fn(async () => {}),
    };
    const { manager, windows } = setup({
      editorBridge: { register: () => ({ settings: Promise.resolve({}), revoke: vi.fn() }), push },
      media,
    });
    await manager.open({ ...TARGET, waitForEditor: true });
    const image = { name: 'shot.png', contentType: 'image/png', bytes: new Uint8Array([1]) };
    const opening = manager.openImage('s-1', image);
    await new Promise((r) => setTimeout(r, 0));
    windows[0].close();
    finishWrite('/data/media/abc/shot.png');
    expect(await opening).toMatchObject({ ok: false });
    expect(push).not.toHaveBeenCalled();
    expect(media.remove).toHaveBeenCalledWith('s-1');
  });

  it('answers for a session with no window', async () => {
    const { manager } = routed();
    expect(await manager.openFile('nope', { path: 'a.ts' })).toMatchObject({ ok: false });
    expect(manager.sendSelection('nope', SELECTION)).toMatchObject({
      ok: false,
      error: 'no-window',
    });
  });

  it("hands a selection to the session's panel", async () => {
    const { manager, windows } = routed();
    await manager.open({ ...TARGET, waitForEditor: true });
    expect(manager.sendSelection('s-1', SELECTION)).toEqual({ ok: true });
    expect(windows[0].inserted).toEqual([SELECTION]);
  });

  it("hands a prompt for the agent to the session's panel", async () => {
    const { manager, windows } = routed();
    await manager.open({ ...TARGET, waitForEditor: true });
    const prompt = { prompt: 'Fix this review finding.', selection: SELECTION };
    expect(manager.askAgent('s-1', prompt)).toEqual({ ok: true });
    expect(manager.askAgent('nope', prompt)).toMatchObject({ ok: false, error: 'no-window' });
    expect(windows[0].inserted).toEqual([prompt]);
  });

  it('reports no-panel when the panel cannot take it', async () => {
    const { manager, windows } = routed();
    await manager.open({ ...TARGET, waitForEditor: true });
    windows[0].panelOffline = true;
    expect(manager.sendSelection('s-1', SELECTION)).toEqual({
      ok: false,
      error: 'no-panel',
      message: 'The Agent Hub panel is offline.',
    });
  });
});

describe('two sessions on the same folder', () => {
  // Sessions that work in place share their project folder.
  function shared() {
    const regs = new Map<string, { revoke: ReturnType<typeof vi.fn> }>();
    const register = vi.fn((target: { sessionId: string }) => {
      const reg = {
        settings: Promise.resolve({ 'agentHub.bridge.token': `tok-${target.sessionId}` }),
        revoke: vi.fn(),
      };
      regs.set(target.sessionId, reg);
      return reg;
    });
    const files: string[] = [];
    const workspaces = {
      write: vi.fn(async (_input: { key: string }) => {
        const file = `/data/windows/${files.length + 1}.code-workspace`;
        files.push(file);
        return file;
      }),
      remove: vi.fn(async () => {}),
    };
    const h = setup({ editorBridge: { register }, workspaces });
    return { h, regs, workspaces };
  }

  it('opens a window per session on one shared server, each with its own bridge settings', async () => {
    const { h, workspaces } = shared();
    await h.manager.open({ ...TARGET, sessionId: 's-1', waitForEditor: true });
    await h.manager.open({ ...TARGET, sessionId: 's-2', waitForEditor: true });

    expect(h.windows).toHaveLength(2);
    expect(h.manager.sessions()).toEqual(['s-1', 's-2']);
    // Both starts name the folder only: no per-window env, so the runtime shares the server.
    expect(h.runtime.startCodeServer.mock.calls.map(([o]) => Object.keys(o).sort())).toEqual([
      ['folder', 'onProgress'],
      ['folder', 'onProgress'],
    ]);
    expect(workspaces.write.mock.calls.map(([w]) => w)).toEqual([
      { key: owner('s-1'), folder: FOLDER, settings: { 'agentHub.bridge.token': 'tok-s-1' } },
      { key: owner('s-2'), folder: FOLDER, settings: { 'agentHub.bridge.token': 'tok-s-2' } },
    ]);
    // Each window loads its own workspace on the shared server.
    expect(h.windows[0].loadEditor).toHaveBeenCalledWith(
      `http://127.0.0.1:41234/?workspace=${encodeURIComponent('/data/windows/1.code-workspace')}`,
    );
    expect(h.windows[1].loadEditor).toHaveBeenCalledWith(
      `http://127.0.0.1:41234/?workspace=${encodeURIComponent('/data/windows/2.code-workspace')}`,
    );
  });

  it('a window reopened while the closed one was still writing keeps its own workspace', async () => {
    const releases: Array<() => void> = [];
    let n = 0;
    const workspaces = {
      write: vi.fn(async () => {
        const file = `/data/windows/${++n}.code-workspace`;
        await new Promise<void>((r) => releases.push(r));
        return file;
      }),
      remove: vi.fn(async () => {}),
    };
    const register = vi.fn(() => ({ settings: Promise.resolve({ k: 'v' }), revoke: vi.fn() }));
    const h = setup({ editorBridge: { register }, workspaces });
    await h.manager.open(TARGET);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    h.windows[0].close();
    await h.manager.open(TARGET);
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[0]();
    releases[1]();
    await vi.waitFor(() => expect(h.windows[1].loadEditor).toHaveBeenCalled());
    // Only the closed window's file is removed; the new window loads its own.
    expect(workspaces.remove.mock.calls).toEqual([['/data/windows/1.code-workspace']]);
    expect(h.windows[1].loadEditor).toHaveBeenCalledWith(
      `http://127.0.0.1:41234/?workspace=${encodeURIComponent('/data/windows/2.code-workspace')}`,
    );
    expect(h.windows[0].loadEditor).not.toHaveBeenCalled();
  });

  it('closing one window leaves the server and the other window running', async () => {
    const { h, regs, workspaces } = shared();
    await h.manager.open({ ...TARGET, sessionId: 's-1', waitForEditor: true });
    await h.manager.open({ ...TARGET, sessionId: 's-2', waitForEditor: true });

    h.windows[0].close();
    expect(regs.get('s-1')!.revoke).toHaveBeenCalledTimes(1);
    expect(regs.get('s-2')!.revoke).not.toHaveBeenCalled();
    expect(workspaces.remove).toHaveBeenCalledWith('/data/windows/1.code-workspace');
    expect(h.runtime.stopCodeServer).not.toHaveBeenCalled();
    expect(h.manager.sessions()).toEqual(['s-2']);
    expect(h.manager.folderOf('s-2')).toBe(FOLDER);
    expect(h.manager.focusPanelTab('s-2', 'board')).toBe(true);

    // The last window on the folder stops it.
    h.windows[1].close();
    expect(h.runtime.stopCodeServer.mock.calls).toEqual([[FOLDER]]);
  });

  it('closing both windows stops the shared server once', async () => {
    const { h } = shared();
    await h.manager.open({ ...TARGET, sessionId: 's-1' });
    await h.manager.open({ ...TARGET, sessionId: 's-2' });
    h.windows[1].close();
    h.windows[0].close();
    expect(h.runtime.stopCodeServer).toHaveBeenCalledTimes(1);
  });
});

describe('windows across Hubs', () => {
  const LOCAL = {
    sessionId: 's-1',
    hubUrl: 'http://localhost:3051',
    projectId: 'proj',
    hub: 'local' as const,
  };

  it('keeps one window per Hub origin and session id', async () => {
    const h = setup();
    h.resolveFolder
      .mockResolvedValueOnce({ ok: true, folder: FOLDER })
      .mockResolvedValueOnce({ ok: true, folder: '/local/ws/session-s-1' });
    await h.manager.open(TARGET);
    await h.manager.open(LOCAL);
    expect(h.windows).toHaveLength(2);
    expect(h.created.map((c) => c.hub)).toEqual(['remote', 'local']);
    // A second open from each Hub focuses its own window.
    await h.manager.open(LOCAL);
    await h.manager.open({ ...TARGET, hubUrl: 'https://HUB.example.com/' });
    expect(h.windows).toHaveLength(2);
    expect(h.windows[0].focused).toBe(2);
    expect(h.windows[1].focused).toBe(2);
  });

  it('stops only the closed window server', async () => {
    const h = setup();
    h.resolveFolder
      .mockResolvedValueOnce({ ok: true, folder: FOLDER })
      .mockResolvedValueOnce({ ok: true, folder: '/local/ws/session-s-1' });
    await h.manager.open(TARGET);
    await h.manager.open(LOCAL);
    h.windows[1].close();
    expect(h.runtime.stopCodeServer.mock.calls).toEqual([['/local/ws/session-s-1']]);
    expect(h.manager.sessions()).toEqual(['s-1']);
  });

  it("routes a local session's turn snapshot to its own window and pushes its changes", async () => {
    const h = setup();
    h.resolveFolder
      .mockResolvedValueOnce({ ok: true, folder: FOLDER })
      .mockResolvedValueOnce({ ok: true, folder: '/local/proj' });
    await h.manager.open({ ...TARGET, sessionId: 'remote-1' });
    await h.manager.open({ ...LOCAL, sessionId: 'local-1' });
    const turn = { turnId: 't1', startedAt: 'a', finishedAt: 'b', files: [], truncated: false };
    const snapshots = {
      recordTurnStart: vi.fn(async () => {}),
      recordTurnEnd: vi.fn(async () => true),
      deleteTurnSnapshot: vi.fn(async () => {}),
      readTurn: vi.fn(async () => turn),
      listTurns: vi.fn(async () => [turn]),
      readTurnFile: vi.fn(async () => null),
      restoreTurnFile: vi.fn(async () => ({ ok: true as const })),
      isGitRepository: vi.fn(async () => true),
      initRepository: vi.fn(async () => {}),
    };
    const push = vi.fn(async () => ({ ok: true as const }));
    const changes = createTurnChanges({
      folderOf: (id) => h.manager.folderOf(id),
      push,
      snapshots,
    });
    const replies: unknown[] = [];
    for (const phase of ['start', 'end'] as const) {
      changes.handleServerMessage(
        {
          type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
          id: phase,
          phase,
          sessionId: 'local-1',
          turnId: 't1',
          folder: '/local/proj',
        },
        (r) => replies.push(r),
      );
    }
    await vi.waitFor(() => expect(push).toHaveBeenCalled());
    expect(push).toHaveBeenCalledWith('local-1', { type: 'turnChanges', turn });
    expect(snapshots.recordTurnStart).toHaveBeenCalledWith('/local/proj', 'local-1', 't1', {
      signal: expect.any(AbortSignal),
    });
    expect(replies).toHaveLength(2);
    expect(await changes.turns('local-1')).toEqual({ ok: true, value: [turn] });
    expect(snapshots.listTurns).toHaveBeenCalledWith('/local/proj', 'local-1');
  });

  it('passes the local hub kind to the folder lookup', async () => {
    const h = setup();
    await h.manager.open(LOCAL);
    expect(h.resolveFolder).toHaveBeenCalledWith(expect.objectContaining({ hub: 'local' }));
  });
});

describe('Code view close, quit and routed commands', () => {
  function guarded(answer = true) {
    const push = vi.fn(async () => ({ ok: true as const }));
    const confirmClose = vi.fn(async (_sessions: () => string[], _quitting: boolean) => answer);
    const onEditorReadyChange = vi.fn();
    const ctx = setup({
      editorBridge: {
        register: () => ({ settings: Promise.resolve({}), revoke: vi.fn() }),
        push,
      },
      confirmClose,
      onEditorReadyChange,
    });
    return { ...ctx, push, confirmClose, onEditorReadyChange };
  }

  it('asks about unsaved files before a window with a running editor closes', async () => {
    const { manager, windows, confirmClose } = guarded(false);
    await manager.open({ ...TARGET, waitForEditor: true });
    expect(await windows[0].requestClose()).toBe(false);
    expect(confirmClose.mock.calls[0][1]).toBe(false);
    expect((confirmClose.mock.calls[0][0] as () => string[])()).toEqual(['s-1']);
    expect(windows[0].isDestroyed()).toBe(false);
    confirmClose.mockResolvedValue(true);
    expect(await windows[0].requestClose()).toBe(true);
  });

  it('closes a window whose editor never came up without asking', async () => {
    const { manager, windows, confirmClose, runtime } = guarded(false);
    runtime.startCodeServer.mockRejectedValueOnce(new Error('boom'));
    await manager.open(TARGET);
    await new Promise((r) => setTimeout(r, 0));
    expect(await windows[0].requestClose()).toBe(true);
    expect(confirmClose).not.toHaveBeenCalled();
  });

  it('asks once on quit for every window with a running editor; those windows then close without asking', async () => {
    const { manager, windows, confirmClose } = guarded(true);
    await manager.open({ ...TARGET, waitForEditor: true });
    await manager.open({ ...TARGET, sessionId: 's-2', waitForEditor: true });
    expect(manager.readySessions()).toEqual(['s-1', 's-2']);
    expect(await manager.confirmQuit()).toBe(true);
    expect(confirmClose.mock.calls[0][1]).toBe(true);
    // The list is read again after each dialog, so a window opened meanwhile is in it.
    await manager.open({ ...TARGET, sessionId: 's-3', waitForEditor: true });
    expect((confirmClose.mock.calls[0][0] as () => string[])()).toEqual(['s-1', 's-2', 's-3']);
    expect(windows[0].closeGuard?.needed()).toBe(false);
  });

  it('windows closed by the update install do not ask their stopped editors again', async () => {
    const { manager, windows, confirmClose } = guarded(false);
    await manager.open({ ...TARGET, waitForEditor: true });
    expect(windows[0].closeGuard?.needed()).toBe(true);
    manager.skipCloseChecks();
    expect(await windows[0].requestClose()).toBe(true);
    expect(confirmClose).not.toHaveBeenCalled();
  });

  it('Cancel on quit keeps every window guarded', async () => {
    const { manager, windows } = guarded(false);
    await manager.open({ ...TARGET, waitForEditor: true });
    expect(await manager.confirmQuit()).toBe(false);
    expect(windows[0].closeGuard?.needed()).toBe(true);
  });

  it('closes the window when the extension asks (Close Editor with no tabs), through the guard', async () => {
    const { manager, windows } = guarded(true);
    await manager.open({ ...TARGET, waitForEditor: true });
    expect(manager.closeWindow('s-1')).toBe(true);
    expect(manager.closeWindow('nope')).toBe(false);
    expect(windows[0].isDestroyed()).toBe(true);
  });

  it('pushes an allowlisted command and focuses the editor', async () => {
    const { manager, windows, push } = guarded();
    await manager.open({ ...TARGET, waitForEditor: true });
    expect(await manager.runCommand('s-1', 'workbench.action.quickOpen')).toEqual({ ok: true });
    expect(push).toHaveBeenCalledWith('s-1', {
      type: 'runCommand',
      command: 'workbench.action.quickOpen',
    });
    expect(windows[0].panelCalls).toContain('editor');
  });

  it('runs a background command without focusing the editor', async () => {
    const { manager, windows, push } = guarded();
    await manager.open({ ...TARGET, waitForEditor: true });
    windows[0].panelCalls.length = 0;
    expect(
      await manager.runCommand('s-1', 'agentHub.browser.showInBackground', { focus: false }),
    ).toEqual({ ok: true });
    expect(push).toHaveBeenCalledWith('s-1', {
      type: 'runCommand',
      command: 'agentHub.browser.showInBackground',
    });
    expect(windows[0].panelCalls).not.toContain('editor');
  });

  it('refuses a command not on the allowlist without pushing', async () => {
    const { manager, push } = guarded();
    await manager.open({ ...TARGET, waitForEditor: true });
    const result = await manager.runCommand(
      's-1',
      'workbench.action.terminal.sendSequence' as never,
    );
    expect(result).toMatchObject({ ok: false });
    expect(push).not.toHaveBeenCalled();
  });

  it('reports the focused window and its pane, and tells the menu when the editor is ready', async () => {
    const { manager, windows, onEditorReadyChange } = guarded();
    await manager.open({ ...TARGET, waitForEditor: true });
    expect(onEditorReadyChange).toHaveBeenCalled();
    expect(manager.focused()).toBeNull();
    windows[0].hasFocus = true;
    windows[0].pane = 'panel';
    expect(manager.focused()).toEqual({ sessionId: 's-1', pane: 'panel', ready: true });
    expect(manager.switchFocus('s-1')).toBe(true);
    expect(windows[0].panelCalls).toContain('switch');
  });
});

describe('Code views: debug browser lookup for agent tools', () => {
  it("returns only the asking session's own window, on the Hub it asked from", async () => {
    const h = setup();
    await h.manager.open(TARGET);
    await h.manager.open({ ...TARGET, sessionId: 's-local', hub: 'local' });
    const browsers = h.windows.map((w, i) => {
      const browser = { id: i } as never;
      w.debugBrowser = () => browser;
      return browser;
    });
    expect(h.manager.debugBrowserFor('s-1', TARGET.hubUrl)?.browser).toBe(browsers[0]);
    // The Hub is matched by origin.
    expect(h.manager.debugBrowserFor('s-1', `${TARGET.hubUrl}/`)?.browser).toBe(browsers[0]);
    // Another Hub, another session, or no Hub (a local session) never reach it.
    expect(h.manager.debugBrowserFor('s-1', 'https://other.example.com')).toBeNull();
    expect(h.manager.debugBrowserFor('s-1', null)).toBeNull();
    expect(h.manager.debugBrowserFor('s-2', TARGET.hubUrl)).toBeNull();
    // A window the local UI opened answers for its session without a Hub, and
    // for the Hub the local server says the session runs for (a Hub session
    // opened from the local UI).
    expect(h.manager.debugBrowserFor('s-local', null)?.browser).toBe(browsers[1]);
    expect(h.manager.debugBrowserFor('s-local', TARGET.hubUrl)?.browser).toBe(browsers[1]);
    expect(h.manager.debugBrowserFor('s-local', 'https://other.example.com')?.browser).toBe(
      browsers[1],
    );
    h.windows[0].close();
    expect(h.manager.debugBrowserFor('s-1', TARGET.hubUrl)).toBeNull();
  });
});
