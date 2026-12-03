import { describe, expect, it, vi } from 'vitest';
import {
  CodeServerError,
  type CodeServerInstance,
  type StartCodeServerOptions,
} from './code-server-runtime.js';
import {
  createCodeModeWindows,
  type CodeModeStatus,
  type CodeModeWindowHandle,
  type CodeModeWindowsDeps,
} from './code-mode-windows.js';

const TARGET = { sessionId: 's-1', hubUrl: 'https://hub.example.com', projectId: 'proj' };
const FOLDER = '/work/proj/session-s-1';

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

interface FakeWindow extends CodeModeWindowHandle {
  calls: string[];
  statuses: CodeModeStatus[];
  close(): void;
  retry(): void;
  focused: number;
  hasFocus: boolean;
  panelCalls: string[];
}

function fakeWindow(log: string[]): FakeWindow {
  const closed: Array<() => void> = [];
  const retry: Array<() => void> = [];
  let destroyed = false;
  const w: FakeWindow = {
    calls: [],
    statuses: [],
    focused: 0,
    hasFocus: false,
    panelCalls: [],
    focus: () => {
      w.focused += 1;
    },
    isDestroyed: () => destroyed,
    isFocused: () => w.hasFocus,
    togglePanel: () => {
      w.panelCalls.push('toggle');
    },
    focusPanelTab: (tab) => {
      w.panelCalls.push(`tab ${tab}`);
    },
    onClosed: (l) => closed.push(l),
    onFocused: () => {},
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

function setup(overrides: Partial<CodeModeWindowsDeps> = {}) {
  const log: string[] = [];
  const windows: FakeWindow[] = [];
  const created: Array<Parameters<CodeModeWindowsDeps['createWindow']>[0]> = [];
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
  const manager = createCodeModeWindows({
    runtime,
    resolveFolder,
    createWindow: (opts) => {
      created.push(opts);
      const w = fakeWindow(log);
      windows.push(w);
      return w;
    },
    ...overrides,
  });
  return { manager, runtime, resolveFolder, windows, created, log };
}

describe('Code mode windows', () => {
  it('gives the window its Hub and project, so the panel can load the session there', async () => {
    const h = setup();
    await h.manager.open(TARGET);
    expect(h.created).toEqual([
      {
        sessionId: 's-1',
        title: 'session-s-1 (Code mode)',
        hubUrl: TARGET.hubUrl,
        projectId: 'proj',
      },
    ]);
  });

  it('toggles the panel only in the focused Code mode window', async () => {
    const h = setup();
    await h.manager.open(TARGET);
    expect(h.manager.togglePanel()).toBe(false);
    h.windows[0].hasFocus = true;
    expect(h.manager.togglePanel()).toBe(true);
    expect(h.windows[0].panelCalls).toEqual(['toggle']);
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
      createWindow: () => {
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
});
