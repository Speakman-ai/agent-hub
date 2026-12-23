/**
 * One session's Code mode workbench: the shell page (code-mode-shell.html)
 * with its status area and the browser's toolbar, the editor view over the
 * status area, and the debug browser's tab views over the editor's Browser
 * tab. It fills the main window's hosted rectangle; the client's normal
 * session chat sits outside that rectangle.
 *
 * The editor is a WebContentsView in its own persistent partition, so
 * code-server's cookie and storage never mix with the Hub UI's; it is laid
 * over the status area once it has loaded. The debug browser (debug-browser.ts)
 * draws its tab strip and address bar in the shell page, and the active tab's
 * WebContentsView is laid over the area under them.
 *
 * The browser has no place of its own: the editor extension opens a Browser
 * editor tab, the editor page reports where that tab is
 * (code-view-editor-preload.cjs), and while it is on screen the shell page is
 * raised over the editor at that rectangle with the page view on top. With
 * the tab closed, in the background or under an editor menu, the browser is
 * hidden and its tabs are detached but keep running until the workbench is
 * disposed.
 */
import { View, WebContentsView, dialog, shell as electronShell } from 'electron';
import type { BrowserWindow, WebContents } from 'electron';
import type { CodeModeStatus } from './code-mode-sessions.js';
import {
  BROWSER_TAB_COMMANDS,
  SHOW_AGENT_CHANGES,
  type ComposerInsert,
  type EditorCommandId,
} from './code-mode-editor-protocol.js';
import {
  routeKey,
  type BrowserKeyAction,
  type CodeModePane,
  type CodeModeShellAction,
  type KeyInput,
} from './code-mode-shortcuts.js';
import {
  CODE_MODE_SHELL_CHANNELS,
  DIVIDER_WIDTH,
  browserTabRect,
  codeModeLayout,
  flowBarHeight,
  offsetLayout,
  type Rect,
} from './code-mode-layout.js';
import {
  DEBUG_BROWSER_WEB_PREFERENCES,
  createDebugBrowser,
  parseBrowserCommand,
  type BrowserState,
  type DebugBrowser,
  type TabView,
} from './debug-browser.js';
import {
  createCaptureRecorder,
  type CaptureRecorder,
  type CaptureWebContents,
} from './debug-browser-capture.js';
import {
  createFlowRecorder,
  parseFlowCommand,
  type FlowCommand,
  type FlowRecorder,
  type FlowRunSecrets,
} from './debug-browser-flows.js';
import { createBrowserControl, type BrowserControl } from './debug-browser-control.js';
import { createAgentOverlay, type OverlayView } from './debug-browser-overlay.js';
import { createBrowserDebugger, type BrowserDebugger } from './debug-browser-debugger.js';
import { createFrameMapper, type FrameMapper } from './debug-browser-frames.js';
import {
  createProblemsDrawer,
  parseProblemsCommand,
  runProblemsCommand,
} from './debug-browser-problems.js';
import {
  createMaskingStore,
  maskingMenuItems,
  unmaskWithConfirmation,
  type MaskingMenuItem,
  type MaskingStore,
} from './debug-browser-masking.js';
import { captureSiteOf } from '../shared/utils/devtoolsCapture.js';
import type { FlowSiteSealer } from './flow-site-seal.js';
import { routeCodeViewKey, type SessionView } from './code-view-shortcuts.js';
import { browserTabForLink, editorBaseOf, editorLinkTarget } from './code-mode-editor-links.js';
import { createAgentLiveView, type LiveView } from './agent-live-view.js';
import { palette, colors, layout as layoutTokens } from '../shared/designTokens.js';

/** Shell keys the surface handles itself; the rest go to `onAppShortcut`. */
export type WorkbenchShellAction = 'switchFocus' | 'togglePanel' | 'toggleBrowser' | 'closeWindow';

/** Options the hosted workbench receives from main. */
export interface WorkbenchOptions {
  sessionId: string;
  hostedShortcuts?: { allowed(): boolean; showView(view: SessionView): void };
  /** The app's own loopback ports, which the browser refuses to open. */
  internalPorts?: () => readonly number[];
  /**
   * Sites whose credentials the agent may see, shared by every workbench and
   * saved by main; without it the setting lives in this workbench's memory.
   */
  masking?: Pick<
    MaskingStore,
    'isMasked' | 'unmaskedSites' | 'needsConfirmation' | 'unmask' | 'mask' | 'resetAll' | 'onChange'
  >;
  /** Native UI for the credentials menu; without it the toolbar control does nothing. */
  maskingUi?: {
    /** Show `items` as a menu at `anchor` (window content coordinates); `pick` runs the chosen action. */
    menu(
      win: BrowserWindow,
      items: MaskingMenuItem[],
      pick: (action: Extract<MaskingMenuItem, { type: 'action' }>['action']) => void,
      anchor: { x: number; y: number } | null,
    ): void;
    /** Ask before the agent first sees `site`'s credentials. */
    confirm(win: BrowserWindow, site: string): Promise<boolean>;
  };
  /**
   * The session folder on this machine: flows recorded in the browser are
   * saved in it, and browser stack frames are mapped to its files.
   */
  folder?: string;
  /** Seals a recorded secret field to its site; without it stored secrets are never typed. */
  flowSealer?: FlowSiteSealer;
  /** The app's live Agent browser page for this session; null while the app's page is not up. */
  agentLiveViewUrl?: () => string | null;
  /** Fetch a tab's favicon through the browser partition, as a data URL. */
  loadFavicon?: (url: string) => Promise<string | null>;
  /** The agent emulates a location in a tab: the browser profile grants that tab geolocation meanwhile. */
  setGeolocationAllowed?: (webContentsId: number, allowed: boolean) => void;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Whether the editor extension is connected, so a routed key can reach it. */
  editorConnected?: () => boolean;
  /** Run an allowlisted editor command through the extension. */
  runCommand?: (command: EditorCommandId, opts?: { focus?: boolean }) => void;
  /** Keys that act on the app rather than this workbench (Cloud mode, Code mode, Quit). */
  onAppShortcut?: (action: Exclude<CodeModeShellAction, WorkbenchShellAction>) => void;
  /** Keyboard focus moved between the editor, the browser and the panel. */
  onPaneFocus?: () => void;
  /** Open a worktree file in this workbench's editor (the Problems drawer's frame links). */
  openFile?: (req: {
    path: string;
    line: number;
    column: number;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Put text on the system clipboard. */
  copyText?: (text: string) => void;
  log?: (message: string) => void;
}

/** Where the workbench is drawn. */
export interface WorkbenchSurface {
  /** Holds the editor, the browser tab views and the agent cover, above the shell page. */
  container: {
    addChildView(view: View, index?: number): void;
    removeChildView(view: View): void;
  };
  /** Index the editor view is added at: above the shell page, below everything else. */
  editorIndex: number;
  /** The shell page. */
  shell: WebContents;
  /**
   * Put the shell page over the editor at `rect` (the Browser tab), under the
   * browser's tab views; null puts it back under the editor, filling the area.
   */
  placeShell(rect: Rect | null): void;
  /** Size of the area the workbench fills, in window content coordinates. */
  size(): { width: number; height: number };
  /** Where the shell page's top left corner is in the window's content area. */
  origin(): { x: number; y: number };
  /** The workbench is in the window with a rectangle; false while another view is on screen. */
  onScreen?(): boolean;
  isDestroyed(): boolean;
  /** The window dialogs and menus attach to. */
  window(): BrowserWindow | null;
}

/** The main page's chat is outside native layout, but participates in focus cycling. */
export interface WorkbenchPanel {
  canFocus(): boolean;
  focus(): void;
  isFocused(): boolean;
}

export function openExternalHttp(url: string): void {
  if (/^https?:\/\//i.test(url)) void electronShell.openExternal(url);
}

export function createWorkbench(
  opts: WorkbenchOptions & {
    surface: WorkbenchSurface;
    editor: WebContentsView;
    panel: WorkbenchPanel;
    /** The Problems drawer's Ask agent: into the composer of this session's chat. */
    insertIntoComposer(insert: ComposerInsert): { ok: true } | { ok: false; message: string };
    /** The shell's toggle-panel key. */
    togglePanel(): void;
    /** The shell's close key. */
    close(): void;
  },
) {
  const { surface, editor, panel } = opts;
  const platform = opts.platform ?? process.platform;
  const log = opts.log ?? (() => {});
  const shellWc = surface.shell;
  const dead = () => surface.isDestroyed();

  let editorBase: string | null = null;
  let editorAttached = false;
  let lastStatus: CodeModeStatus = { state: 'resolving' };
  const retryListeners: Array<() => void> = [];
  // The pane with keyboard focus (null while the shell page has it).
  let pane: CodeModePane | null = null;
  let focusedNativeContents: { focus(): void; isDestroyed(): boolean } | null = null;
  let browserShown = false;
  // The browser's address bar or tab strip (in the shell page) has focus.
  let browserChromeFocused = false;
  let editorRectNow: Rect | null = null;
  // The Browser tab as the editor page last reported it (editor CSS pixels).
  let tabReport: { rect: unknown; covered: boolean } = { rect: null, covered: false };
  // Where the shell page is raised to, or null while it sits under the editor.
  let shellRaisedAt: Rect | null = null;
  // The browser was asked to open: it takes focus once its tab shows.
  let focusWhenShown = false;
  let disposed = false;
  // The Agent browser is the selected tab in the strip, over the debug pages.
  let liveSelected = false;
  // What the Browser tab already opened for in this agent turn. Once each: a
  // person who closes it or goes back to a file mid-turn is not pulled back.
  let revealed = { page: false, live: false };
  // The agent's first op opens the first page: show the tab once it exists.
  let revealOnTab = false;

  // The person's choice of sites shown unmasked; the recorder only reads it.
  const masking = opts.masking ?? createMaskingStore(null, { log });
  // Records each tab's console, errors and traffic for the agent's tools.
  const capture = createCaptureRecorder({ log, masking });
  // The agent's control ops; created once the browser exists.
  let control: BrowserControl | null = null;
  // The agent's JavaScript debugger; created once the browser exists.
  let browserDebugger: BrowserDebugger | null = null;
  // The person's flow recording; created once the browser exists.
  let flows: FlowRecorder | null = null;

  const browser = createDebugBrowser({
    captureStatus: (tabId) => {
      const state = capture.attachState(tabId)?.state;
      return state === 'recording' || state === 'paused' || state === 'detached' ? state : null;
    },
    controlStatus: (tabId) => {
      const c = control?.tabControl(tabId) ?? null;
      const d = browserDebugger?.tabStatus(tabId) ?? null;
      if (!c && !d) return null;
      return {
        badge: [c?.badge, d?.badge].filter(Boolean).join(' · ') || null,
        detail: [...(c?.detail ?? []), ...(d?.detail ?? [])],
        acting: c?.acting ?? false,
        holding: c?.holding ?? false,
        paused: d?.paused ?? null,
      };
    },
    createView: (adopt) => {
      const view = new WebContentsView({
        webPreferences: { ...DEBUG_BROWSER_WEB_PREFERENCES },
        ...(adopt ? { webContents: adopt as Electron.WebContents } : {}),
      });
      view.setBackgroundColor(palette.white);
      return view as unknown as TabView;
    },
    attach: (view) => {
      if (!dead()) surface.container.addChildView(view as unknown as WebContentsView);
    },
    detach: (view) => {
      if (!dead()) surface.container.removeChildView(view as unknown as WebContentsView);
    },
    internalPorts: () => opts.internalPorts?.() ?? [],
    ...(opts.loadFavicon ? { loadFavicon: opts.loadFavicon } : {}),
    onState: (state) => {
      // The last tab went (closed, or closed by its own page): close the Browser tab.
      if (state.tabs.length === 0 && live.isOpen()) selectLive(true);
      else if (browserShown && state.tabs.length === 0) toggleBrowser(false);
      sendBrowserState(state);
    },
    onFocus: () => {
      focusedNativeContents = browser.activeWebContents();
      browserChromeFocused = false;
      setPane('browser');
      // The page took focus while an agent op holds it (the window came back
      // to the front, a click before the cover went up): give it to the cover,
      // so the person's keys cannot reach the page.
      overlay.focus();
    },
    onKey: (event, input) => onKey('browser')(event, input as KeyInput),
    log,
  });

  const live = createAgentLiveView({
    // The app's own page in the app's own session: signed in as the person,
    // and out of reach of the debug browser's recorder and agent tools.
    createView: () => {
      const view = new WebContentsView({
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      view.setBackgroundColor(colors.canvas);
      return view as unknown as LiveView;
    },
    attach: (v) => {
      if (!dead()) surface.container.addChildView(v as unknown as WebContentsView);
    },
    detach: (v) => {
      if (!dead()) surface.container.removeChildView(v as unknown as WebContentsView);
    },
    url: () => opts.agentLiveViewUrl?.() ?? null,
    openExternal: openExternalHttp,
    onFocus: (contents) => {
      focusedNativeContents = contents;
      browserChromeFocused = false;
      setPane('browser');
    },
    onKey: (event, input) => onKey('browser')(event, input as KeyInput),
    log,
  });
  const liveOn = () => liveSelected && live.isOpen();

  browser.events.on('tab-created', ({ id }: { id: number }) => {
    if (revealOnTab) revealForAgent();
    const wc = browser.webContentsOf(id);
    if (!wc) return;
    try {
      capture.addTab(id, wc as unknown as CaptureWebContents);
    } catch (err) {
      // Recording is optional; the tab works without it.
      log(`[code-mode] recording tab ${id} failed: ${(err as Error)?.message ?? err}`);
    }
  });
  control = createBrowserControl({
    browser,
    capture,
    onChange: () => sendBrowserState(),
    ...(opts.setGeolocationAllowed ? { setGeolocationAllowed: opts.setGeolocationAllowed } : {}),
    log,
  });
  browserDebugger = createBrowserDebugger({
    capture,
    browser,
    onChange: () => sendBrowserState(),
    log,
  });
  // The person's Record button: their run-through saved as a flow the agent can rerun.
  const recorder = createFlowRecorder({
    capture,
    folder: () => opts.folder ?? null,
    ...(opts.flowSealer ? { sealer: opts.flowSealer } : {}),
    // The app shows the file chooser while recording, so the flow keeps each file's path.
    chooseFiles: async ({ multiple, defaultPath }) => {
      const win = surface.window();
      if (dead() || !win) return null;
      const r = await dialog.showOpenDialog(win, {
        ...(defaultPath ? { defaultPath } : {}),
        properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
      });
      return r.canceled ? null : r.filePaths;
    },
    agentHolds: (tabId) => {
      const c = control?.tabControl(tabId);
      return !!c && (c.acting || !!c.holding);
    },
    onChange: () => {
      // The flow bar shows or goes: the tab view moves under the toolbar.
      const extra = barHeight();
      if (extra !== lastFlowBar) {
        lastFlowBar = extra;
        layout();
      }
      sendBrowserState();
    },
    log,
  });
  flows = recorder;
  let lastFlowBar = 0;
  function barHeight() {
    return flowBarHeight(recorder.view());
  }
  browser.events.on(
    'tab-created',
    ({ id, openerId }: { id: number; openerId?: number | null }) =>
      void recorder.tabCreated(id, openerId ?? null),
  );
  browser.events.on('tab-closed', ({ id }: { id: number }) => recorder.tabClosed(id));
  // Recorded stack frames in worktree terms, for the agent's reads and the Problems drawer alike.
  const frames: FrameMapper = createFrameMapper({
    capture,
    worktree: () => opts.folder ?? null,
    tabUrl: (tabId) => browser.listTabs().find((t) => t.id === tabId)?.url ?? null,
    // A script rebuilt in place: the drawer's links may point at old lines.
    onScriptChanged: (tabId) => {
      if (tabId === browser.state().activeId) void problems.refresh();
    },
    log,
  });
  const problems = createProblemsDrawer({
    capture,
    frames,
    activeTab: () => browser.state().activeId,
    send: (view) => {
      if (!dead()) shellWc.send(CODE_MODE_SHELL_CHANNELS.problems, view);
    },
    onOpenChange: () => layout(),
    openFile: (req) =>
      opts.openFile
        ? opts.openFile(req)
        : Promise.resolve({ ok: false, error: 'The editor is not connected to Agent Hub.' }),
    copyText: (text) => opts.copyText?.(text),
    ask: (prompt) => opts.insertIntoComposer({ prompt }),
    log,
  });
  let problemsTab: number | null = null;
  // While an agent op holds the active tab, a cover with Take over sits on it.
  let browserContentBounds: Rect | null = null;
  const overlay = createAgentOverlay({
    createView: () => {
      const view = new WebContentsView({
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      view.setBackgroundColor('#00000000');
      return view as unknown as OverlayView;
    },
    attach: (v) => {
      if (!dead()) surface.container.addChildView(v as unknown as WebContentsView);
    },
    detach: (v) => {
      if (!dead()) surface.container.removeChildView(v as unknown as WebContentsView);
    },
    onTakeOver: () => {
      const id = browser.state().activeId;
      if (id !== null) control?.takeOver(id);
    },
    shouldFocus: () => pane === 'browser',
    refocus: () => {
      if (pane === 'browser') browser.focus();
    },
    log,
  });
  /** Every request to focus the page: the cover takes it while an agent op holds the tab. */
  function focusBrowserPage(): boolean {
    if (liveOn()) return live.focus();
    return overlay.focus() || browser.focus();
  }

  function syncOverlay() {
    if (dead()) return;
    const active = browser.state().activeId;
    const holding = active !== null && !!control?.tabControl(active).holding;
    overlay.update({
      holding,
      bounds: browserShown && browser.isShowingPage() ? browserContentBounds : null,
    });
  }

  browser.events.on('tab-closed', ({ id }: { id: number }) => {
    frames.tabClosed(id);
    problems.tabClosed(id);
    control?.tabClosed(id);
    browserDebugger?.tabClosed(id);
    capture.removeTab(id);
  });
  browser.events.on('tab-input', ({ id }: { id: number }) => control?.noteHumanInput(id));
  capture.onState(({ tabId }) => {
    // A detach or reattach loses what the flow recorder set up in the page.
    flows?.connectionChanged(tabId);
    control?.connectionChanged(tabId);
    browserDebugger?.connectionChanged(tabId);
    sendBrowserState();
  });

  const focusEdges = opts.hostedShortcuts
    ? Array.from({ length: 4 }, () => {
        const edge = new View();
        edge.setBackgroundColor(colors.accent);
        return edge;
      })
    : [];

  /** Where the Browser tab is on screen now, in workbench coordinates; null when hidden. */
  function tabRect(): Rect | null {
    if (tabReport.covered) return null;
    const { width, height } = surface.size();
    const zoom = editor.webContents.getZoomFactor?.() ?? 1;
    return browserTabRect(tabReport.rect, { x: 0, y: 0, width, height }, zoom);
  }
  const layout = () => {
    if (dead()) return;
    const { width, height } = surface.size();
    const rect = browserShown ? tabRect() : null;
    const bounds = codeModeLayout(
      { width, height },
      rect ? { rect, chromeExtra: lastFlowBar, problems: problems.isOpen() } : null,
    );
    editorRectNow = bounds.editor;
    editor.setBounds(bounds.editor);
    const raise = bounds.browser?.rect ?? null;
    if (JSON.stringify(raise) !== JSON.stringify(shellRaisedAt)) {
      shellRaisedAt = raise;
      surface.placeShell(raise);
    }
    browserContentBounds = liveOn() ? null : (bounds.browser?.content ?? null);
    browser.setBounds(browserContentBounds);
    // The Agent browser has its own address bar, so it fills everything under the tab strip.
    const strip = layoutTokens.tabStrip;
    const liveBounds =
      liveOn() && rect && rect.height > strip && (surface.onScreen?.() ?? true)
        ? { ...rect, y: rect.y + strip, height: rect.height - strip }
        : null;
    live.setBounds(liveBounds);
    browser.setVisible(browserShown);
    syncOverlay();
    const focusRect =
      pane === 'editor' ? bounds.editor : pane === 'browser' ? bounds.browser?.rect : null;
    const edges = focusRect
      ? [
          { x: focusRect.x, y: focusRect.y, width: focusRect.width, height: 2 },
          {
            x: focusRect.x,
            y: focusRect.y + focusRect.height - 2,
            width: focusRect.width,
            height: 2,
          },
          { x: focusRect.x, y: focusRect.y, width: 2, height: focusRect.height },
          {
            x: focusRect.x + focusRect.width - 2,
            y: focusRect.y,
            width: 2,
            height: focusRect.height,
          },
        ]
      : [];
    focusEdges.forEach((edge, i) => {
      surface.container.addChildView(edge);
      edge.setVisible(!!focusRect);
      if (edges[i]) edge.setBounds(edges[i]);
    });
    // The shell page is drawn at the Browser tab while raised: its layout is relative to it.
    const shellLayout = shellRaisedAt ? offsetLayout(bounds, shellRaisedAt) : bounds;
    shellWc.send(CODE_MODE_SHELL_CHANNELS.layout, {
      divider: DIVIDER_WIDTH,
      focused: pane === 'panel' ? null : pane,
      editor: shellLayout.editor,
      browser: shellLayout.browser,
    });
  };
  function sendBrowserState(state: BrowserState = browser.state()) {
    if (dead()) return;
    syncOverlay();
    // Another tab came to the front: the drawer and its count follow it.
    if (state.activeId !== problemsTab) {
      problemsTab = state.activeId;
      void problems.refresh();
    }
    const active = state.tabs.find((t) => t.id === state.activeId);
    const site = active ? captureSiteOf(active.url) || null : null;
    shellWc.send(CODE_MODE_SHELL_CHANNELS.browser, {
      ...state,
      // A tab whose site the person unmasked is marked in the strip too.
      tabs: state.tabs.map((t) => {
        const s = captureSiteOf(t.url);
        return { ...t, unmasked: !!s && !masking.isMasked(s) };
      }),
      masking: {
        site,
        masked: site ? masking.isMasked(site) : true,
        unmaskedSites: masking.unmaskedSites(),
      },
      flow: flows?.view() ?? null,
      visible: browserShown,
      agentView: live.isOpen() ? { selected: liveSelected } : null,
    });
  }
  const stopMaskingWatch = masking.onChange(() => sendBrowserState());

  /** The credentials menu: every change to the setting is the person's, made here in main. */
  function showMaskingMenu(anchor: { x: number; y: number } | null) {
    const ui = opts.maskingUi;
    const win = surface.window();
    if (!ui || !win || dead()) return;
    const state = browser.state();
    const active = state.tabs.find((t) => t.id === state.activeId);
    const site = active ? captureSiteOf(active.url) || null : null;
    // The shell page may sit inside the window, and over the Browser tab; the
    // menu is placed in window coordinates.
    const origin = surface.origin();
    const at = { x: origin.x + (shellRaisedAt?.x ?? 0), y: origin.y + (shellRaisedAt?.y ?? 0) };
    ui.menu(
      win,
      maskingMenuItems(site, masking),
      (action) => {
        const done = (p: Promise<unknown>) =>
          p.catch((err: unknown) => {
            log(`[code-mode] changing masking failed: ${(err as Error)?.message ?? err}`);
          });
        if (action.op === 'unmask') {
          void done(unmaskWithConfirmation(masking, action.site, (s) => ui.confirm(win, s)));
        } else if (action.op === 'mask') void done(masking.mask(action.site));
        else void done(masking.resetAll());
      },
      anchor ? { x: anchor.x + at.x, y: anchor.y + at.y } : null,
    );
  }
  const sendStatus = () => {
    if (!dead()) shellWc.send(CODE_MODE_SHELL_CHANNELS.status, lastStatus);
  };

  function setPane(next: CodeModePane | null) {
    if (pane === next) return;
    pane = next;
    layout();
    opts.onPaneFocus?.();
  }

  /** Focus the browser's address bar in the shell page. */
  function focusBrowserAddress() {
    if (dead()) return;
    browserChromeFocused = true;
    shellWc.focus();
    setPane('browser');
    shellWc.send(CODE_MODE_SHELL_CHANNELS.browserFocusAddress);
  }

  /** Give keyboard focus to `target`; false when that pane cannot take it now. */
  function focusPane(target: CodeModePane): boolean {
    if (dead()) return false;
    if (target === 'editor') {
      if (!editorAttached) return false;
      editor.webContents.focus();
      return true;
    }
    if (target === 'browser') {
      if (!browserShown) return false;
      // An empty tab or a stopped page has nothing to focus but the address bar.
      if (!focusBrowserPage()) focusBrowserAddress();
      return true;
    }
    if (!panel.canFocus()) return false;
    panel.focus();
    return true;
  }

  /** One key cycles focus through editor, browser and panel; the shell page takes it when none can. */
  function switchFocus() {
    if (dead()) return;
    const order: CodeModePane[] = ['editor', 'browser', 'panel'];
    const from = order.indexOf(pane ?? 'editor');
    for (let step = 1; step < order.length; step++) {
      if (focusPane(order[(from + step) % order.length])) return;
    }
    shellWc.focus();
  }

  /** Open or bring forward the editor's Browser tab, or close it. */
  function toggleBrowser(show = !browserShown, focus = true) {
    if (dead()) return;
    if (show) {
      if (browser.listTabs().length === 0 && !liveOn()) browser.newTab();
      if (browserShown) {
        if (focus) focusPane('browser');
        return;
      }
      focusWhenShown = focus;
      // An automatic open must leave the keyboard where the person has it,
      // so neither main nor the extension may move focus to the editor.
      if (focus) opts.runCommand?.(BROWSER_TAB_COMMANDS.show);
      else opts.runCommand?.(BROWSER_TAB_COMMANDS.showInBackground, { focus: false });
    } else {
      focusWhenShown = false;
      opts.runCommand?.(BROWSER_TAB_COMMANDS.close);
    }
  }

  function selectLive(selected: boolean) {
    if (liveSelected === selected) return;
    liveSelected = selected;
    layout();
    sendBrowserState();
  }

  /** The person closed the Agent browser's tab in the strip. */
  function closeLive() {
    const focused = liveOn() && pane === 'browser';
    live.close();
    liveSelected = false;
    layout();
    sendBrowserState();
    if (browser.listTabs().length === 0) toggleBrowser(false);
    else if (focused) focusPane('browser');
  }

  const canReveal = () => editorAttached && (opts.editorConnected?.() ?? false);

  /**
   * The agent is about to act on a debug browser page: bring the Browser tab
   * forward on the page it acts on (`tabId`; the selected one when null), so
   * the person sees it happen, without moving their keyboard.
   */
  function revealForAgent(tabId: number | null = null) {
    if (dead() || revealed.page || !canReveal()) return;
    if (browser.listTabs().length === 0) {
      revealOnTab = true;
      return;
    }
    revealOnTab = false;
    revealed.page = true;
    selectLive(false);
    if (tabId !== null && tabId !== browser.state().activeId) browser.activate(tabId);
    if (!browserShown) toggleBrowser(true, false);
  }

  /**
   * Show the Agent browser. `auto` is the agent starting to use it, at most
   * once a turn; otherwise the person asked, or a sign-in waits for them.
   */
  function showAgentBrowser(auto: boolean): { ok: true } | { ok: false; message: string } {
    if (dead()) return { ok: false, message: 'The Code mode workbench is closed.' };
    if (auto && revealed.live) return { ok: true };
    if (!canReveal()) return { ok: false, message: 'The editor is not connected to Agent Hub.' };
    if (!opts.agentLiveViewUrl?.()) {
      return { ok: false, message: 'The Agent browser cannot be shown here.' };
    }
    revealed.live = true;
    live.open();
    liveSelected = true;
    layout();
    sendBrowserState();
    if (!browserShown) toggleBrowser(true, false);
    return { ok: true };
  }

  /** The editor page reported the Browser tab moved, hid, showed or was covered. */
  function onTabReport(report: { rect: unknown; covered: boolean }) {
    if (dead()) return;
    tabReport = report;
    const wasShown = browserShown;
    browserShown = tabRect() !== null;
    if (browserShown && browser.listTabs().length === 0 && !liveOn()) browser.newTab();
    layout();
    if (browserShown !== wasShown) sendBrowserState();
    if (browserShown && !wasShown && focusWhenShown) {
      focusWhenShown = false;
      focusPane('browser');
    } else if (!browserShown && wasShown && !report.covered) {
      // The tab closed or went to the back: keys go back to the editor.
      if (pane === 'browser' || browserChromeFocused) {
        browserChromeFocused = false;
        if (!focusPane('editor') && !focusPane('panel')) shellWc.focus();
      }
    }
  }
  editor.webContents.ipc.on('code-view:browser-tab', (event, raw: unknown) => {
    if (event.senderFrame !== editor.webContents.mainFrame) return;
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    onTabReport({ rect: r.rect ?? null, covered: r.covered === true });
  });

  /** Next or previous tab in the strip: the Agent browser sits before the pages. */
  function cycleTabs(step: 1 | -1) {
    const ids = browser.listTabs().map((t) => t.id);
    const strip: Array<number | null> = live.isOpen() ? [null, ...ids] : ids;
    if (strip.length < 2) return;
    const from = strip.indexOf(liveOn() ? null : browser.state().activeId);
    const next = strip[(from + step + strip.length) % strip.length];
    selectLive(next === null);
    if (next !== null) browser.activate(next);
    focusPane('browser');
  }

  function runBrowserKey(action: BrowserKeyAction) {
    if (liveOn()) {
      if (action === 'closeTab') return closeLive();
      if (action === 'reload') return live.reload();
      // Page actions have no page to act on.
      if (action !== 'newTab' && action !== 'nextTab' && action !== 'previousTab') return;
      if (action === 'newTab') selectLive(false);
    }
    switch (action) {
      case 'newTab':
        if (browser.newTab() !== null) focusBrowserAddress();
        break;
      case 'closeTab': {
        const active = browser.state().activeId;
        if (active !== null) browser.closeTab(active);
        if (browser.listTabs().length === 0 && !live.isOpen()) toggleBrowser(false);
        else focusPane('browser');
        break;
      }
      case 'reload':
        browser.reload();
        break;
      case 'back':
        browser.back();
        break;
      case 'forward':
        browser.forward();
        break;
      case 'focusAddress':
        focusBrowserAddress();
        break;
      case 'devtools':
        browser.openDevTools();
        break;
      case 'nextTab':
      case 'previousTab':
        cycleTabs(action === 'nextTab' ? 1 : -1);
        break;
    }
  }

  function runShell(action: CodeModeShellAction) {
    if (action === 'switchFocus') switchFocus();
    else if (action === 'togglePanel') opts.togglePanel();
    else if (action === 'toggleBrowser') toggleBrowser();
    else if (action === 'closeWindow') opts.close();
    else opts.onAppShortcut?.(action);
  }

  // Every key in the workbench passes here before its page or the menu sees it.
  const onKey = (keyPane: CodeModePane) => (event: { preventDefault(): void }, input: KeyInput) => {
    const keyOptions = {
      platform,
      pane: keyPane,
      editorConnected: editorAttached && (opts.editorConnected?.() ?? false),
    };
    const route = opts.hostedShortcuts
      ? routeCodeViewKey(input, {
          ...keyOptions,
          active: true,
          blocked: !opts.hostedShortcuts.allowed(),
        })
      : routeKey(input, keyOptions);
    if (route.action === 'pass') return;
    event.preventDefault();
    if (route.action === 'consume') return;
    if (route.action === 'view') opts.hostedShortcuts?.showView(route.view);
    else if (route.action === 'route') {
      if (opts.hostedShortcuts) focusPane('editor');
      opts.runCommand?.(route.command);
    } else if (route.action === 'browser') runBrowserKey(route.browser);
    else runShell(route.shell);
  };
  editor.webContents.on('before-input-event', onKey('editor'));
  // The shell page stands in for the editor while it is not up, and for the
  // browser while its address bar has focus.
  shellWc.on('before-input-event', (event, input) =>
    onKey(browserChromeFocused ? 'browser' : 'editor')(event, input),
  );
  editor.webContents.on('focus', () => {
    focusedNativeContents = editor.webContents;
    browserChromeFocused = false;
    setPane('editor');
  });
  shellWc.on('focus', () => {
    focusedNativeContents = shellWc;
    setPane(browserChromeFocused ? 'browser' : null);
  });

  shellWc.on('did-finish-load', () => {
    layout();
    sendStatus();
    sendBrowserState();
  });
  shellWc.setWindowOpenHandler(({ url }) => {
    openExternalHttp(url);
    return { action: 'deny' };
  });
  shellWc.on('will-navigate', (e) => e.preventDefault());

  shellWc.ipc.on(CODE_MODE_SHELL_CHANNELS.retry, () => {
    for (const l of retryListeners) l();
  });
  shellWc.ipc.on(CODE_MODE_SHELL_CHANNELS.browserChromeFocus, (_e, focused: unknown) => {
    browserChromeFocused = focused === true;
    if (browserChromeFocused) setPane('browser');
  });
  shellWc.ipc.on(CODE_MODE_SHELL_CHANNELS.browserCommand, (_e, raw: unknown) => {
    if (dead()) return;
    const flowCommand = parseFlowCommand(raw);
    if (flowCommand) {
      runFlowCommand(flowCommand);
      return;
    }
    const drawerCommand = parseProblemsCommand(raw);
    if (drawerCommand) {
      void runProblemsCommand(problems, drawerCommand).catch((err: unknown) => {
        log(`[code-mode] problems drawer: ${(err as Error)?.message ?? err}`);
      });
      return;
    }
    const command = parseBrowserCommand(raw);
    if (!command) return;
    if (
      command.op === 'navigate' ||
      command.op === 'back' ||
      command.op === 'forward' ||
      command.op === 'reload'
    ) {
      recorder.noteTypedNavigation();
    }
    switch (command.op) {
      case 'newTab':
        runBrowserKey('newTab');
        break;
      case 'closeTab':
        browser.closeTab(command.tabId);
        break;
      case 'activate':
        selectLive(false);
        browser.activate(command.tabId);
        break;
      case 'agentView':
        if (!live.isOpen()) break;
        selectLive(true);
        live.focus();
        break;
      case 'closeAgentView':
        closeLive();
        break;
      case 'navigate':
        if (browser.open(command.url).ok) focusBrowserPage();
        break;
      case 'back':
      case 'forward':
      case 'reload':
      case 'devtools':
        runBrowserKey(command.op);
        break;
      case 'stop':
        browser.stop();
        break;
      case 'capture': {
        // The person pauses or resumes recording of the active tab.
        const active = browser.state().activeId;
        if (active === null) break;
        if (capture.attachState(active)?.state === 'paused') capture.resume(active);
        else capture.pause(active);
        break;
      }
      case 'masking':
        showMaskingMenu(command.anchor);
        break;
      case 'resetControl':
        // The person's Reset wins; the agent reads that it happened.
        void control?.resetByHuman(command.tabId).catch((err: unknown) => {
          log(`[code-mode] reset failed: ${(err as Error)?.message ?? err}`);
        });
        void browserDebugger?.resetByHuman(command.tabId).catch((err: unknown) => {
          log(`[code-mode] debugger reset failed: ${(err as Error)?.message ?? err}`);
        });
        break;
      case 'resumeDebugger':
        // The person's Resume wins over the agent's pause.
        void browserDebugger?.resumeByHuman(command.tabId).catch((err: unknown) => {
          log(`[code-mode] resume failed: ${(err as Error)?.message ?? err}`);
        });
        break;
      case 'hide':
        toggleBrowser(false);
        break;
    }
  });

  function runFlowCommand(command: FlowCommand) {
    const fail = (err: unknown) =>
      log(`[code-mode] flow ${command.op} failed: ${(err as Error)?.message ?? err}`);
    switch (command.op) {
      case 'flowRecord': {
        const state = browser.state();
        const active = state.tabs.find((t) => t.id === state.activeId) ?? null;
        void recorder.toggle(active ? { id: active.id, url: active.url } : null).catch(fail);
        break;
      }
      case 'flowSave':
        void recorder.save(command.name).catch(fail);
        break;
      case 'flowDiscard':
        recorder.discard();
        break;
      case 'flowDeleteStep':
        recorder.deleteStep(command.index);
        break;
      case 'flowPlaceholder':
        recorder.toPlaceholder(command.index);
        break;
      case 'flowPromptAnswer':
        recorder.secrets.answer(command.values);
        break;
      case 'flowPromptCancel':
        recorder.secrets.answer(null);
        break;
    }
  }

  // Links out of the editor open in the Browser tab; the view stays on
  // code-server. A forwarded port (its Open in Browser button, or the
  // auto-forward open) loads the dev server on loopback without taking the
  // keyboard from the terminal. Another address the tab refuses goes to the
  // system browser; a refused port (the app's own server) is left alone.
  function openEditorLink(url: string): boolean {
    const target = editorLinkTarget(url, editorBase);
    if (target.kind === 'stay') return false;
    if (target.kind === 'ignore' || dead()) return true;
    const focus = target.port === null;
    if (focus) selectLive(false);
    const choice = browserTabForLink(browser.listTabs(), browser.state().activeId, target.url);
    let opened: { ok: true } | { ok: false; message: string };
    if ('reuse' in choice) {
      browser.activate(choice.reuse);
      opened = browser.navigateTab(choice.reuse, target.url);
    } else {
      opened = browser.open(target.url, { newTab: choice.newTab });
    }
    if (!opened.ok) {
      log(`[code-mode] editor link not opened in the browser: ${opened.message}`);
      if (target.port === null) openExternalHttp(target.url);
      return true;
    }
    if (!browserShown) toggleBrowser(true, focus);
    if (focus) focusBrowserPage();
    return true;
  }
  editor.webContents.setWindowOpenHandler(({ url }) => {
    openEditorLink(url);
    return { action: 'deny' };
  });
  editor.webContents.on('will-navigate', (e, url) => {
    if (editorLinkTarget(url, editorBase).kind === 'stay') return;
    e.preventDefault();
    openEditorLink(url);
  });
  editor.webContents.on('render-process-gone', (_e, details) => {
    if (dead()) return;
    detachEditor();
    lastStatus = {
      state: 'error',
      message: `The editor stopped (${details.reason}).`,
    };
    sendStatus();
  });

  function detachEditor() {
    if (!editorAttached) return;
    editorAttached = false;
    tabReport = { rect: null, covered: false };
    if (!dead()) surface.container.removeChildView(editor);
    if (browserShown) {
      browserShown = false;
      layout();
      sendBrowserState();
    }
  }

  /** The surface went away: stop everything the workbench started. */
  function dispose() {
    if (disposed) return;
    disposed = true;
    control?.dispose();
    browserDebugger?.dispose();
    recorder.dispose();
    problems.dispose();
    frames.dispose();
    overlay.dispose();
    live.dispose();
    browser.dispose();
    capture.dispose();
    stopMaskingWatch();
    if (!editor.webContents.isDestroyed()) editor.webContents.close();
  }

  return {
    layout,
    switchFocus,
    focusedNativeContents: () => focusedNativeContents,
    setPane,
    onKey,
    dispose,
    clearChromeFocus() {
      browserChromeFocused = false;
    },
    pane: () => pane,
    onRetry: (listener: () => void) => retryListeners.push(listener),
    showStatus(status: CodeModeStatus) {
      lastStatus = status;
      if (status.state !== 'ready') detachEditor();
      sendStatus();
    },
    async setCookie(origin: string, cookie: { name: string; value: string }) {
      await editor.webContents.session.cookies.set({
        url: `${origin}/`,
        name: cookie.name,
        value: cookie.value,
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
      });
    },
    async loadEditor(url: string) {
      editorBase = editorBaseOf(url);
      await editor.webContents.loadURL(url);
      if (dead()) return;
      if (!editorAttached) {
        // Below the panel and the browser, so a narrow area never paints the editor over them.
        surface.container.addChildView(editor, surface.editorIndex);
        editorAttached = true;
      }
      editor.setVisible(true);
      layout();
      editor.webContents.focus();
    },
    toggleBrowser: (show?: boolean) => toggleBrowser(show),
    revealForAgent,
    showAgentBrowser,
    /** A new agent turn may bring the Browser tab forward again. */
    agentTurnStarted() {
      revealed = { page: false, live: false };
      revealOnTab = false;
    },
    /** Reveal the editor's Agent changes view. */
    showChanges() {
      if (dead()) return;
      focusPane('editor');
      opts.runCommand?.(SHOW_AGENT_CHANGES);
    },
    openInBrowser(
      url: string,
      openOpts?: { newTab?: boolean; focus?: boolean },
    ): { ok: true } | { ok: false; message: string } {
      if (dead()) return { ok: false, message: 'The Code mode workbench is closed.' };
      const opened = browser.open(url, { newTab: openOpts?.newTab });
      // An automatic open (the dev preview coming up) shows the tab but leaves
      // the keyboard where the person has it.
      const focus = openOpts?.focus !== false;
      // An automatic open does not take the screen from the Agent browser.
      if (focus) selectLive(false);
      if (!browserShown) toggleBrowser(true, focus);
      if (opened.ok && focus) focusBrowserPage();
      return opened.ok ? { ok: true } : opened;
    },
    debugBrowser: (): DebugBrowser | null => (dead() ? null : browser),
    browserCapture: (): CaptureRecorder | null => (dead() ? null : capture),
    browserControl: (): BrowserControl | null => (dead() ? null : control),
    browserDebugger: (): BrowserDebugger | null => (dead() ? null : browserDebugger),
    flowSecrets: (): FlowRunSecrets | null => (dead() ? null : recorder.secrets),
    browserFrames: (): FrameMapper | null => (dead() ? null : frames),
    /** Give the editor keyboard focus when it is up. */
    focusEditorView() {
      if (!dead() && editorAttached) editor.webContents.focus();
    },
    /** What is on screen in the workbench, as images in workbench coordinates. */
    async snapshot(): Promise<Array<Rect & { dataUrl: string }>> {
      if (dead()) return [];
      const { width, height } = surface.size();
      type Part = { rect: Rect; wc: { capturePage(): Promise<Electron.NativeImage> } };
      const shellPart: Part = { rect: shellRaisedAt ?? { x: 0, y: 0, width, height }, wc: shellWc };
      // Painted in stacking order: the raised shell page sits over the editor.
      const parts: Part[] = shellRaisedAt ? [] : [shellPart];
      if (editorAttached && editorRectNow) {
        parts.push({ rect: editorRectNow, wc: editor.webContents });
      }
      if (shellRaisedAt) parts.push(shellPart);
      const active = browser.activeWebContents() as unknown as {
        capturePage?(): Promise<Electron.NativeImage>;
      } | null;
      if (browserShown && browserContentBounds && active?.capturePage) {
        parts.push({
          rect: browserContentBounds,
          wc: active as { capturePage(): Promise<Electron.NativeImage> },
        });
      }
      const liveContents = live.shownContents() as unknown as Part['wc'] | null;
      if (liveContents && shellRaisedAt) {
        const strip = layoutTokens.tabStrip;
        parts.push({
          rect: {
            ...shellRaisedAt,
            y: shellRaisedAt.y + strip,
            height: shellRaisedAt.height - strip,
          },
          wc: liveContents,
        });
      }
      const out: Array<Rect & { dataUrl: string }> = [];
      for (const part of parts) {
        try {
          const image = await part.wc.capturePage();
          out.push({ ...part.rect, dataUrl: image.toDataURL() });
        } catch (err) {
          log(`[code-mode] capturing the workbench failed: ${(err as Error)?.message ?? err}`);
        }
      }
      return out;
    },
  };
}

export type Workbench = ReturnType<typeof createWorkbench>;
