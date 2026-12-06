/**
 * One session's Code mode workbench: the shell page (code-mode-shell.html)
 * with its status area, dividers and the browser pane's toolbar, the editor
 * view over the status area, and the debug browser's tab views beside or
 * below it. It fills a surface: a whole Code mode window (code-mode-window.ts,
 * which adds the Agent Hub panel column), or a rectangle of the main window
 * (code-view-workbench.ts, where the page's own chat sits outside the
 * workbench and the layout has no panel column).
 *
 * The editor is a WebContentsView in its own persistent partition, so
 * code-server's cookie and storage never mix with the Hub UI's; it is laid
 * over the status area once it has loaded. The debug browser (debug-browser.ts)
 * draws its tab strip and address bar in the shell page, and the active tab's
 * WebContentsView is laid over the area under them. Hidden, it takes no room
 * and its tabs are detached but keep running until the workbench is disposed.
 *
 * A WebContentsView sits above the page and takes the mouse, so while a
 * divider is dragged the views are hidden and the page tracks the pointer;
 * the final size is saved under userData.
 */
import { View, WebContentsView, dialog, shell as electronShell } from 'electron';
import type { BrowserWindow, WebContents } from 'electron';
import type { CodeModeStatus } from './code-mode-windows.js';
import type { ComposerInsert, EditorCommandId } from './code-mode-editor-protocol.js';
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
  clampBrowserSplitSize,
  codeModeLayout,
  flowBarHeight,
  memoryBrowserSplit,
  type BrowserLayout,
  type BrowserSplitStore,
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
import { createNativeDivider, type DividerPlacement } from './code-mode-divider.js';
import { palette, colors } from '../shared/designTokens.js';

/** Shell keys the surface handles itself; the rest go to `onAppShortcut`. */
export type WorkbenchShellAction = 'switchFocus' | 'togglePanel' | 'toggleBrowser' | 'closeWindow';

/** Options both surfaces pass through from main. */
export interface WorkbenchOptions {
  sessionId: string;
  hostedShortcuts?: { allowed(): boolean; showView(view: SessionView): void };
  /** The browser split; without it the split lives in memory only. */
  browserSplit?: Pick<BrowserSplitStore, 'get' | 'setSize' | 'setOrientation'>;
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
  /** Fetch a tab's favicon through the browser partition, as a data URL. */
  loadFavicon?: (url: string) => Promise<string | null>;
  /** The agent emulates a location in a tab: the browser profile grants that tab geolocation meanwhile. */
  setGeolocationAllowed?: (webContentsId: number, allowed: boolean) => void;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Whether the editor extension is connected, so a routed key can reach it. */
  editorConnected?: () => boolean;
  /** Run an allowlisted editor command through the extension. */
  runCommand?: (command: EditorCommandId) => void;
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
  /** Size of the area the workbench fills, in window content coordinates. */
  size(): { width: number; height: number };
  /** Where the shell page's top left corner is in the window's content area. */
  origin(): { x: number; y: number };
  isDestroyed(): boolean;
  /** The window dialogs and menus attach to. */
  window(): BrowserWindow | null;
}

/**
 * The Agent Hub panel beside the editor. A Code mode window has a panel column;
 * in the main window the page's own chat stands in for it outside the layout.
 */
export interface WorkbenchPanel {
  /** Whether the layout gives the panel a column at the right edge. */
  hasColumn: boolean;
  resize?(width: number): void;
  /** The panel column's width for a content area `contentWidth` wide. */
  width(contentWidth: number): number;
  /** Place the panel column, or take it away (null); hidden while a divider drags. */
  sync(bounds: Rect | null, dragging: boolean): void;
  /** Hide or show it while a divider drags. */
  setDragging(dragging: boolean): void;
  canFocus(): boolean;
  focus(): void;
  isFocused(): boolean;
}

function sameOrigin(url: string, origin: string | null): boolean {
  if (!origin) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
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

  let editorOrigin: string | null = null;
  let editorAttached = false;
  let collapsed = false;
  let dragging = false;
  let lastStatus: CodeModeStatus = { state: 'resolving' };
  const retryListeners: Array<() => void> = [];
  // The pane with keyboard focus (null while the shell page has it), and the
  // last one that had it, which gets focus back after a dialog.
  let pane: CodeModePane | null = null;
  let lastPane: CodeModePane = 'editor';
  let focusedNativeContents: { focus(): void; isDestroyed(): boolean } | null = null;
  let browserShown = false;
  // The browser's address bar or tab strip (in the shell page) has focus.
  let browserChromeFocused = false;
  let browserLayout: BrowserLayout | null = null;
  let editorRectNow: Rect | null = null;
  const browserSplit = opts.browserSplit ?? memoryBrowserSplit();
  let disposed = false;
  let browserDivider: ReturnType<typeof createNativeDivider> | null = null;
  let panelDivider: ReturnType<typeof createNativeDivider> | null = null;
  const raiseDividers = () => {
    browserDivider?.raise();
    panelDivider?.raise();
  };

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
      if (!dead()) {
        surface.container.addChildView(view as unknown as WebContentsView);
        raiseDividers();
      }
    },
    detach: (view) => {
      if (!dead()) surface.container.removeChildView(view as unknown as WebContentsView);
    },
    internalPorts: () => opts.internalPorts?.() ?? [],
    ...(opts.loadFavicon ? { loadFavicon: opts.loadFavicon } : {}),
    onState: (state) => {
      // The last tab went (closed, or closed by its own page): hide the browser.
      if (browserShown && state.tabs.length === 0) toggleBrowser(false);
      else sendBrowserState(state);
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

  browser.events.on('tab-created', ({ id }: { id: number }) => {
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
      if (!dead()) {
        surface.container.addChildView(v as unknown as WebContentsView);
        raiseDividers();
      }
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

  const panelWidth = () => panel.width(surface.size().width);
  const focusEdges = opts.hostedShortcuts
    ? Array.from({ length: 4 }, () => {
        const edge = new View();
        edge.setBackgroundColor(colors.accent);
        return edge;
      })
    : [];

  browserDivider = createNativeDivider({
    container: surface.container,
    start: startDrag,
    log,
    end: (size, restoreFocus) => {
      if (size !== null) saveBrowserSize(size);
      endDrag();
      if (restoreFocus) restorePaneFocus();
    },
  });
  panelDivider = createNativeDivider({
    container: surface.container,
    start: startDrag,
    log,
    end: (size, restoreFocus) => {
      if (size !== null) panel.resize?.(size);
      endDrag();
      if (restoreFocus) restorePaneFocus();
    },
  });

  const layout = () => {
    if (dead()) return;
    const { width, height } = surface.size();
    const split = browserShown
      ? {
          visible: true,
          ...browserSplit.get(),
          chromeExtra: lastFlowBar,
          problems: problems.isOpen(),
        }
      : null;
    const noPanel = !panel.hasColumn || collapsed;
    const bounds = codeModeLayout({ width, height }, panelWidth(), noPanel, split);
    browserLayout = bounds.browser;
    editorRectNow = bounds.editor;
    editor.setBounds(bounds.editor);
    panel.sync(bounds.panel, dragging);
    browser.setBounds(bounds.browser?.content ?? null);
    browserContentBounds = bounds.browser?.content ?? null;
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
      edge.setVisible(!!focusRect && !dragging);
      if (edges[i]) edge.setBounds(edges[i]);
    });
    const placement = (rect: Rect, axis: 'x' | 'y', size: number): DividerPlacement => ({
      rect,
      axis,
      size,
      surface: { width, height },
    });
    browserDivider?.update(
      bounds.browser
        ? placement(
            bounds.browser.divider,
            bounds.browser.orientation === 'side' ? 'x' : 'y',
            bounds.browser.orientation === 'side'
              ? bounds.browser.rect.width
              : bounds.browser.rect.height,
          )
        : null,
    );
    panelDivider?.update(
      bounds.panelDivider && bounds.panel && panel.resize
        ? placement(bounds.panelDivider, 'x', bounds.panel.width)
        : null,
    );
    shellWc.send(CODE_MODE_SHELL_CHANNELS.layout, {
      panelWidth: panelWidth(),
      divider: DIVIDER_WIDTH,
      collapsed: noPanel,
      focused: noPanel && pane === 'panel' ? null : pane,
      editor: bounds.editor,
      panel: bounds.panel,
      panelDivider: bounds.panelDivider,
      browser: bounds.browser,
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
    // The shell page may sit inside the window; the menu is placed in window coordinates.
    const at = surface.origin();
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
    if (next) lastPane = next;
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
    if (panel.hasColumn && collapsed) {
      collapsed = false;
      layout();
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

  // Back from a dialog or a panel toggle, the pane that had focus gets it
  // again, so typing never lands on the shell page.
  function restorePaneFocus() {
    if (dead()) return;
    if (editor.webContents.isFocused() || panel.isFocused()) return;
    if (browser.activeWebContents()?.isFocused?.()) return;
    if (focusPane(lastPane)) return;
    for (const other of ['editor', 'panel'] as const) if (focusPane(other)) return;
  }

  function toggleBrowser(show = !browserShown) {
    if (dead() || show === browserShown) return;
    browserShown = show;
    if (show && browser.listTabs().length === 0) browser.newTab();
    layout();
    sendBrowserState();
    if (show) focusPane('browser');
    else if (pane === 'browser' || browserChromeFocused) {
      browserChromeFocused = false;
      if (!focusPane('editor') && !focusPane('panel')) shellWc.focus();
    }
  }

  function runBrowserKey(action: BrowserKeyAction) {
    switch (action) {
      case 'newTab':
        if (browser.newTab() !== null) focusBrowserAddress();
        break;
      case 'closeTab': {
        const active = browser.state().activeId;
        if (active !== null) browser.closeTab(active);
        if (browser.listTabs().length === 0) toggleBrowser(false);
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
        if (browser.cycle(action === 'nextTab' ? 1 : -1)) focusPane('browser');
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
  function startDrag() {
    dragging = true;
    focusEdges.forEach((edge) => edge.setVisible(false));
    if (editorAttached) editor.setVisible(false);
    panel.setDragging(true);
    browser.setSuspended(true);
    raiseDividers();
  }
  shellWc.ipc.on(CODE_MODE_SHELL_CHANNELS.dragStart, startDrag);
  function endDrag() {
    dragging = false;
    layout();
    browser.setSuspended(false);
    if (editorAttached) editor.setVisible(true);
    raiseDividers();
  }
  function saveBrowserSize(size: unknown) {
    const current = browserLayout;
    if (current) {
      // The saved size belongs to the orientation on screen.
      const work = {
        width:
          current.orientation === 'side' ? current.rect.x + current.rect.width : current.rect.width,
        height: surface.size().height,
      };
      const next = clampBrowserSplitSize(size, current.orientation, work);
      browserSplit.setSize(current.orientation, next).catch((err: unknown) => {
        log(`[code-mode] saving browser size failed: ${(err as Error)?.message ?? err}`);
      });
    }
  }
  shellWc.ipc.on(CODE_MODE_SHELL_CHANNELS.browserDragEnd, (_e, size: unknown) => {
    saveBrowserSize(size);
    endDrag();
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
        browser.activate(command.tabId);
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
      case 'orientation': {
        const { orientation } = browserSplit.get();
        // Flip what is on screen: a narrow area already shows side as bottom.
        const shown = browserLayout?.orientation ?? orientation;
        const next = shown === 'side' ? 'bottom' : 'side';
        browserSplit.setOrientation(next).catch((err: unknown) => {
          log(`[code-mode] saving browser orientation failed: ${(err as Error)?.message ?? err}`);
        });
        layout();
        break;
      }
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

  // Links out of the editor go to the browser; the view stays on code-server.
  editor.webContents.setWindowOpenHandler(({ url }) => {
    if (!sameOrigin(url, editorOrigin)) openExternalHttp(url);
    return { action: 'deny' };
  });
  editor.webContents.on('will-navigate', (e, url) => {
    if (sameOrigin(url, editorOrigin)) return;
    e.preventDefault();
    openExternalHttp(url);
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
    if (!dead()) surface.container.removeChildView(editor);
  }

  /** The surface went away: stop everything the workbench started. */
  function dispose() {
    if (disposed) return;
    disposed = true;
    browserDivider?.dispose();
    panelDivider?.dispose();
    control?.dispose();
    browserDebugger?.dispose();
    recorder.dispose();
    problems.dispose();
    frames.dispose();
    overlay.dispose();
    browser.dispose();
    capture.dispose();
    stopMaskingWatch();
    if (!editor.webContents.isDestroyed()) editor.webContents.close();
  }

  return {
    layout,
    switchFocus,
    restorePaneFocus,
    focusedNativeContents: () => focusedNativeContents,
    focusPane,
    setPane,
    onKey,
    endDrag,
    dispose,
    clearChromeFocus() {
      browserChromeFocused = false;
    },
    /** The panel column is collapsed (a window's panel only). */
    collapsed: () => collapsed,
    setCollapsed(next: boolean) {
      collapsed = next;
    },
    pane: () => pane,
    editorAttached: () => editorAttached,
    onRetry: (listener: () => void) => retryListeners.push(listener),
    status: () => lastStatus,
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
      editorOrigin = new URL(url).origin;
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
    toggleBrowser: () => toggleBrowser(),
    openInBrowser(
      url: string,
      openOpts?: { newTab?: boolean },
    ): { ok: true } | { ok: false; message: string } {
      if (dead()) return { ok: false, message: 'The Code mode workbench is closed.' };
      if (!browserShown) toggleBrowser(true);
      const opened = browser.open(url, openOpts);
      if (opened.ok) focusBrowserPage();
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
    /** What is on screen in the workbench, as images in shell page coordinates. */
    async snapshot(): Promise<Array<Rect & { dataUrl: string }>> {
      if (dead()) return [];
      const { width, height } = surface.size();
      const parts: Array<{ rect: Rect; wc: { capturePage(): Promise<Electron.NativeImage> } }> = [
        { rect: { x: 0, y: 0, width, height }, wc: shellWc },
      ];
      if (editorAttached && editorRectNow) {
        parts.push({ rect: editorRectNow, wc: editor.webContents });
      }
      const active = browser.activeWebContents() as unknown as {
        capturePage?(): Promise<Electron.NativeImage>;
      } | null;
      if (browserShown && browserContentBounds && active?.capturePage) {
        parts.push({
          rect: browserContentBounds,
          wc: active as { capturePage(): Promise<Electron.NativeImage> },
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
