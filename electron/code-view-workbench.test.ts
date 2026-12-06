import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';

class FakeWebContents extends EventEmitter {
  static nextId = 1;
  id = FakeWebContents.nextId++;
  loads: string[] = [];
  sent: Array<{ channel: string; payload: unknown }> = [];
  ipc = new EventEmitter();
  mainFrame = {};
  focused = 0;
  closed = false;
  openHandler: ((d: { url: string }) => { action: string }) | null = null;
  session = { cookies: { set: vi.fn(async () => {}) } };
  insertCSS = vi.fn(async (_css: string) => 'key');
  devtools: unknown[] = [];
  debugger = Object.assign(new EventEmitter(), {
    attached: false,
    attach(this: { attached: boolean }) {
      this.attached = true;
    },
    detach(this: EventEmitter & { attached: boolean }) {
      this.attached = false;
      this.emit('detach', {}, 'target closed');
    },
    isAttached(this: { attached: boolean }) {
      return this.attached;
    },
    sendCommand: vi.fn(async () => ({})),
  });
  reload = vi.fn();
  stop = vi.fn();
  navigationHistory = {
    canGoBack: () => false,
    canGoForward: () => false,
    goBack: vi.fn(),
    goForward: vi.fn(),
  };
  getTitle() {
    return '';
  }
  isLoading() {
    return false;
  }
  isCrashed() {
    return false;
  }
  openDevTools(options: unknown) {
    this.devtools.push(options);
  }
  isDevToolsOpened() {
    return this.devtools.length > 0;
  }
  url = '';
  loadFile = vi.fn(async (_file: string) => {});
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
  capturePage = vi.fn(async () => ({ toDataURL: () => 'data:image/png;base64,AA==' }));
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

class FakeContainer {
  setBackgroundColor() {}
  static all: FakeContainer[] = [];
  children: FakeView[] = [];
  bounds: unknown = null;
  visible = true;
  constructor() {
    FakeContainer.all.push(this);
  }
  addChildView(v: FakeView, index?: number) {
    this.children = this.children.filter((c) => c !== v);
    if (index === undefined) this.children.push(v);
    else this.children.splice(index, 0, v);
  }
  removeChildView(v: FakeView) {
    this.children = this.children.filter((c) => c !== v);
  }
  setBounds(b: unknown) {
    this.bounds = b;
  }
  setVisible(v: boolean) {
    this.visible = v;
  }
}

class FakeMainWindow {
  close = vi.fn();
  webContents = new FakeWebContents();
  children: unknown[] = [];
  destroyed = false;
  contentView = {
    addChildView: (v: unknown) => {
      this.children.push(v);
    },
    removeChildView: (v: unknown) => {
      this.children = this.children.filter((c) => c !== v);
    },
  };
  isDestroyed() {
    return this.destroyed;
  }
}

vi.mock('electron', () => ({
  View: FakeContainer,
  WebContentsView: FakeView,
  shell: { openExternal: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
}));

const { createCodeViewWorkbench } = await import('./code-view-workbench.js');
const { DIVIDER_INPUT, DIVIDER_STATE } = await import('./code-mode-divider.js');
const { EDITOR_UI_FONT_CSS } = await import('./editor-ui-font.js');
const { codeModeMenuTemplate } = await import('./code-mode-shortcuts.js');
const { CODE_MODE_SHELL_CHANNELS, DIVIDER_WIDTH, BROWSER_CHROME_HEIGHT } =
  await import('./code-mode-layout.js');

function open(onTextFocus = vi.fn()) {
  FakeView.all = [];
  FakeContainer.all = [];
  const main = new FakeMainWindow();
  const runCommand = vi.fn();
  const events = {
    shortcutsAllowed: vi.fn(() => true),
    insertIntoComposer: vi.fn(() => ({ ok: true as const })),
    togglePanel: vi.fn(),
    close: vi.fn(),
    focusChat: vi.fn(() => true),
  };
  const setBrowserSize = vi.fn(async () => {});
  const wb = createCodeViewWorkbench({
    sessionId: 's-1',
    onTextFocus,
    runCommand,
    editorConnected: () => true,
    mainWindow: main as never,
    shellHtml: '/shell.html',
    shellPreload: '/shell-preload.cjs',
    events,
    browserSplit: {
      get: () => ({ orientation: 'side', sizes: { side: 400, bottom: 300 } }),
      setSize: setBrowserSize,
      setOrientation: async () => {},
    },
    platform: 'darwin',
  });
  const [shellView, editor] = FakeView.all;
  const container = FakeContainer.all[0];
  const tabs = () =>
    FakeView.all.filter(
      (v) => v.options.webPreferences.partition === 'persist:agent-hub-debug-browser',
    );
  return { wb, main, events, shellView, editor, container, tabs, runCommand, setBrowserSize };
}

function lastLayout(shell: FakeView) {
  return shell.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.layout) as {
    collapsed: boolean;
    panel: unknown;
    panelDivider: unknown;
    editor: unknown;
    browser: { content: unknown } | null;
  };
}

describe('Code view workbench in the main window', () => {
  it('loads the shell page as a view under the editor, with no panel column', async () => {
    const { wb, main, shellView, editor, container } = open();
    expect(shellView.options.webPreferences).toMatchObject({
      preload: '/shell-preload.cjs',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    });
    expect(shellView.webContents.loadFile).toHaveBeenCalledWith('/shell.html');
    expect(editor.options.webPreferences.partition).toBe('persist:code-mode');
    wb.setBounds({ x: 240, y: 40, width: 1000, height: 700 });
    wb.attach();
    await wb.loadEditor('http://127.0.0.1:4100/?folder=x');
    expect(main.children).toEqual([container]);
    expect(container.children.slice(0, 2)).toEqual([shellView, editor]);
    expect(container.bounds).toEqual({ x: 240, y: 40, width: 1000, height: 700 });
    expect(shellView.bounds).toEqual({ x: 0, y: 0, width: 1000, height: 700 });
    // Child bounds are relative to the container: the editor fills it.
    expect(editor.bounds).toEqual({ x: 0, y: 0, width: 1000, height: 700 });
    expect(lastLayout(shellView)).toMatchObject({
      editor: { x: 0, y: 0, width: 1000, height: 700 },
      browser: null,
    });
  });

  it("gives the editor the app's UI font on each load, not the shell page", () => {
    const { editor, shellView } = open();
    editor.webContents.emit('dom-ready');
    shellView.webContents.emit('dom-ready');
    expect(editor.webContents.insertCSS).toHaveBeenCalledWith(EDITOR_UI_FONT_CSS);
    expect(shellView.webContents.insertCSS).not.toHaveBeenCalled();
  });

  it('splits the rectangle with the browser when shown, and gives it back when hidden', async () => {
    const { wb, shellView, editor, container, tabs } = open();
    wb.setBounds({ x: 240, y: 40, width: 1000, height: 700 });
    wb.attach();
    await wb.loadEditor('http://127.0.0.1:4100/?folder=x');
    wb.toggleBrowser();
    const editorWidth = 1000 - 400 - DIVIDER_WIDTH;
    expect(editor.bounds).toEqual({ x: 0, y: 0, width: editorWidth, height: 700 });
    expect(tabs()).toHaveLength(1);
    // The shell page's address bar opens a page; the tab goes into the container.
    shellView.webContents.ipc.emit(
      CODE_MODE_SHELL_CHANNELS.browserCommand,
      {},
      { op: 'navigate', url: 'localhost:3000' },
    );
    expect(container.children).toContain(tabs()[0]);
    expect(tabs()[0].bounds).toEqual({
      x: editorWidth + DIVIDER_WIDTH,
      y: BROWSER_CHROME_HEIGHT,
      width: 400,
      height: 700 - BROWSER_CHROME_HEIGHT,
    });
    wb.toggleBrowser();
    expect(editor.bounds).toEqual({ x: 0, y: 0, width: 1000, height: 700 });
    expect(lastLayout(shellView).browser).toBeNull();
    expect(container.children).not.toContain(tabs()[0]);
  });

  it('keeps a native 7px resize target above mounted pages, through focus, tab changes and drags', async () => {
    const { wb, shellView, editor, container, tabs, setBrowserSize } = open();
    wb.setBounds({ x: 240, y: 40, width: 1000, height: 700 });
    wb.attach();
    await wb.loadEditor('http://127.0.0.1:4100/?folder=x');
    wb.toggleBrowser();
    const divider = FakeView.all.find((v) =>
      String(v.options.webPreferences.preload).endsWith('code-mode-divider-preload.cjs'),
    )!;
    expect(divider).toBeDefined();
    // Native panes still reserve just one pixel, but input overlaps both by three.
    expect(editor.bounds).toMatchObject({ width: 599 });
    expect(divider.bounds).toEqual({ x: 596, y: 0, width: 7, height: 700 });
    expect(container.children.at(-1)).toBe(divider);
    shellView.webContents.ipc.emit(CODE_MODE_SHELL_CHANNELS.browserCommand, {}, { op: 'newTab' });
    expect(tabs()).toHaveLength(2);
    shellView.webContents.ipc.emit(
      CODE_MODE_SHELL_CHANNELS.browserCommand,
      {},
      { op: 'navigate', url: 'localhost:3000' },
    );
    tabs().at(-1)!.webContents.emit('focus');
    expect(container.children).toContain(tabs().at(-1));
    expect(container.children.at(-1)).toBe(divider);
    editor.webContents.focus();
    const beforeFocus = editor.webContents.focused;
    vi.spyOn(divider.webContents, 'isFocused').mockReturnValue(true);
    divider.webContents.emit('did-finish-load');
    const input = (phase: string, x: number) =>
      divider.webContents.ipc.emit(
        DIVIDER_INPUT,
        { senderFrame: divider.webContents.mainFrame },
        { phase, x, y: 400 },
      );
    input('start', 837);
    expect(editor.visible).toBe(false);
    expect(divider.bounds).toEqual({ x: 0, y: 0, width: 1000, height: 700 });
    input('move', 857);
    expect(divider.webContents.lastSent(DIVIDER_STATE)).toMatchObject({
      dragging: true,
      line: { x: 619, width: 1 },
    });
    input('end', 877);
    expect(setBrowserSize).toHaveBeenCalledWith('side', 360);
    expect(editor.webContents.focused).toBe(beforeFocus + 1);
    expect(editor.visible).toBe(true);
    expect(container.children.at(-1)).toBe(divider);
    expect(divider.bounds).toMatchObject({ width: 7 });
    wb.dispose();
    expect(divider.webContents.closed).toBe(true);
    expect(container.children).not.toContain(divider);
  });

  it('rejects foreign resize input and restores native panes on cancellation', async () => {
    const { wb, editor, setBrowserSize } = open();
    wb.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
    wb.attach();
    await wb.loadEditor('http://127.0.0.1:4100/?folder=x');
    wb.toggleBrowser();
    const divider = FakeView.all.find((v) =>
      String(v.options.webPreferences.preload).endsWith('code-mode-divider-preload.cjs'),
    )!;
    divider.webContents.ipc.emit(
      DIVIDER_INPUT,
      { senderFrame: {} },
      { phase: 'start', x: 598, y: 200 },
    );
    expect(editor.visible).toBe(true);
    for (const cancel of ['blur', 'render-process-gone', 'ipc', 'hide']) {
      divider.webContents.ipc.emit(
        DIVIDER_INPUT,
        { senderFrame: divider.webContents.mainFrame },
        { phase: 'start', x: 598, y: 200 },
      );
      expect(editor.visible).toBe(false);
      if (cancel === 'ipc')
        divider.webContents.ipc.emit(
          DIVIDER_INPUT,
          { senderFrame: divider.webContents.mainFrame },
          { phase: 'cancel' },
        );
      else if (cancel === 'hide') wb.toggleBrowser();
      else divider.webContents.emit(cancel);
      expect(editor.visible).toBe(true);
      expect(setBrowserSize).not.toHaveBeenCalled();
    }
    expect(divider.visible).toBe(false);
    wb.dispose();
  });

  it('lays out again when the rectangle changes size', async () => {
    const { wb, editor } = open();
    wb.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
    wb.attach();
    await wb.loadEditor('http://127.0.0.1:4100/?folder=x');
    wb.setBounds({ x: 10, y: 10, width: 600, height: 500 });
    expect(editor.bounds).toEqual({ x: 0, y: 0, width: 600, height: 500 });
  });

  it('hides on null and detaches without closing anything', async () => {
    const { wb, main, editor, container, shellView } = open();
    wb.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
    wb.attach();
    await wb.loadEditor('http://127.0.0.1:4100/?folder=x');
    wb.setBounds(null);
    expect(container.visible).toBe(false);
    wb.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
    expect(container.visible).toBe(true);
    wb.detach();
    expect(main.children).toEqual([]);
    expect(editor.webContents.closed).toBe(false);
    wb.attach();
    expect(main.children).toEqual([container]);
    wb.dispose();
    expect(main.children).toEqual([]);
    expect(editor.webContents.closed).toBe(true);
    expect(shellView.webContents.closed).toBe(true);
    expect(wb.debugBrowser()).toBeNull();
  });

  it('sends the panel keys and the Problems drawer ask to the page', () => {
    const { wb, events, shellView } = open();
    wb.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
    wb.switchFocus();
    // No editor, no browser: focus goes to the page's chat.
    expect(events.focusChat).toHaveBeenCalled();
    shellView.webContents.emit(
      'before-input-event',
      { preventDefault() {} },
      { type: 'keyDown', code: 'KeyW', meta: true, control: false, alt: false, shift: false },
    );
    expect(events.close).not.toHaveBeenCalled();
  });

  it('focus moving to the page chat is focus on the panel, so the Edit menu acts there', async () => {
    const { wb, main, editor } = open();
    wb.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
    wb.attach();
    await wb.loadEditor('http://127.0.0.1:4100/?folder=x');
    editor.webContents.focus();
    expect(wb.pane()).toBe('editor');
    main.webContents.emit('focus');
    expect(wb.pane()).toBe('panel');
    const runCommand = vi.fn();
    const panelEdit = vi.fn();
    const menu = codeModeMenuTemplate({
      focusedPane: () => wb.pane(),
      editorReady: () => true,
      runCommand,
      shell: vi.fn(),
      panelEdit,
    } as never);
    const edit = (
      menu.find((m) => m.label === 'Edit')!.submenu as Array<{
        label?: string;
        click?: () => void;
      }>
    ).find((i) => i.label === 'Undo')!;
    edit.click!();
    expect(panelEdit).toHaveBeenCalledWith('undo');
    expect(runCommand).not.toHaveBeenCalled();
  });

  it.each(['editor', 'browser', 'shell', 'page'] as const)(
    'restores the exact %s contents after a snapshot even when the page took focus',
    async (pane) => {
      const { wb, main, editor, shellView, tabs, container } = open();
      wb.attach();
      wb.setBounds({ x: 100, y: 40, width: 900, height: 600 });
      await wb.loadEditor('http://127.0.0.1:1234/');
      wb.openInBrowser('http://localhost:3000');
      const target =
        pane === 'editor'
          ? editor.webContents
          : pane === 'browser'
            ? tabs()[0].webContents
            : pane === 'shell'
              ? shellView.webContents
              : main.webContents;
      vi.spyOn(target, 'isFocused').mockReturnValue(true);
      await wb.snapshot();
      const before = target.focused;
      wb.setBounds(null);
      main.webContents.emit('focus');
      wb.setBounds({ x: 100, y: 40, width: 900, height: 600 });
      expect(container.visible).toBe(true);
      wb.restoreOverlayFocus();
      expect(target.focused).toBe(before + 1);
      wb.restoreOverlayFocus();
      expect(target.focused).toBe(before + 1);
      wb.dispose();
    },
  );

  it.each(['editor', 'browser', 'shell'] as const)(
    'restores %s focus when the opening click focuses the page before snapshot',
    async (pane) => {
      const { wb, main, editor, shellView, tabs } = open();
      wb.attach();
      wb.setBounds({ x: 0, y: 0, width: 900, height: 600 });
      await wb.loadEditor('http://127.0.0.1:1234/');
      wb.openInBrowser('http://localhost:3000');
      const target =
        pane === 'editor'
          ? editor.webContents
          : pane === 'browser'
            ? tabs()[0].webContents
            : shellView.webContents;
      target.focus();
      main.webContents.focus();
      vi.spyOn(main.webContents, 'isFocused').mockReturnValue(true);
      expect(target.isFocused()).toBe(false);
      await wb.snapshot();
      const before = target.focused;
      wb.setBounds(null);
      wb.setBounds({ x: 0, y: 0, width: 900, height: 600 });
      wb.restoreOverlayFocus();
      expect(target.focused).toBe(before + 1);
      wb.dispose();
    },
  );

  it('keeps focus in chat after a page interaction without an overlay, rather than using stale native history', async () => {
    const { wb, main, editor } = open();
    wb.attach();
    wb.setBounds({ x: 0, y: 0, width: 900, height: 600 });
    await wb.loadEditor('http://127.0.0.1:1234/');
    editor.webContents.focus();
    main.webContents.focus();
    vi.spyOn(main.webContents, 'isFocused').mockReturnValue(true);
    wb.confirmPageFocus();
    await wb.snapshot();
    const before = main.webContents.focused;
    wb.restoreOverlayFocus();
    expect(main.webContents.focused).toBe(before + 1);
    wb.dispose();
  });

  it('a capture failure still retains focus, while a detached workbench never regains focus', async () => {
    const { wb, editor, shellView } = open();
    wb.attach();
    wb.setBounds({ x: 0, y: 0, width: 800, height: 600 });
    await wb.loadEditor('http://127.0.0.1:1234/');
    vi.spyOn(editor.webContents, 'isFocused').mockReturnValue(true);
    editor.webContents.capturePage.mockRejectedValue(new Error('failed'));
    shellView.webContents.capturePage.mockRejectedValue(new Error('failed'));
    expect(await wb.snapshot()).toEqual([]);
    const before = editor.webContents.focused;
    wb.restoreOverlayFocus();
    expect(editor.webContents.focused).toBe(before + 1);
    await wb.snapshot();
    wb.detach();
    wb.restoreOverlayFocus();
    expect(editor.webContents.focused).toBe(before + 1);
    wb.dispose();
  });

  it('page focus leaves a detached workbench alone and stops once disposed', async () => {
    const { wb, main, editor } = open();
    wb.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
    wb.attach();
    await wb.loadEditor('http://127.0.0.1:4100/?folder=x');
    editor.webContents.focus();
    wb.detach();
    main.webContents.emit('focus');
    expect(wb.pane()).toBe('editor');
    wb.dispose();
    expect(main.webContents.listenerCount('focus')).toBe(0);
  });
});

describe('hosted page keyboard routing and focus rings', () => {
  it('closes only the editor tab from chat, and blocks keys while a popup owns focus', async () => {
    const { wb, main, editor, events, runCommand } = open();
    wb.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
    wb.attach();
    await wb.loadEditor('http://127.0.0.1:4100/?folder=x');
    main.webContents.focus();
    const event = { preventDefault: vi.fn() };
    const key = {
      type: 'keyDown',
      code: 'KeyW',
      meta: true,
      control: false,
      alt: false,
      shift: false,
    };
    wb.pageKey!(event, key);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(runCommand).toHaveBeenCalledWith('workbench.action.closeActiveEditor');
    expect(editor.webContents.focused).toBeGreaterThan(0);
    expect(events.close).not.toHaveBeenCalled();
    runCommand.mockClear();
    event.preventDefault.mockClear();
    events.shortcutsAllowed.mockReturnValue(false);
    wb.pageKey!(event, key);
    editor.webContents.emit('before-input-event', event, key);
    expect(runCommand).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    events.shortcutsAllowed.mockReturnValue(true);
    wb.detach();
    wb.pageKey!(event, key);
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('cycles editor, browser, chat and editor with a ring around only the native focused pane', async () => {
    const { wb, main, editor, events, container } = open();
    wb.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
    wb.attach();
    await wb.loadEditor('http://127.0.0.1:4100/?folder=x');
    wb.toggleBrowser();
    editor.webContents.focus();
    const edges = () => FakeContainer.all.slice(1);
    expect(edges().every((e) => e.visible)).toBe(true);
    expect(edges()[0].bounds).toMatchObject({ x: 0, y: 0, height: 2 });
    wb.switchFocus();
    expect(wb.pane()).toBe('browser');
    expect(edges()[0].bounds).toMatchObject({ x: 600, height: 2 });
    wb.switchFocus();
    expect(events.focusChat).toHaveBeenCalled();
    expect(wb.pane()).toBe('panel');
    expect(edges().every((e) => !e.visible)).toBe(true);
    expect(main.webContents.lastSent('code-view:pane-focus')).toMatchObject({
      pane: 'panel',
      sessionId: 's-1',
    });
    wb.switchFocus();
    expect(wb.pane()).toBe('editor');
    expect(container.children.filter((v) => v instanceof FakeContainer).slice(-4)).toEqual(edges());
  });
});

it('Close Window from a hosted pane goes through the main window close guard', async () => {
  const { wb, main, editor, events } = open();
  wb.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
  wb.attach();
  await wb.loadEditor('http://127.0.0.1:4100/?folder=x');
  editor.webContents.emit(
    'before-input-event',
    { preventDefault: vi.fn() },
    { type: 'keyDown', code: 'KeyW', meta: true, control: false, alt: false, shift: true },
  );
  expect(main.close).toHaveBeenCalledOnce();
  expect(events.close).not.toHaveBeenCalled();
});

it('accepts text focus only from the editor main frame', () => {
  const changed = vi.fn();
  const { editor } = open(changed);
  const wc = editor.webContents;
  wc.ipc.emit('code-view:text-focus', { senderFrame: {} }, true);
  wc.ipc.emit('code-view:text-focus', { senderFrame: wc.mainFrame }, 'true');
  expect(changed).not.toHaveBeenCalled();
  wc.ipc.emit('code-view:text-focus', { senderFrame: wc.mainFrame }, true);
  expect(changed).toHaveBeenLastCalledWith(true);
  wc.ipc.emit('code-view:text-focus', { senderFrame: wc.mainFrame }, false);
  expect(changed).toHaveBeenLastCalledWith(false);
});
