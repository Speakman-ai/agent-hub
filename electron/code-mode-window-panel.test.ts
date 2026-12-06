import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (...args: any[]) => void;

class FakeWebContents extends EventEmitter {
  static nextId = 1;
  id = FakeWebContents.nextId++;
  loads: string[] = [];
  sent: Array<{ channel: string; payload: unknown }> = [];
  ipc = new EventEmitter();
  focused = 0;
  closed = false;
  openHandler: ((d: { url: string }) => { action: string }) | null = null;
  session = { cookies: { set: vi.fn(async () => {}) } };
  insertCSS = vi.fn(async (_css: string) => 'key');
  url = '';
  loadURL = vi.fn(async (url: string) => {
    this.loads.push(url);
    this.url = url;
  });
  getURL() {
    return this.url;
  }
  send(channel: string, payload: unknown) {
    this.sent.push({ channel, payload });
  }
  setWindowOpenHandler(h: (d: { url: string }) => { action: string }) {
    this.openHandler = h;
  }
  focus() {
    this.focused += 1;
    this.emit('focus');
  }
  isFocused() {
    return false;
  }
  isDestroyed() {
    return this.closed;
  }
  close() {
    this.closed = true;
  }
  lastSent(channel: string) {
    return this.sent.filter((s) => s.channel === channel).at(-1)?.payload;
  }
}

class FakeView {
  static all: FakeView[] = [];
  webContents = new FakeWebContents();
  bounds: unknown = null;
  visible = true;
  constructor(public options: { webPreferences: Record<string, unknown> }) {
    FakeView.all.push(this);
  }
  setBounds(b: unknown) {
    this.bounds = b;
  }
  setVisible(v: boolean) {
    this.visible = v;
  }
  setBackgroundColor() {}
}

class FakeWindow extends EventEmitter {
  static last: FakeWindow;
  webContents = new FakeWebContents();
  children: FakeView[] = [];
  destroyed = false;
  contentView = {
    addChildView: (v: FakeView, index?: number) => {
      if (index === undefined) this.children.push(v);
      else this.children.splice(index, 0, v);
    },
    removeChildView: (v: FakeView) => {
      this.children = this.children.filter((c) => c !== v);
    },
  };
  constructor(public options: unknown) {
    super();
    FakeWindow.last = this;
  }
  getContentSize() {
    return [1400, 900];
  }
  loadFile = vi.fn(async () => {});
  isDestroyed() {
    return this.destroyed;
  }
  isFocused() {
    return true;
  }
  isMinimized() {
    return false;
  }
  isVisible() {
    return true;
  }
  show() {}
  focus() {}
  restore() {}
  removeMenu() {
    this.menuRemoved = true;
  }
  menuRemoved = false;
  close() {
    const e = { defaultPrevented: false, preventDefault: () => (e.defaultPrevented = true) };
    this.emit('close', e);
    if (e.defaultPrevented) return;
    this.destroyed = true;
    this.emit('closed');
  }
}

const openExternal = vi.fn(async (_url: string) => {});

vi.mock('electron', () => ({
  BrowserWindow: FakeWindow,
  WebContentsView: FakeView,
  shell: { openExternal: (url: string) => openExternal(url) },
}));

const { createCodeModeWindow, CODE_MODE_PARTITION, CODE_MODE_SHELL_CHANNELS, DIVIDER_WIDTH } =
  await import('./code-mode-window.js');
const { createCodeModePanelRegistry, CODE_MODE_INSERT_CHANNEL } =
  await import('./code-mode-panel.js');
const { EDITOR_UI_FONT_CSS } = await import('./editor-ui-font.js');

const HUB = 'https://example.com/hub';

function open(opts: { hub?: 'remote' | 'local'; hubUrl?: string } = {}) {
  FakeView.all = [];
  const panels = createCodeModePanelRegistry();
  const handle = createCodeModeWindow({
    sessionId: 's-1',
    title: 'repo (Code mode)',
    hubUrl: opts.hubUrl ?? HUB,
    projectId: 'proj',
    hub: opts.hub ?? 'remote',
    shellHtml: '/shell.html',
    shellPreload: '/shell-preload.cjs',
    panelPreload: '/preload.cjs',
    panels,
    panelWidth: { get: () => 400, set: async () => {} },
  });
  const [editor, panel] = FakeView.all;
  return { handle, panels, editor, panel, win: FakeWindow.last };
}

function fire(wc: FakeWebContents, event: string, ...args: unknown[]) {
  for (const l of wc.listeners(event) as Listener[]) l({ preventDefault: () => {} }, ...args);
}

beforeEach(() => openExternal.mockClear());

describe('Code mode editor view', () => {
  it("gets the app's UI font on each load; the panel keeps its own", () => {
    const { editor, panel } = open();
    fire(editor.webContents, 'dom-ready');
    fire(panel.webContents, 'dom-ready');
    expect(editor.webContents.insertCSS).toHaveBeenCalledWith(EDITOR_UI_FONT_CSS);
    expect(panel.webContents.insertCSS).not.toHaveBeenCalled();
  });
});

describe('Code mode panel for a local-server session', () => {
  const LOCAL = 'http://localhost:3051';
  const SELECTION = { path: 'a.ts', startLine: 1, endLine: 1, languageId: 'ts', text: 'x' };

  it("loads the local server's panel route, Chat first, and registers the panel as local", () => {
    const { panel, panels } = open({ hub: 'local', hubUrl: LOCAL });
    expect(panel.webContents.loads).toEqual([`${LOCAL}/panel/proj/session/s-1`]);
    expect(panels.hubFor(panel.webContents.id)).toBe(LOCAL);
    expect(panels.sessionFor(panel.webContents.id)).toBe('s-1');
    expect(panels.kindFor(panel.webContents.id)).toBe('local');
  });

  it('keeps the panel on the local origin; a remote Hub link opens in the browser', () => {
    const { panel } = open({ hub: 'local', hubUrl: LOCAL });
    let prevented = false;
    for (const l of panel.webContents.listeners('will-navigate') as Listener[]) {
      l({ preventDefault: () => (prevented = true) }, 'https://hub.example.com/panel/x');
    }
    expect(prevented).toBe(true);
    expect(openExternal).toHaveBeenCalledWith('https://hub.example.com/panel/x');
  });

  it('goes offline while the local server is down, and reloads the same page once it is back', () => {
    const { handle, panel, win } = open({ hub: 'local', hubUrl: LOCAL });
    fire(panel.webContents, 'did-finish-load');
    handle.focusPanelTab('board');
    fire(panel.webContents, 'did-fail-load', -102, 'ERR_CONNECTION_REFUSED', LOCAL, true);
    expect(win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.panel)).toMatchObject({
      state: 'offline',
      host: 'localhost:3051',
    });
    expect(win.children).not.toContain(panel);
    expect(handle.insertIntoComposer(SELECTION)).toMatchObject({ ok: false });

    const loads = panel.webContents.loads.length;
    handle.retryPanelIfOffline();
    expect(panel.webContents.loads.slice(loads)).toEqual([`${LOCAL}/panel/proj/session/s-1/board`]);
    fire(panel.webContents, 'did-finish-load');
    expect(win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.panel)).toEqual({ state: 'ready' });
    expect(handle.insertIntoComposer(SELECTION)).toEqual({ ok: true });

    // Nothing to do when the panel is up.
    handle.retryPanelIfOffline();
    expect(panel.webContents.loads.slice(loads)).toHaveLength(1);
  });
});

describe('Code mode panel view', () => {
  it("loads the session's panel route on its Hub, Chat first", () => {
    const { panel } = open();
    expect(panel.webContents.loads).toEqual(['https://example.com/hub/panel/proj/session/s-1']);
  });

  it("shares the main window's session and gets the main preload; the editor stays partitioned", () => {
    const { editor, panel, panels } = open();
    expect(panel.options.webPreferences.partition).toBeUndefined();
    expect(panel.options.webPreferences.preload).toBe('/preload.cjs');
    expect(panel.options.webPreferences.contextIsolation).toBe(true);
    expect(editor.options.webPreferences.partition).toBe(CODE_MODE_PARTITION);
    expect(panels.hubFor(panel.webContents.id)).toBe(HUB);
    expect(panels.sessionFor(panel.webContents.id)).toBe('s-1');
  });

  it('forgets the panel when the window closes', () => {
    const { panel, panels, win } = open();
    win.emit('closed');
    expect(panels.hubFor(panel.webContents.id)).toBeNull();
    expect(panel.webContents.closed).toBe(true);
  });

  it('lays the panel right of the divider, and collapsing gives the editor the full width', async () => {
    const { handle, editor, panel, win } = open();
    await handle.loadEditor('http://127.0.0.1:4000/?folder=x');
    expect(panel.bounds).toEqual({ x: 1400 - 400, y: 0, width: 400, height: 900 });
    expect(editor.bounds).toEqual({ x: 0, y: 0, width: 1400 - 400 - DIVIDER_WIDTH, height: 900 });
    expect(win.children).toContain(panel);

    handle.togglePanel();
    expect(editor.bounds).toEqual({ x: 0, y: 0, width: 1400, height: 900 });
    expect(win.children).not.toContain(panel);
    expect(win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.layout)).toMatchObject({
      collapsed: true,
    });

    handle.togglePanel();
    expect(win.children).toContain(panel);
    expect(editor.bounds).toEqual({ x: 0, y: 0, width: 1400 - 400 - DIVIDER_WIDTH, height: 900 });
  });

  it('shows the offline state when the Hub does not load, and Retry reloads only the panel', async () => {
    const { handle, editor, panel, win } = open();
    await handle.loadEditor('http://127.0.0.1:4000/?folder=x');
    fire(panel.webContents, 'did-fail-load', -106, 'ERR_INTERNET_DISCONNECTED', HUB, true);
    expect(win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.panel)).toEqual({
      state: 'offline',
      host: 'example.com',
      message: 'ERR_INTERNET_DISCONNECTED',
    });
    expect(win.children).not.toContain(panel);
    expect(win.children).toContain(editor);

    const editorLoads = editor.webContents.loadURL.mock.calls.length;
    win.webContents.ipc.emit(CODE_MODE_SHELL_CHANNELS.panelRetry, {});
    expect(panel.webContents.loads).toHaveLength(2);
    expect(editor.webContents.loadURL.mock.calls.length).toBe(editorLoads);
    expect(win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.panel)).toEqual({ state: 'loading' });
    expect(win.children).toContain(panel);

    fire(panel.webContents, 'did-finish-load');
    expect(win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.panel)).toEqual({ state: 'ready' });
  });

  it('keeps the panel on its Hub and opens other links in the browser', () => {
    const { panel } = open();
    const blocked = vi.fn();
    for (const l of panel.webContents.listeners('will-navigate') as Listener[]) {
      l({ preventDefault: blocked }, 'https://example.com/hub/panel/proj/session/s-1/board');
    }
    expect(blocked).not.toHaveBeenCalled();
    for (const l of panel.webContents.listeners('will-navigate') as Listener[]) {
      l({ preventDefault: blocked }, 'https://github.com/org/repo/pull/1');
    }
    expect(blocked).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith('https://github.com/org/repo/pull/1');
    expect(panel.webContents.openHandler?.({ url: 'https://docs.example.org' })).toEqual({
      action: 'deny',
    });
  });

  it('focusPanelTab reopens a collapsed panel on the requested tab', () => {
    const { handle, panel, win } = open();
    handle.togglePanel();
    handle.focusPanelTab('board');
    expect(panel.webContents.loads.at(-1)).toBe(
      'https://example.com/hub/panel/proj/session/s-1/board',
    );
    expect(win.children).toContain(panel);
    expect(panel.webContents.focused).toBeGreaterThan(0);
  });

  it('focusPanelTab follows tab changes made inside the panel', () => {
    const { handle, panel } = open();
    // The user clicks Board in the panel; the page updates its URL in place.
    panel.webContents.url = 'https://example.com/hub/panel/proj/session/s-1/board';
    handle.focusPanelTab('chat');
    expect(panel.webContents.loads.at(-1)).toBe('https://example.com/hub/panel/proj/session/s-1');
    const count = panel.webContents.loads.length;
    handle.focusPanelTab('chat');
    expect(panel.webContents.loads).toHaveLength(count);
  });

  it('Retry reloads the tab the user was on', () => {
    const { panel, win } = open();
    panel.webContents.url = 'https://example.com/hub/panel/proj/session/s-1/wiki';
    fire(panel.webContents, 'did-fail-load', -106, 'ERR_INTERNET_DISCONNECTED', HUB, true);
    win.webContents.ipc.emit(CODE_MODE_SHELL_CHANNELS.panelRetry, {});
    expect(panel.webContents.loads.at(-1)).toBe(
      'https://example.com/hub/panel/proj/session/s-1/wiki',
    );
    expect(win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.panel)).toEqual({ state: 'loading' });
  });
});

describe('selections into the panel composer', () => {
  const SELECTION = {
    path: 'src/a.ts',
    startLine: 1,
    endLine: 2,
    languageId: 'typescript',
    text: 'x',
  };
  const inserts = (panel: FakeView) =>
    panel.webContents.sent.filter((s) => s.channel === CODE_MODE_INSERT_CHANNEL);

  it('holds a selection until the panel page loads, then sends it once', () => {
    const { handle, panel } = open();
    expect(handle.insertIntoComposer(SELECTION)).toEqual({ ok: true });
    expect(inserts(panel)).toEqual([]);
    fire(panel.webContents, 'did-finish-load');
    expect(inserts(panel).map((s) => s.payload)).toEqual([SELECTION]);
    fire(panel.webContents, 'did-finish-load');
    expect(inserts(panel)).toHaveLength(1);
  });

  it('sends straight away to a loaded panel, reopens a collapsed one and focuses it, without reloading', () => {
    const { handle, panel } = open();
    fire(panel.webContents, 'did-finish-load');
    handle.togglePanel();
    const loads = panel.webContents.loads.length;
    const focused = panel.webContents.focused;
    expect(handle.insertIntoComposer(SELECTION)).toEqual({ ok: true });
    expect(inserts(panel)).toHaveLength(1);
    expect(panel.webContents.loads).toHaveLength(loads);
    expect(panel.webContents.focused).toBeGreaterThan(focused);
  });

  it('refuses while the panel is offline', () => {
    const { handle, panel } = open();
    fire(panel.webContents, 'did-fail-load', -106, 'ERR_INTERNET_DISCONNECTED', HUB, true);
    expect(handle.insertIntoComposer(SELECTION)).toEqual({
      ok: false,
      message: expect.stringMatching(/panel is offline \(example.com\)/),
    });
    expect(inserts(panel)).toEqual([]);
  });

  it('focusEditor gives the editor view focus once it is attached', async () => {
    const { handle, editor } = open();
    await handle.loadEditor('http://127.0.0.1:4000/');
    const before = editor.webContents.focused;
    handle.focusEditor();
    expect(editor.webContents.focused).toBe(before + 1);
  });
});

describe('Code mode window keys, focus and close', () => {
  function openWith(extra: Record<string, unknown> = {}) {
    FakeView.all = [];
    const runCommand = vi.fn();
    const onAppShortcut = vi.fn();
    const handle = createCodeModeWindow({
      sessionId: 's-1',
      title: 'repo (Code mode)',
      hubUrl: HUB,
      projectId: 'proj',
      hub: 'remote',
      shellHtml: '/shell.html',
      shellPreload: '/shell-preload.cjs',
      panelPreload: '/preload.cjs',
      panels: createCodeModePanelRegistry(),
      panelWidth: { get: () => 400, set: async () => {} },
      platform: 'darwin',
      editorConnected: () => true,
      runCommand,
      onAppShortcut,
      ...extra,
    });
    const [editor, panel] = FakeView.all;
    return { handle, editor, panel, win: FakeWindow.last, runCommand, onAppShortcut };
  }

  function press(wc: FakeWebContents, code: string, mods: Record<string, boolean> = {}) {
    const event = { prevented: false, preventDefault: () => (event.prevented = true) };
    for (const l of wc.listeners('before-input-event') as Listener[]) {
      l(event, {
        type: 'keyDown',
        code,
        meta: false,
        control: false,
        alt: false,
        shift: false,
        ...mods,
      });
    }
    return event.prevented;
  }

  async function ready(h: ReturnType<typeof openWith>) {
    await h.handle.loadEditor('http://127.0.0.1:4000/');
  }

  it('routes Cmd+W in the editor to Close Editor and swallows it', async () => {
    const h = openWith();
    await ready(h);
    expect(press(h.editor.webContents, 'KeyW', { meta: true })).toBe(true);
    expect(h.runCommand).toHaveBeenCalledWith('agentHub.closeEditorOrWindow');
    expect(h.win.destroyed).toBe(false);
  });

  it('leaves Cmd+P, Cmd+Shift+P and Ctrl+backtick to the editor', async () => {
    const h = openWith();
    await ready(h);
    expect(press(h.editor.webContents, 'KeyP', { meta: true })).toBe(false);
    expect(press(h.editor.webContents, 'KeyP', { meta: true, shift: true })).toBe(false);
    expect(press(h.editor.webContents, 'Backquote', { control: true })).toBe(false);
    expect(h.runCommand).not.toHaveBeenCalled();
  });

  it('closes the window on Cmd+W while the editor is still loading', () => {
    const h = openWith();
    expect(press(h.win.webContents, 'KeyW', { meta: true })).toBe(true);
    expect(h.win.destroyed).toBe(true);
  });

  it('moves focus between editor and panel with one key and shows which has it', async () => {
    const h = openWith();
    await ready(h);
    fire(h.panel.webContents, 'did-finish-load');
    h.editor.webContents.focus();
    expect(h.win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.layout)).toMatchObject({
      focused: 'editor',
    });
    const panelFocus = h.panel.webContents.focused;
    expect(press(h.editor.webContents, 'KeyP', { meta: true, alt: true })).toBe(true);
    expect(h.panel.webContents.focused).toBe(panelFocus + 1);
    expect(h.handle.focusedPane()).toBe('panel');
    expect(h.win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.layout)).toMatchObject({
      focused: 'panel',
    });
    const editorFocus = h.editor.webContents.focused;
    expect(press(h.panel.webContents, 'KeyP', { meta: true, alt: true })).toBe(true);
    expect(h.editor.webContents.focused).toBe(editorFocus + 1);
    expect(h.handle.focusedPane()).toBe('editor');
  });

  it('gives focus back to the last pane when the window regains it, never leaving it on the shell page', async () => {
    const h = openWith();
    await ready(h);
    fire(h.panel.webContents, 'did-finish-load');
    h.panel.webContents.focus();
    h.win.webContents.emit('focus');
    expect(h.handle.focusedPane()).toBeNull();
    const before = h.panel.webContents.focused;
    h.win.emit('focus');
    expect(h.panel.webContents.focused).toBe(before + 1);
  });

  it('hands Cloud mode and Quit to the app on Linux, and drops the app menu bar there', () => {
    const h = openWith({ platform: 'linux' });
    expect(h.win.menuRemoved).toBe(true);
    expect(press(h.panel.webContents, 'Digit1', { control: true, shift: true })).toBe(true);
    expect(press(h.panel.webContents, 'KeyQ', { control: true })).toBe(true);
    expect(h.onAppShortcut.mock.calls.map((c) => c[0])).toEqual(['cloudMode', 'quit']);
  });

  it('keeps the macOS menu bar', () => {
    expect(openWith().win.menuRemoved).toBe(false);
  });

  it('holds a close until the unsaved files check answers; Cancel keeps the window', async () => {
    const h = openWith();
    let answer!: (ok: boolean) => void;
    h.handle.setCloseGuard({
      needed: () => true,
      confirm: () => new Promise<boolean>((r) => (answer = r)),
    });
    h.handle.close();
    expect(h.win.destroyed).toBe(false);
    answer(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.win.destroyed).toBe(false);
    h.handle.close();
    answer(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.win.destroyed).toBe(true);
  });

  it('closes at once when the guard has nothing to ask, so a confirmed quit is not held', () => {
    const h = openWith();
    const confirm = vi.fn(async () => true);
    h.handle.setCloseGuard({ needed: () => false, confirm });
    h.handle.close();
    expect(h.win.destroyed).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
});
