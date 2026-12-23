import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (...args: any[]) => void;

class FakeWebContents extends EventEmitter {
  static nextId = 1;
  id = FakeWebContents.nextId++;
  loads: string[] = [];
  sent: Array<{ channel: string; payload: unknown }> = [];
  ipc = new EventEmitter();
  mainFrame = {};
  insertCSS = vi.fn(async () => 'key');
  loadFile = vi.fn(async () => {});
  focused = 0;
  closed = false;
  openHandler: ((d: { url: string }) => { action: string }) | null = null;
  session = { cookies: { set: vi.fn(async () => {}) } };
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

class FakeWindow extends EventEmitter {
  static last: FakeWindow;
  webContents = new FakeWebContents();
  children: FakeView[] = [];
  destroyed = false;
  contentView = {
    addChildView: (v: FakeView, index?: number) => {
      this.children = this.children.filter((c) => c !== v);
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
  static size: [number, number] = [1400, 900];
  getContentSize() {
    return FakeWindow.size;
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
  View: FakeContainer,
  WebContentsView: FakeView,
  shell: { openExternal: (url: string) => openExternal(url) },
}));

const { CODE_MODE_SHELL_CHANNELS, BROWSER_CHROME_HEIGHT, PROBLEMS_DRAWER_HEIGHT } =
  await import('./code-mode-layout.js');
const { createCodeViewWorkbench } = await import('./code-view-workbench.js');
const { DEBUG_BROWSER_PARTITION, INTERNAL_PORT_MESSAGE } = await import('./debug-browser.js');
const { createMaskingStore } = await import('./debug-browser-masking.js');
type MaskingMenuItem = import('./debug-browser-masking.js').MaskingMenuItem;
type MaskingAction = Extract<MaskingMenuItem, { type: 'action' }>['action'];

const HUB = 'https://example.com/hub';

const runCommand = vi.fn();
const TAB = { x: 900, y: 0, width: 500, height: 900 };

function open(
  platform: NodeJS.Platform = 'darwin',
  extra: Partial<Parameters<typeof createCodeViewWorkbench>[0]> = {},
) {
  FakeView.all = [];
  const main = new FakeWindow({});
  const handle = createCodeViewWorkbench({
    mainWindow: main as never,
    events: {
      focusChat: () => true,
      insertIntoComposer: () => ({ ok: true }),
      togglePanel() {},
      close() {},
    },
    sessionId: 's-1',
    hubUrl: HUB,
    projectId: 'proj',
    shellHtml: '/shell.html',
    shellPreload: '/shell-preload.cjs',
    internalPorts: () => [4100],
    platform,
    editorConnected: () => true,
    runCommand,
    ...extra,
  });
  const [shell, editor] = FakeView.all;
  const panel = { webContents: main.webContents };
  // The editor page reports its Browser tab, as code-view-editor-preload.cjs does.
  const reportTab = (
    rect: unknown,
    covered = false,
    senderFrame: unknown = editor.webContents.mainFrame,
  ) => editor.webContents.ipc.emit('code-view:browser-tab', { senderFrame }, { rect, covered });
  // The extension opens the tab on the right half and closes it on request.
  runCommand.mockReset();
  runCommand.mockImplementation((command: string) => {
    if (command === 'agentHub.browser.show' || command === 'agentHub.browser.showInBackground')
      reportTab(TAB);
    else if (command === 'agentHub.browser.close') reportTab(null);
  });
  handle.attach();
  handle.setBounds({ x: 0, y: 0, width: FakeWindow.size[0], height: FakeWindow.size[1] });
  const win = {
    webContents: shell.webContents,
    get children() {
      return container.children;
    },
    close: () => handle.dispose(),
  };
  const container = FakeContainer.all.find((c) => c.children.includes(shell))!;
  const tabs = () =>
    FakeView.all.filter(
      (v) => v.options.webPreferences.partition === 'persist:agent-hub-debug-browser',
    );
  return { handle, editor, panel, tabs, win, shell, container, reportTab };
}

function command(win: ReturnType<typeof open>['win'], payload: unknown) {
  win.webContents.ipc.emit(CODE_MODE_SHELL_CHANNELS.browserCommand, {}, payload);
}

function lastBrowser(win: ReturnType<typeof open>['win']) {
  return win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.browser) as {
    visible: boolean;
    tabs: Array<{ id: number; url: string }>;
    activeId: number | null;
    message: string | null;
  };
}

function key(code: string, mods: Record<string, boolean>) {
  return { type: 'keyDown', code, meta: false, control: false, alt: false, shift: false, ...mods };
}

function press(wc: FakeWebContents, input: ReturnType<typeof key>) {
  let prevented = false;
  for (const l of wc.listeners('before-input-event') as Listener[]) {
    l({ preventDefault: () => (prevented = true) }, input);
  }
  return prevented;
}

beforeEach(() => openExternal.mockClear());

describe('Code view debug browser in the main window', () => {
  it('is hidden at first and takes no room', async () => {
    const { handle, editor, tabs, win } = open();
    await handle.loadEditor('http://127.0.0.1:4100/?folder=x');
    expect(tabs()).toHaveLength(0);
    expect(editor.bounds).toEqual({ x: 0, y: 0, width: 1400, height: 900 });
    expect(win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.layout)).toMatchObject({
      browser: null,
    });
  });

  it("opens in the editor's Browser tab with a new tab, hardened and in its own partition", async () => {
    const { handle, editor, tabs, win, shell, container } = open();
    await handle.loadEditor('http://127.0.0.1:4100/?folder=x');
    handle.toggleBrowser();
    expect(runCommand).toHaveBeenCalledWith('agentHub.browser.show');
    expect(tabs()).toHaveLength(1);
    const prefs = tabs()[0].options.webPreferences;
    expect(prefs.partition).toBe(DEBUG_BROWSER_PARTITION);
    expect(prefs.preload).toBeUndefined();
    expect(prefs).toMatchObject({ contextIsolation: true, sandbox: true, nodeIntegration: false });
    // The editor keeps the whole area; the toolbar's page is raised over it at the tab.
    expect(editor.bounds).toEqual({ x: 0, y: 0, width: 1400, height: 900 });
    expect(shell.bounds).toEqual(TAB);
    expect(container.children.indexOf(shell)).toBeGreaterThan(container.children.indexOf(editor));
    expect(win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.layout)).toMatchObject({
      browser: { rect: { x: 0, y: 0, width: 500, height: 900 } },
    });
    expect(lastBrowser(win)).toMatchObject({ visible: true, activeId: 1 });
    // The empty tab shows the hint, and the address bar gets focus.
    expect(win.children).not.toContain(tabs()[0]);
    expect(
      win.webContents.sent.some((m) => m.channel === CODE_MODE_SHELL_CHANNELS.browserFocusAddress),
    ).toBe(true);

    command(win, { op: 'navigate', url: 'localhost:3000' });
    expect(tabs()[0].webContents.loads).toEqual(['http://localhost:3000/']);
    expect(win.children).toContain(tabs()[0]);
    expect(tabs()[0].bounds).toEqual({
      x: 900,
      y: BROWSER_CHROME_HEIGHT,
      width: 500,
      height: 900 - BROWSER_CHROME_HEIGHT,
    });
    expect(container.children.indexOf(tabs()[0])).toBeGreaterThan(
      container.children.indexOf(shell),
    );

    // Closed: the editor tab closes, pages detach but stay alive; opened again: same page.
    handle.toggleBrowser();
    expect(runCommand).toHaveBeenLastCalledWith('agentHub.browser.close');
    expect(win.children).not.toContain(tabs()[0]);
    expect(tabs()[0].webContents.closed).toBe(false);
    expect(shell.bounds).toEqual({ x: 0, y: 0, width: 1400, height: 900 });
    expect(container.children.indexOf(shell)).toBe(0);
    handle.toggleBrowser();
    expect(tabs()).toHaveLength(1);
    expect(win.children).toContain(tabs()[0]);
  });

  it('refuses the editor port with a message', () => {
    const { handle, tabs, win } = open();
    handle.toggleBrowser();
    command(win, { op: 'navigate', url: 'localhost:4100' });
    expect(tabs()[0].webContents.loads).toEqual([]);
    expect(lastBrowser(win).message).toBe(INTERNAL_PORT_MESSAGE);
    expect(handle.openInBrowser('http://127.0.0.1:4100/')).toEqual({
      ok: false,
      message: INTERNAL_PORT_MESSAGE,
    });
  });

  it('opens a suggested URL through the seam, showing the browser', () => {
    const { handle, tabs, win } = open();
    expect(handle.openInBrowser('http://localhost:5173/', { newTab: true })).toEqual({ ok: true });
    expect(lastBrowser(win).visible).toBe(true);
    expect(tabs().at(-1)!.webContents.loads).toEqual(['http://localhost:5173/']);
    expect(handle.debugBrowser()?.activeWebContents()).toBe(tabs().at(-1)!.webContents);
  });

  it('opens the dev preview without moving keyboard focus off the chat', async () => {
    const { handle, tabs, editor, win } = open();
    await handle.loadEditor('http://127.0.0.1:4100/?folder=x');
    const editorFocus = editor.webContents.focused;
    expect(handle.openInBrowser('http://localhost:3000/', { focus: false })).toEqual({ ok: true });
    // The extension is told to show the tab in the background, and main is
    // told not to focus the editor before it runs the command.
    expect(runCommand).toHaveBeenCalledWith('agentHub.browser.showInBackground', { focus: false });
    expect(runCommand).not.toHaveBeenCalledWith('agentHub.browser.show');
    expect(lastBrowser(win).visible).toBe(true);
    expect(tabs()[0].webContents.focused).toBe(0);
    expect(editor.webContents.focused).toBe(editorFocus);
    // A second automatic open while it shows still leaves focus alone.
    handle.openInBrowser('http://localhost:3000/', { focus: false });
    expect(tabs()[0].webContents.focused).toBe(0);
  });

  describe('while the agent works', () => {
    const LIVE = 'http://localhost:3051/?agentBrowser=s-1';
    const withEditor = async (extra: Parameters<typeof open>[1] = {}) => {
      const t = open('darwin', { agentLiveViewUrl: () => LIVE, ...extra });
      await t.handle.loadEditor('http://127.0.0.1:4100/?folder=x');
      const lives = () => FakeView.all.filter((v) => v.webContents.loads.includes(LIVE));
      const agentView = () =>
        (lastBrowser(t.win) as unknown as { agentView: { selected: boolean } | null }).agentView;
      return { ...t, lives, agentView };
    };

    it('opens the Browser tab for the first page the agent opens, without taking focus', async () => {
      const { handle, tabs, win, editor } = await withEditor();
      const editorFocus = editor.webContents.focused;
      handle.revealForAgent!(null);
      // Nothing to show yet: no empty tab of ours in the agent's way.
      expect(runCommand).not.toHaveBeenCalled();
      expect(tabs()).toHaveLength(0);
      handle.debugBrowser()!.open('http://localhost:3000/', { newTab: true });
      expect(runCommand.mock.calls).toEqual([
        ['agentHub.browser.showInBackground', { focus: false }],
      ]);
      expect(tabs()).toHaveLength(1);
      expect(lastBrowser(win).visible).toBe(true);
      expect(win.children).toContain(tabs()[0]);
      expect(tabs()[0].webContents.focused).toBe(0);
      expect(editor.webContents.focused).toBe(editorFocus);
    });

    it('does not pull the person back in the same turn, and shows again in the next', async () => {
      const { handle, reportTab } = await withEditor();
      handle.debugBrowser()!.open('http://localhost:3000/', { newTab: true });
      handle.revealForAgent!(null);
      expect(runCommand).toHaveBeenCalledTimes(1);
      reportTab(null);
      handle.revealForAgent!(null);
      expect(runCommand).toHaveBeenCalledTimes(1);
      handle.agentTurnStarted!();
      handle.revealForAgent!(null);
      expect(runCommand).toHaveBeenCalledTimes(2);
    });

    it('shows the page the first op targets, not the one that was selected', async () => {
      const { handle, tabs, win, reportTab } = await withEditor();
      handle.openInBrowser('http://localhost:3000/');
      handle.openInBrowser('http://localhost:4000/', { newTab: true });
      const [a, b] = tabs();
      command(win, { op: 'activate', tabId: 1 });
      reportTab(null);
      const focused = b.webContents.focused;
      handle.revealForAgent!(2);
      expect(lastBrowser(win)).toMatchObject({ visible: true, activeId: 2 });
      expect(win.children).toContain(b);
      expect(win.children).not.toContain(a);
      expect(b.webContents.focused).toBe(focused);
      // Later ops of the turn leave the person's own choice of page alone.
      command(win, { op: 'activate', tabId: 1 });
      handle.revealForAgent!(2);
      expect(lastBrowser(win).activeId).toBe(1);
    });

    it('tries again when the editor was not connected', async () => {
      let connected = false;
      const { handle } = await withEditor({ editorConnected: () => connected });
      handle.debugBrowser()!.open('http://localhost:3000/', { newTab: true });
      handle.revealForAgent!(null);
      expect(handle.showAgentBrowser!(true)).toMatchObject({ ok: false });
      expect(runCommand).not.toHaveBeenCalled();
      connected = true;
      handle.revealForAgent!(null);
      expect(runCommand).toHaveBeenCalledTimes(1);
    });

    it('shows the live Agent browser under the tab strip, outside the debug browser', async () => {
      const { handle, tabs, win, lives, agentView } = await withEditor();
      expect(handle.showAgentBrowser!(true)).toEqual({ ok: true });
      expect(runCommand).toHaveBeenCalledWith('agentHub.browser.showInBackground', {
        focus: false,
      });
      const [live] = lives();
      const strip = BROWSER_CHROME_HEIGHT / 2;
      expect(live.bounds).toEqual({ x: 900, y: strip, width: 500, height: 900 - strip });
      expect(win.children).toContain(live);
      expect(live.webContents.focused).toBe(0);
      expect(agentView()).toEqual({ selected: true });
      // The app's own signed-in page: never a tab the agent's tools can reach.
      expect(live.options.webPreferences.partition).toBeUndefined();
      expect(live.options.webPreferences.preload).toBeUndefined();
      expect(tabs()).toHaveLength(0);
      expect(handle.debugBrowser()!.listTabs()).toEqual([]);
    });

    it('switches between the live view and the pages, and closes', async () => {
      const { handle, tabs, win, lives, agentView } = await withEditor();
      handle.openInBrowser('localhost:3000');
      const page = tabs()[0];
      handle.showAgentBrowser!(true);
      const [live] = lives();
      expect(win.children).toContain(live);
      expect(win.children).not.toContain(page);
      // An automatic open (the dev preview) leaves the live view on screen.
      handle.openInBrowser('http://localhost:3000/', { focus: false });
      expect(win.children).toContain(live);
      command(win, { op: 'activate', tabId: 1 });
      expect(win.children).toContain(page);
      expect(win.children).not.toContain(live);
      expect(agentView()).toEqual({ selected: false });
      command(win, { op: 'agentView' });
      expect(win.children).toContain(live);
      command(win, { op: 'closeAgentView' });
      expect(live.webContents.closed).toBe(true);
      expect(agentView()).toBeNull();
      expect(win.children).toContain(page);
      // Closed: the rest of the turn leaves it closed, a sign-in request does not.
      handle.showAgentBrowser!(true);
      expect(agentView()).toBeNull();
      handle.showAgentBrowser!(false);
      expect(agentView()).toEqual({ selected: true });
    });

    it('cycles through the live view and the pages, in strip order', async () => {
      const { handle, win, lives, agentView } = await withEditor();
      const next = key('BracketRight', { meta: true, shift: true });
      const previous = key('BracketLeft', { meta: true, shift: true });
      handle.showAgentBrowser!(true);
      const [live] = lives();
      // The only tab stays selected.
      expect(press(live.webContents, next)).toBe(true);
      expect(press(live.webContents, previous)).toBe(true);
      expect(agentView()).toEqual({ selected: true });
      expect(win.children).toContain(live);

      handle.openInBrowser('http://localhost:3000/');
      handle.openInBrowser('http://localhost:4000/', { newTab: true });
      command(win, { op: 'agentView' });
      const selected = () => (agentView()!.selected ? 'live' : lastBrowser(win).activeId);
      const walk = (input: ReturnType<typeof key>) =>
        [1, 2, 3].map(() => {
          press(live.webContents, input);
          return selected();
        });
      expect(walk(next)).toEqual([1, 2, 'live']);
      expect(walk(previous)).toEqual([2, 1, 'live']);
      expect(live.webContents.focused).toBeGreaterThan(0);
    });

    it('falls back to the live view when the last page closes', async () => {
      const { handle, win, tabs, lives, agentView } = await withEditor();
      handle.showAgentBrowser!(true);
      handle.openInBrowser('http://localhost:3000/');
      expect(agentView()).toEqual({ selected: false });
      press(tabs()[0].webContents, key('KeyW', { meta: true }));
      expect(agentView()).toEqual({ selected: true });
      expect(win.children).toContain(lives()[0]);
      expect(runCommand).not.toHaveBeenCalledWith('agentHub.browser.close');
    });

    it('closes the Browser tab with the live view when it has no pages', async () => {
      const { handle, win, tabs } = await withEditor();
      handle.showAgentBrowser!(true);
      command(win, { op: 'closeAgentView' });
      expect(runCommand).toHaveBeenLastCalledWith('agentHub.browser.close');
      expect(tabs()).toHaveLength(0);
    });

    it('stops watching when off screen for a while, and loads again when shown', async () => {
      const { handle, lives } = await withEditor();
      handle.showAgentBrowser!(true);
      vi.useFakeTimers();
      try {
        // A menu over the editor hides it for a moment.
        const rect = { x: 0, y: 0, width: 1400, height: 900 };
        handle.setBounds(null);
        vi.advanceTimersByTime(2_000);
        handle.setBounds(rect);
        vi.advanceTimersByTime(60_000);
        expect(lives()[0].webContents.closed).toBe(false);
        handle.detach();
        vi.advanceTimersByTime(60_000);
        expect(lives()[0].webContents.closed).toBe(true);
        handle.attach();
        expect(lives()).toHaveLength(2);
        expect(lives()[1].webContents.closed).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('follows the tab as the editor moves it, and hides while it is in the background or covered', async () => {
    const { handle, tabs, win, shell, reportTab, editor } = open();
    await handle.loadEditor('http://127.0.0.1:4100/?folder=x');
    handle.openInBrowser('localhost:3000');
    const page = tabs()[0];
    // Split into the lower group: the page follows.
    reportTab({ x: 0, y: 500, width: 1400, height: 400 });
    expect(shell.bounds).toEqual({ x: 0, y: 500, width: 1400, height: 400 });
    expect(page.bounds).toMatchObject({ x: 0, y: 500 + BROWSER_CHROME_HEIGHT, width: 1400 });
    // Another editor tab comes to the front: the page detaches, still loaded.
    reportTab(null);
    expect(lastBrowser(win).visible).toBe(false);
    expect(win.children).not.toContain(page);
    expect(page.webContents.closed).toBe(false);
    expect(handle.pane()).toBe('editor');
    reportTab({ x: 0, y: 500, width: 1400, height: 400 });
    expect(win.children).toContain(page);
    // Quick open over the tab: the page steps aside so the editor's widget shows.
    reportTab({ x: 0, y: 500, width: 1400, height: 400 }, true);
    expect(win.children).not.toContain(page);
    // A report from another frame of the editor page is ignored.
    reportTab({ x: 0, y: 0, width: 10, height: 10 }, false, {});
    expect(win.children).not.toContain(page);
    reportTab({ x: 0, y: 500, width: 1400, height: 400 });
    expect(win.children).toContain(page);
    // The editor goes away: the browser goes with it.
    editor.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(lastBrowser(win).visible).toBe(false);
    expect(shell.bounds).toEqual({ x: 0, y: 0, width: 1400, height: 900 });
  });

  it('opens the credentials menu under the button, in window coordinates, over the tab', () => {
    const anchors: unknown[] = [];
    const { handle, win } = open('darwin', {
      maskingUi: { menu: (_w, _items, _pick, at) => anchors.push(at), confirm: async () => true },
    });
    handle.openInBrowser('localhost:3000');
    command(win, { op: 'masking', anchor: { x: 10, y: 40 } });
    expect(anchors).toEqual([{ x: TAB.x + 10, y: TAB.y + 40 }]);
  });

  it('takes every native view off the editor while an editor tab is dragged, and puts them back on drop', async () => {
    const { handle, tabs, shell, editor, container, reportTab } = open();
    await handle.loadEditor('http://127.0.0.1:4100/?folder=x');
    handle.openInBrowser('localhost:3000');
    const page = tabs()[0];
    // Native views stacked above the editor that overlap the Browser tab take the pointer there.
    const overEditor = () =>
      container.children
        .slice(container.children.indexOf(editor) + 1)
        .filter((v) => v instanceof FakeView && v.visible)
        .filter((v) => {
          const b = v.bounds as { x: number; y: number; width: number; height: number } | null;
          return (
            !!b &&
            b.x < TAB.x + TAB.width &&
            TAB.x < b.x + b.width &&
            b.y < TAB.y + TAB.height &&
            TAB.y < b.y + b.height
          );
        });
    expect(overEditor()).toEqual(expect.arrayContaining([shell, page]));
    // dragstart in the editor page: reported covered for the whole drag.
    reportTab(TAB, true);
    expect(overEditor()).toEqual([]);
    expect(container.children.indexOf(shell)).toBe(0);
    expect(page.webContents.closed).toBe(false);
    // Drop or cancel: back over the tab, same page.
    reportTab(TAB);
    expect(overEditor()).toEqual(expect.arrayContaining([shell, page]));
  });

  it('opens a tab when the person opens the Browser tab from the editor itself', () => {
    const { tabs, win, reportTab } = open();
    reportTab(TAB);
    expect(tabs()).toHaveLength(1);
    expect(lastBrowser(win).visible).toBe(true);
  });

  it('opens DevTools for the current tab from the toolbar', () => {
    const { handle, tabs, win } = open();
    handle.openInBrowser('localhost:3000');
    command(win, { op: 'devtools' });
    expect(tabs()[0].webContents.devtools).toEqual([{ mode: 'detach', activate: true }]);
  });

  it('cycles focus through editor, browser and panel', async () => {
    const { handle, editor, panel, tabs } = open();
    await handle.loadEditor('http://127.0.0.1:4100/?folder=x');
    handle.openInBrowser('localhost:3000');
    editor.webContents.focus();
    expect(handle.pane()).toBe('editor');
    handle.switchFocus();
    expect(handle.pane()).toBe('browser');
    expect(tabs()[0].webContents.focused).toBeGreaterThan(0);
    handle.switchFocus();
    expect(handle.pane()).toBe('panel');
    expect(panel.webContents.focused).toBeGreaterThan(0);
    handle.switchFocus();
    expect(handle.pane()).toBe('editor');
  });

  it('gives Cmd+W and Cmd+T their tab meaning in the browser, and Close Editor in the editor', async () => {
    const { handle, editor, tabs, win } = open();
    await handle.loadEditor('http://127.0.0.1:4100/?folder=x');
    handle.openInBrowser('localhost:3000');
    const page = tabs()[0].webContents;
    expect(press(page, key('KeyT', { meta: true }))).toBe(true);
    expect(tabs()).toHaveLength(2);
    expect(press(tabs()[1].webContents, key('KeyW', { meta: true }))).toBe(true);
    expect(tabs()[1].webContents.closed).toBe(true);
    expect(lastBrowser(win).tabs.map((t) => t.id)).toEqual([1]);
    // Cmd+W in the editor never closes a browser tab.
    expect(press(editor.webContents, key('KeyW', { meta: true }))).toBe(true);
    expect(runCommand).toHaveBeenCalledWith('workbench.action.closeActiveEditor');
    expect(page.closed).toBe(false);
    // The last tab closing hides the browser.
    press(page, key('KeyW', { meta: true }));
    expect(lastBrowser(win).visible).toBe(false);
  });

  it('routes keys typed in the address bar as browser keys', () => {
    const { handle, tabs, win } = open('linux');
    handle.openInBrowser('localhost:3000');
    win.webContents.ipc.emit(CODE_MODE_SHELL_CHANNELS.browserChromeFocus, {}, true);
    expect(handle.pane()).toBe('browser');
    expect(press(win.webContents, key('KeyR', { control: true }))).toBe(true);
    expect(tabs()[0].webContents.reload).toHaveBeenCalled();
  });

  it('toggles from the shortcut in any pane', () => {
    const { win, tabs } = open();
    expect(press(win.webContents, key('KeyU', { meta: true, alt: true }))).toBe(true);
    expect(tabs()).toHaveLength(1);
    expect(lastBrowser(win).visible).toBe(true);
  });

  it('hides the browser when its last tab is closed by its own page', () => {
    const { handle, tabs, win } = open();
    handle.openInBrowser('localhost:3000');
    const page = tabs()[0].webContents;
    page.closed = true;
    page.emit('destroyed');
    expect(lastBrowser(win).visible).toBe(false);
    expect(win.children).not.toContain(tabs()[0]);
    // Showing it again starts a fresh tab.
    handle.toggleBrowser();
    expect(lastBrowser(win)).toMatchObject({
      visible: true,
      tabs: [expect.objectContaining({ id: 2 })],
    });
  });

  it('closes every tab when the workbench is disposed', () => {
    const { handle, tabs, win } = open();
    handle.openInBrowser('localhost:3000');
    handle.openInBrowser('example.com', { newTab: true });
    win.close();
    expect(tabs().every((t) => t.webContents.closed)).toBe(true);
    expect(handle.debugBrowser()).toBeNull();
    expect(handle.browserCapture()).toBeNull();
  });

  it('records each tab and shows and toggles recording from the toolbar', () => {
    const { handle, tabs, win } = open();
    handle.openInBrowser('localhost:3000');
    const dbg = tabs()[0].webContents.debugger;
    expect(dbg.attached).toBe(true);
    expect(dbg.sendCommand).toHaveBeenCalledWith('Runtime.enable', {});
    const capture = handle.browserCapture()!;
    expect(capture.attachState(1)?.state).toBe('recording');
    expect(lastBrowser(win).tabs[0]).toMatchObject({ capture: 'recording' });

    dbg.emit('message', {}, 'Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ type: 'string', value: 'boom' }],
    });
    expect(capture.query(1, 'console', { noMarkers: true })!.records).toEqual([
      expect.objectContaining({ level: 'error', text: 'boom' }),
    ]);

    command(win, { op: 'capture' });
    expect(dbg.attached).toBe(false);
    expect(lastBrowser(win).tabs[0]).toMatchObject({ capture: 'paused' });
    command(win, { op: 'capture' });
    expect(dbg.attached).toBe(true);
    expect(lastBrowser(win).tabs[0]).toMatchObject({ capture: 'recording' });

    // Closing the tab drops what it recorded.
    handle.debugBrowser()!.closeTab(1);
    expect(capture.attachState(1)).toBeNull();
  });

  it('opens the Problems drawer from the toolbar, under the page, and opens a frame in the editor', async () => {
    const openFile = vi.fn(async () => ({ ok: true as const }));
    const { handle, tabs, win } = open('darwin', { folder: '/work', openFile });
    handle.openInBrowser('localhost:3000');
    const page = tabs()[0];
    const height = () => (page.bounds as { height: number }).height;
    const before = height();
    const dbg = page.webContents.debugger;
    dbg.emit('message', {}, 'Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ type: 'string', value: 'boom' }],
      stackTrace: {
        callFrames: [{ functionName: 'go', url: 'about:blank', lineNumber: 0, columnNumber: 0 }],
      },
    });
    await new Promise((r) => setTimeout(r, 250));
    const closed = win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.problems) as {
      open: boolean;
      badge: number;
    };
    expect(closed).toMatchObject({ open: false, badge: 1 });

    command(win, { op: 'problems' });
    await new Promise((r) => setTimeout(r, 0));
    expect(height()).toBe(before - PROBLEMS_DRAWER_HEIGHT);
    const view = win.webContents.lastSent(CODE_MODE_SHELL_CHANNELS.problems) as {
      open: boolean;
      rows: Array<{ id: number; frame: { path: string | null } | null }>;
    };
    expect(view.open).toBe(true);
    expect(view.rows).toHaveLength(1);
    // about:blank is not a worktree file: nothing opens.
    command(win, { op: 'problemsOpen', id: view.rows[0].id });
    await new Promise((r) => setTimeout(r, 0));
    expect(openFile).not.toHaveBeenCalled();

    command(win, { op: 'problems' });
    await new Promise((r) => setTimeout(r, 0));
    expect(height()).toBe(before);
    expect(handle.browserFrames?.()).not.toBeNull();
  });

  it("covers the tab while an agent op holds it, keeps the page's focus on the cover, and Take over stops the op", async () => {
    const { handle, tabs, win } = open();
    handle.openInBrowser('localhost:3000');
    const tab = tabs()[0];
    const control = handle.browserControl()!;
    // A long wait holds the tab.
    const running = control.run(
      { op: 'wait', for: { kind: 'time', ms: 20_000 }, timeoutMs: 20_000 },
      1,
    );
    await new Promise((r) => setTimeout(r, 20));
    const cover = FakeView.all.find(
      (v) =>
        v.webContents.loads[0]?.startsWith('data:text/html') && !v.options.webPreferences.preload,
    );
    expect(cover).toBeDefined();
    expect(win.children.indexOf(cover!)).toBeGreaterThan(win.children.indexOf(tab));
    // The page takes focus (the window came back to the front): the cover takes it back.
    const before = cover!.webContents.focused;
    tab.webContents.focus();
    expect(cover!.webContents.focused).toBeGreaterThan(before);
    // Take over: the op stops at once and the cover goes.
    const e = { preventDefault: vi.fn() };
    cover!.webContents.emit('will-navigate', e, 'https://agenthub-take-over.invalid/');
    expect(e.preventDefault).toHaveBeenCalled();
    const r = await running;
    expect(r).toMatchObject({ ok: false, code: 'busy' });
    expect(control.tabControl(1).holding).toBe(false);
    expect(win.children).not.toContain(cover);
  });

  describe('credentials masking per site', () => {
    function withMasking(store = createMaskingStore(null)) {
      const menus: Array<{ items: MaskingMenuItem[]; pick: (a: MaskingAction) => void }> = [];
      const confirm = vi.fn(async (_win: unknown, _site: string) => true);
      const opened = open('darwin', {
        masking: store,
        maskingUi: {
          menu: (_win, items, pick) => menus.push({ items, pick }),
          confirm,
        },
      });
      const choose = async (label: string) => {
        command(opened.win, { op: 'masking', anchor: { x: 10, y: 40 } });
        const menu = menus.at(-1)!;
        const item = menu.items.find((i) => i.type === 'action' && i.label === label);
        if (!item || item.type !== 'action') throw new Error(`no menu item ${label}`);
        menu.pick(item.action);
        await new Promise((r) => setTimeout(r, 0));
      };
      return { ...opened, store, menus, confirm, choose };
    }

    function secretRequest(dbg: FakeWebContents['debugger'], url: string) {
      dbg.emit('message', {}, 'Network.requestWillBeSentExtraInfo', {
        requestId: 'r1',
        headers: { Authorization: 'Bearer real' },
      });
      dbg.emit('message', {}, 'Network.requestWillBeSent', {
        requestId: 'r1',
        loaderId: 'l1',
        documentURL: url,
        request: { url, method: 'GET', headers: {} },
        timestamp: 1,
        wallTime: 1,
        type: 'Fetch',
      });
    }

    const agentAuth = (handle: ReturnType<typeof open>['handle']) =>
      (handle.browserCapture()!.query(1, 'network', { noMarkers: true })!.records[0] as any)
        .requestHeaders.Authorization;

    it('is on by default, loopback included, and turned off for the tab site after confirming', async () => {
      const { handle, tabs, win, confirm, choose, store } = withMasking();
      handle.openInBrowser('localhost:3000');
      secretRequest(tabs()[0].webContents.debugger, 'http://localhost:3000/api');
      expect(agentAuth(handle)).not.toContain('real');
      expect((lastBrowser(win) as any).masking).toEqual({
        site: 'http://localhost:3000',
        masked: true,
        unmaskedSites: [],
      });

      await choose('Show credentials to the agent...');
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(confirm.mock.calls[0][1]).toBe('http://localhost:3000');
      expect(store.isMasked('http://localhost:3000')).toBe(false);
      expect(agentAuth(handle)).toBe('Bearer real');
      expect((lastBrowser(win) as any).masking).toMatchObject({ masked: false });
      expect((lastBrowser(win) as any).tabs[0]).toMatchObject({ unmasked: true });

      await choose('Hide credentials from the agent');
      expect(agentAuth(handle)).not.toContain('real');
      // The human view never changes.
      expect(
        (
          handle.browserCapture()!.query(1, 'network', { noMarkers: true }, 'human')!
            .records[0] as any
        ).requestHeaders.Authorization,
      ).toBe('Bearer real');
      // Turning it off again for the same site does not ask twice.
      await choose('Show credentials to the agent...');
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(agentAuth(handle)).toBe('Bearer real');
      await choose('Reset all');
      expect(agentAuth(handle)).not.toContain('real');
    });

    it('stays masked when the person cancels the confirmation', async () => {
      const { handle, tabs, confirm, choose, store } = withMasking();
      confirm.mockResolvedValueOnce(false);
      handle.openInBrowser('localhost:3000');
      secretRequest(tabs()[0].webContents.debugger, 'http://localhost:3000/api');
      await choose('Show credentials to the agent...');
      expect(store.unmaskedSites()).toEqual([]);
      expect(agentAuth(handle)).not.toContain('real');
    });

    it('applies a change made in one window to every other window at once', async () => {
      const store = createMaskingStore(null);
      const first = withMasking(store);
      first.handle.openInBrowser('localhost:3000');
      const second = withMasking(store);
      second.handle.openInBrowser('localhost:3000');
      secretRequest(second.tabs()[0].webContents.debugger, 'http://localhost:3000/api');
      await first.choose('Show credentials to the agent...');
      expect((lastBrowser(second.win) as any).masking).toMatchObject({ masked: false });
      expect(agentAuth(second.handle)).toBe('Bearer real');
      // A closed window stops listening.
      second.win.close();
      await store.mask('http://localhost:3000');
      expect((lastBrowser(first.win) as any).masking).toMatchObject({ masked: true });
    });

    it('lets the page ask only for the menu: a site or a value in the command changes nothing', async () => {
      const { handle, win, menus, store } = withMasking();
      handle.openInBrowser('localhost:3000');
      for (const payload of [
        { op: 'unmask', site: 'http://localhost:3000' },
        { op: 'setMasking', site: 'http://localhost:3000', masked: false },
        { op: 'masking', site: 'https://bank.example', masked: false },
      ]) {
        command(win, payload);
      }
      expect(store.unmaskedSites()).toEqual([]);
      // The menu offers the active tab's own site, as main computed it.
      expect(menus.at(-1)!.items).toContainEqual({
        type: 'action',
        label: 'Show credentials to the agent...',
        action: { op: 'unmask', site: 'http://localhost:3000' },
      });
    });
  });
});
