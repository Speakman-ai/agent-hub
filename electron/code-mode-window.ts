/**
 * The Electron side of one Code mode window.
 *
 * The window's own page (code-mode-shell.html) draws the status area, the
 * divider and the right-side panel slot. The editor is a WebContentsView laid
 * over the status area once it has loaded, in its own persistent partition so
 * code-server's cookie and storage never mix with the Hub UI's. The Agent Hub
 * panel is a second WebContentsView over the slot (see code-mode-panel.ts);
 * when the Hub cannot be reached the slot's offline state shows instead.
 *
 * The debug browser (debug-browser.ts) is a third area, beside or below the
 * editor: the page draws its tab strip and address bar, and the active tab's
 * WebContentsView is laid over the area under them. Hidden, it takes no room
 * and its tabs are detached but keep running until the window closes.
 *
 * A WebContentsView sits above the page and takes the mouse, so while a
 * divider is dragged the views are hidden and the page tracks the pointer;
 * the final size is saved under userData.
 */
import { BrowserWindow, WebContentsView, dialog, shell } from 'electron';
import { promises as fsp, readFileSync } from 'fs';
import path from 'path';
import type { CodeModeStatus, CodeModeWindowHandle } from './code-mode-windows.js';
import type {
  ComposerInsert,
  EditorCommandId,
  EditorPanelTarget,
} from './code-mode-editor-protocol.js';
import {
  routeKey,
  type CodeModePane,
  type CodeModeShellAction,
  type KeyInput,
} from './code-mode-shortcuts.js';
import type { CodeModeHub } from './code-mode-bridge.js';
import {
  CODE_MODE_INSERT_CHANNEL,
  buildCodeModePanelUrl,
  isPanelUrlOnHub,
  panelHost,
  panelStateForLoadFailure,
  panelStateForResponse,
  panelShowsTab,
  type CodeModePanelRegistry,
  type PanelLoadState,
} from './code-mode-panel.js';
import { DEFAULT_PANEL_TAB, type PanelTab } from '../shared/utils/panelRoute.js';
import { colors, palette } from '../shared/designTokens.js';
import {
  DEBUG_BROWSER_WEB_PREFERENCES,
  createDebugBrowser,
  parseBrowserCommand,
  type BrowserState,
  type TabView,
} from './debug-browser.js';
import { createCaptureRecorder, type CaptureWebContents } from './debug-browser-capture.js';
import {
  createFlowRecorder,
  parseFlowCommand,
  type FlowCommand,
  type FlowRecorder,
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
import type { BrowserKeyAction } from './code-mode-shortcuts.js';
import type { FlowSiteSealer } from './flow-site-seal.js';

export const CODE_MODE_SHELL_CHANNELS = {
  status: 'code-mode-shell:status',
  layout: 'code-mode-shell:layout',
  retry: 'code-mode-shell:retry',
  panel: 'code-mode-shell:panel',
  panelRetry: 'code-mode-shell:panel-retry',
  dragStart: 'code-mode-shell:drag-start',
  dragEnd: 'code-mode-shell:drag-end',
  browserDragEnd: 'code-mode-shell:browser-drag-end',
  browser: 'code-mode-shell:browser',
  browserCommand: 'code-mode-shell:browser-command',
  browserChromeFocus: 'code-mode-shell:browser-chrome-focus',
  browserFocusAddress: 'code-mode-shell:browser-focus-address',
  problems: 'code-mode-shell:problems',
} as const;

/** Shell keys the window handles itself; the rest go to `onAppShortcut`. */
type WindowShellAction = 'switchFocus' | 'togglePanel' | 'toggleBrowser' | 'closeWindow';

export const CODE_MODE_PARTITION = 'persist:code-mode';
export const DIVIDER_WIDTH = 6;
export const DEFAULT_PANEL_WIDTH = 380;
const MIN_PANEL_WIDTH = 260;
const MIN_EDITOR_WIDTH = 360;

export function clampPanelWidth(width: unknown, contentWidth: number): number {
  const n = typeof width === 'number' && Number.isFinite(width) ? width : DEFAULT_PANEL_WIDTH;
  const max = Math.max(MIN_PANEL_WIDTH, contentWidth - DIVIDER_WIDTH - MIN_EDITOR_WIDTH);
  return Math.round(Math.min(Math.max(n, MIN_PANEL_WIDTH), max));
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Editor bounds in a content area of `size`, with the panel on the right. */
export function editorBounds(size: { width: number; height: number }, panelWidth: number): Rect {
  return codeModeLayout(size, panelWidth, false).editor;
}

export type BrowserOrientation = 'side' | 'bottom';

/** Height of the browser's tab strip and address bar, drawn by the window's own page. */
export const BROWSER_CHROME_HEIGHT = 72;
/** The flow recording bar under the address bar, and each prompt row it adds. */
export const FLOW_BAR_HEIGHT = 64;
export const FLOW_PROMPT_ROW_HEIGHT = 30;
/** Prompt fields the bar grows for; more scroll inside it (the shell caps the list at the same height). */
export const FLOW_PROMPT_VISIBLE_ROWS = 4;

/** Extra toolbar height for the flow bar in a given state. */
export function flowBarHeight(view: {
  state: string;
  message: string | null;
  prompt: { fields: unknown[] } | null;
}): number {
  if (view.prompt) {
    return (
      FLOW_BAR_HEIGHT +
      FLOW_PROMPT_ROW_HEIGHT * Math.min(view.prompt.fields.length, FLOW_PROMPT_VISIBLE_ROWS)
    );
  }
  return view.state !== 'idle' || view.message ? FLOW_BAR_HEIGHT : 0;
}
/** Height of the Problems drawer under the page, drawn by the window's own page. */
export const PROBLEMS_DRAWER_HEIGHT = 180;
/** The page keeps at least this much height when the drawer opens. */
const MIN_PAGE_WITH_DRAWER = 60;
export const MIN_BROWSER_WIDTH = 320;
export const MIN_BROWSER_HEIGHT = 200;
const MIN_EDITOR_HEIGHT = 160;
export const DEFAULT_BROWSER_SIZE: Record<BrowserOrientation, number> = { side: 560, bottom: 360 };

/** The browser's place in the window: shown or not, its split orientation and its size along it. */
export interface BrowserSplit {
  visible: boolean;
  /** The orientation the user chose. */
  orientation: BrowserOrientation;
  /** Saved width beside the editor and height below it. */
  sizes: Record<BrowserOrientation, number>;
  /** Height the toolbar grows by for the flow recording bar. */
  chromeExtra?: number;
  /** The Problems drawer is open under the page. */
  problems?: boolean;
}

export interface BrowserLayout {
  /** The orientation used: side falls back to bottom when the editor and browser cannot both fit. */
  orientation: BrowserOrientation;
  rect: Rect;
  /** Tab strip and address bar, drawn by the window's page. */
  chrome: Rect;
  /** Where the active tab's page shows. */
  content: Rect;
  /** The Problems drawer under the page, when open. */
  problems: Rect | null;
  divider: Rect;
}

export interface CodeModeLayout {
  editor: Rect;
  panel: Rect | null;
  /** The divider between the editor (or browser) and the panel. */
  panelDivider: Rect | null;
  browser: BrowserLayout | null;
}

function clampBrowserSize(size: unknown, orientation: BrowserOrientation, room: number): number {
  const fallback = DEFAULT_BROWSER_SIZE[orientation];
  const n = typeof size === 'number' && Number.isFinite(size) ? size : fallback;
  const min = orientation === 'side' ? MIN_BROWSER_WIDTH : MIN_BROWSER_HEIGHT;
  const minEditor = orientation === 'side' ? MIN_EDITOR_WIDTH : MIN_EDITOR_HEIGHT;
  const max = Math.max(min, room - DIVIDER_WIDTH - minEditor);
  return Math.round(Math.min(Math.max(n, min), max));
}

/** Whether the browser can sit beside the editor in a work area `width` wide. */
export function browserFitsBeside(width: number): boolean {
  return width >= MIN_EDITOR_WIDTH + DIVIDER_WIDTH + MIN_BROWSER_WIDTH;
}

/** Clamp a browser size for `orientation` in the area left of the panel. */
export function clampBrowserSplitSize(
  size: unknown,
  orientation: BrowserOrientation,
  work: { width: number; height: number },
): number {
  return clampBrowserSize(size, orientation, orientation === 'side' ? work.width : work.height);
}

/**
 * Editor, browser and panel bounds. The panel keeps the right edge; a
 * collapsed panel gives its room to the rest and takes its divider with it.
 * The browser splits what is left with the editor, beside it or below it.
 * Beside falls back to below when the window is too narrow for both minimum
 * widths; below always fits the window's minimum height. A hidden browser
 * takes no room.
 */
export function codeModeLayout(
  size: { width: number; height: number },
  panelWidth: number,
  collapsed: boolean,
  browser: BrowserSplit | null = null,
): CodeModeLayout {
  const height = Math.max(0, size.height);
  const width = Math.max(0, size.width);
  let workWidth = width;
  let panel: Rect | null = null;
  let panelDivider: Rect | null = null;
  if (!collapsed) {
    const p = clampPanelWidth(panelWidth, width);
    workWidth = Math.max(0, width - p - DIVIDER_WIDTH);
    panelDivider = { x: workWidth, y: 0, width: DIVIDER_WIDTH, height };
    panel = {
      x: workWidth + DIVIDER_WIDTH,
      y: 0,
      width: Math.max(0, width - workWidth - DIVIDER_WIDTH),
      height,
    };
  }
  if (!browser?.visible) {
    return { editor: { x: 0, y: 0, width: workWidth, height }, panel, panelDivider, browser: null };
  }
  const orientation: BrowserOrientation =
    browser.orientation === 'side' && browserFitsBeside(workWidth) ? 'side' : 'bottom';
  // Each orientation has its own saved size, so a narrow window showing the
  // browser below uses (and a drag there saves) the bottom size.
  const wanted = browser.sizes[orientation];
  let editor: Rect;
  let rect: Rect;
  let divider: Rect;
  if (orientation === 'side') {
    const w = clampBrowserSize(wanted, 'side', workWidth);
    const editorWidth = Math.max(0, workWidth - w - DIVIDER_WIDTH);
    editor = { x: 0, y: 0, width: editorWidth, height };
    divider = { x: editorWidth, y: 0, width: DIVIDER_WIDTH, height };
    rect = { x: editorWidth + DIVIDER_WIDTH, y: 0, width: w, height };
  } else {
    const h = clampBrowserSize(wanted, 'bottom', height);
    const editorHeight = Math.max(0, height - h - DIVIDER_WIDTH);
    editor = { x: 0, y: 0, width: workWidth, height: editorHeight };
    divider = { x: 0, y: editorHeight, width: workWidth, height: DIVIDER_WIDTH };
    rect = { x: 0, y: editorHeight + DIVIDER_WIDTH, width: workWidth, height: h };
  }
  const chromeHeight = Math.min(BROWSER_CHROME_HEIGHT + (browser.chromeExtra ?? 0), rect.height);
  const drawerHeight = browser.problems
    ? Math.max(
        0,
        Math.min(PROBLEMS_DRAWER_HEIGHT, rect.height - chromeHeight - MIN_PAGE_WITH_DRAWER),
      )
    : 0;
  const contentHeight = Math.max(0, rect.height - chromeHeight - drawerHeight);
  return {
    editor,
    panel,
    panelDivider,
    browser: {
      orientation,
      rect,
      divider,
      chrome: { x: rect.x, y: rect.y, width: rect.width, height: chromeHeight },
      content: {
        x: rect.x,
        y: rect.y + chromeHeight,
        width: rect.width,
        height: contentHeight,
      },
      problems: browser.problems
        ? {
            x: rect.x,
            y: rect.y + chromeHeight + contentHeight,
            width: rect.width,
            height: drawerHeight,
          }
        : null,
    },
  };
}

/**
 * The browser split every Code mode window shares: orientation and a size per
 * orientation, saved as JSON so switching between side and bottom keeps each.
 */
export function createBrowserSplitStore(filePath: string) {
  type Saved = { orientation: BrowserOrientation; side: number; bottom: number };
  let cached: Saved | null = null;
  const num = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  function read(): Saved {
    if (cached) return cached;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    cached = {
      orientation: parsed.orientation === 'bottom' ? 'bottom' : 'side',
      side: num(parsed.side, DEFAULT_BROWSER_SIZE.side),
      bottom: num(parsed.bottom, DEFAULT_BROWSER_SIZE.bottom),
    };
    return cached;
  }
  async function write(next: Saved): Promise<void> {
    cached = next;
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, JSON.stringify(next));
  }
  return {
    get(): { orientation: BrowserOrientation; sizes: Record<BrowserOrientation, number> } {
      const s = read();
      return { orientation: s.orientation, sizes: { side: s.side, bottom: s.bottom } };
    },
    setSize(orientation: BrowserOrientation, size: number): Promise<void> {
      return write({ ...read(), [orientation]: size });
    },
    setOrientation(orientation: BrowserOrientation): Promise<void> {
      return write({ ...read(), orientation });
    },
  };
}

export type BrowserSplitStore = ReturnType<typeof createBrowserSplitStore>;

/** The panel width every Code mode window shares, saved as JSON. */
export function createPanelWidthStore(filePath: string) {
  let cached: number | null = null;
  return {
    get(): number {
      if (cached !== null) return cached;
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { panelWidth?: unknown };
        cached =
          typeof parsed.panelWidth === 'number' && Number.isFinite(parsed.panelWidth)
            ? parsed.panelWidth
            : DEFAULT_PANEL_WIDTH;
      } catch {
        cached = DEFAULT_PANEL_WIDTH;
      }
      return cached;
    },
    async set(width: number): Promise<void> {
      cached = width;
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      await fsp.writeFile(filePath, JSON.stringify({ panelWidth: width }));
    },
  };
}

export type PanelWidthStore = ReturnType<typeof createPanelWidthStore>;

function memoryBrowserSplit(): Pick<BrowserSplitStore, 'get' | 'setSize' | 'setOrientation'> {
  let orientation: BrowserOrientation = 'side';
  const sizes = { ...DEFAULT_BROWSER_SIZE };
  return {
    get: () => ({ orientation, sizes: { ...sizes } }),
    setSize: async (o, size) => {
      sizes[o] = size;
    },
    setOrientation: async (o) => {
      orientation = o;
    },
  };
}

function sameOrigin(url: string, origin: string | null): boolean {
  if (!origin) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

function openExternalHttp(url: string): void {
  if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
}

export function createCodeModeWindow(opts: {
  sessionId: string;
  title: string;
  hubUrl: string;
  projectId: string;
  /** A `local` panel loads from the bundled local server's origin, which needs no credential. */
  hub: CodeModeHub;
  shellHtml: string;
  shellPreload: string;
  /** The main window's preload; main gates what it exposes per sender. */
  panelPreload: string;
  panels: CodeModePanelRegistry;
  panelWidth: PanelWidthStore;
  /** The browser split; without it the split lives in memory only. */
  browserSplit?: Pick<BrowserSplitStore, 'get' | 'setSize' | 'setOrientation'>;
  /** The app's own loopback ports, which the browser refuses to open. */
  internalPorts?: () => readonly number[];
  /**
   * Sites whose credentials the agent may see, shared by every window and
   * saved by main; without it the setting lives in this window's memory.
   */
  masking?: Pick<
    MaskingStore,
    'isMasked' | 'unmaskedSites' | 'needsConfirmation' | 'unmask' | 'mask' | 'resetAll' | 'onChange'
  >;
  /** Native UI for the credentials menu; without it the toolbar control does nothing. */
  maskingUi?: {
    /** Show `items` as a menu at `anchor` (window page coordinates); `pick` runs the chosen action. */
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
  /** Called once the window is first shown. */
  onShown?: (win: BrowserWindow) => void;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Whether the editor extension is connected, so a routed key can reach it. */
  editorConnected?: () => boolean;
  /** Run an allowlisted editor command through the extension. */
  runCommand?: (command: EditorCommandId) => void;
  /** Keys that act on the app rather than this window (Cloud mode, Code mode, Quit). */
  onAppShortcut?: (action: Exclude<CodeModeShellAction, WindowShellAction>) => void;
  /** Keyboard focus moved between the editor, the browser and the panel. */
  onPaneFocus?: () => void;
  /** Open a worktree file in this window's editor (the Problems drawer's frame links). */
  openFile?: (req: {
    path: string;
    line: number;
    column: number;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Put text on the system clipboard. */
  copyText?: (text: string) => void;
  log?: (message: string) => void;
}): CodeModeWindowHandle {
  const platform = opts.platform ?? process.platform;
  const log = opts.log ?? (() => {});
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 500,
    title: opts.title,
    backgroundColor: colors.canvas,
    show: false,
    webPreferences: {
      preload: opts.shellPreload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const editor = new WebContentsView({
    webPreferences: {
      partition: CODE_MODE_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  editor.setBackgroundColor(colors.canvas);
  // No partition: the panel shares the main window's session, so the sign-in
  // and the remote auth header injector already cover a remote Hub. The
  // injector only adds credentials for the connection's own remote origin, so
  // a local panel's requests go out without one.
  const panel = new WebContentsView({
    webPreferences: {
      preload: opts.panelPreload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  panel.setBackgroundColor(colors.subtle);
  const panelId = panel.webContents.id;
  opts.panels.register(panelId, opts.hubUrl, opts.sessionId, opts.hub);
  const route = { sessionId: opts.sessionId, projectId: opts.projectId };

  let editorOrigin: string | null = null;
  let editorAttached = false;
  let panelAttached = false;
  let collapsed = false;
  let dragging = false;
  let panelTab: PanelTab = DEFAULT_PANEL_TAB;
  let panelState: PanelLoadState = { state: 'loading' };
  let lastStatus: CodeModeStatus = { state: 'resolving' };
  const retryListeners: Array<() => void> = [];
  // The pane with keyboard focus (null while the window's own page has it),
  // and the last one that had it, which gets focus back after a dialog.
  let pane: CodeModePane | null = null;
  let lastPane: CodeModePane = 'editor';
  let closeGuard: { needed(): boolean; confirm(): Promise<boolean> } | null = null;
  let closeAllowed = false;
  let closeAsking = false;
  // Selections that arrived while the panel page was loading.
  let pendingInserts: ComposerInsert[] = [];
  let browserShown = false;
  // The browser's address bar or tab strip (in the window's page) has focus.
  let browserChromeFocused = false;
  let browserLayout: BrowserLayout | null = null;
  const browserSplit = opts.browserSplit ?? memoryBrowserSplit();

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
      if (!win.isDestroyed()) win.contentView.addChildView(view as unknown as WebContentsView);
    },
    detach: (view) => {
      if (!win.isDestroyed()) win.contentView.removeChildView(view as unknown as WebContentsView);
    },
    internalPorts: () => opts.internalPorts?.() ?? [],
    ...(opts.loadFavicon ? { loadFavicon: opts.loadFavicon } : {}),
    onState: (state) => {
      // The last tab went (closed, or closed by its own page): hide the browser.
      if (browserShown && state.tabs.length === 0) toggleBrowser(false);
      else sendBrowserState(state);
    },
    onFocus: () => {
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
      if (win.isDestroyed()) return null;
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
      if (!win.isDestroyed()) win.webContents.send(CODE_MODE_SHELL_CHANNELS.problems, view);
    },
    onOpenChange: () => layout(),
    openFile: (req) =>
      opts.openFile
        ? opts.openFile(req)
        : Promise.resolve({ ok: false, error: 'The editor is not connected to Agent Hub.' }),
    copyText: (text) => opts.copyText?.(text),
    ask: (prompt) => handle.insertIntoComposer({ prompt }),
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
      if (!win.isDestroyed()) win.contentView.addChildView(v as unknown as WebContentsView);
    },
    detach: (v) => {
      if (!win.isDestroyed()) win.contentView.removeChildView(v as unknown as WebContentsView);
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
    if (win.isDestroyed()) return;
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

  function flushInserts() {
    if (panelState.state !== 'ready' || panel.webContents.isDestroyed()) return;
    const queue = pendingInserts;
    pendingInserts = [];
    for (const selection of queue) panel.webContents.send(CODE_MODE_INSERT_CHANNEL, selection);
  }

  // The page keeps its title; Electron would otherwise take the shell's <title>.
  win.on('page-title-updated', (e) => e.preventDefault());
  win.once('ready-to-show', () => {
    win.show();
    opts.onShown?.(win);
  });

  const panelWidth = () => clampPanelWidth(opts.panelWidth.get(), win.getContentSize()[0]);
  const layout = () => {
    if (win.isDestroyed()) return;
    const [width, height] = win.getContentSize();
    const split = browserShown
      ? {
          visible: true,
          ...browserSplit.get(),
          chromeExtra: lastFlowBar,
          problems: problems.isOpen(),
        }
      : null;
    const bounds = codeModeLayout({ width, height }, panelWidth(), collapsed, split);
    browserLayout = bounds.browser;
    editor.setBounds(bounds.editor);
    syncPanelView(bounds.panel);
    browser.setBounds(bounds.browser?.content ?? null);
    browserContentBounds = bounds.browser?.content ?? null;
    browser.setVisible(browserShown);
    syncOverlay();
    win.webContents.send(CODE_MODE_SHELL_CHANNELS.layout, {
      panelWidth: panelWidth(),
      divider: DIVIDER_WIDTH,
      collapsed,
      focused: collapsed && pane === 'panel' ? null : pane,
      editor: bounds.editor,
      panel: bounds.panel,
      panelDivider: bounds.panelDivider,
      browser: bounds.browser,
    });
  };
  function sendBrowserState(state: BrowserState = browser.state()) {
    if (win.isDestroyed()) return;
    syncOverlay();
    // Another tab came to the front: the drawer and its count follow it.
    if (state.activeId !== problemsTab) {
      problemsTab = state.activeId;
      void problems.refresh();
    }
    const active = state.tabs.find((t) => t.id === state.activeId);
    const site = active ? captureSiteOf(active.url) || null : null;
    win.webContents.send(CODE_MODE_SHELL_CHANNELS.browser, {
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
    if (!ui || win.isDestroyed()) return;
    const state = browser.state();
    const active = state.tabs.find((t) => t.id === state.activeId);
    const site = active ? captureSiteOf(active.url) || null : null;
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
      anchor,
    );
  }
  const sendStatus = () => {
    if (!win.isDestroyed()) win.webContents.send(CODE_MODE_SHELL_CHANNELS.status, lastStatus);
  };
  const sendPanelState = () => {
    if (!win.isDestroyed()) win.webContents.send(CODE_MODE_SHELL_CHANNELS.panel, panelState);
  };

  // The panel view is attached while it can show the Hub: not collapsed, not
  // offline. While the divider drags it is hidden so the shell gets the mouse.
  function syncPanelView(bounds: Rect | null) {
    if (win.isDestroyed()) return;
    const show = !!bounds && (panelState.state === 'loading' || panelState.state === 'ready');
    if (show && !panelAttached) {
      win.contentView.addChildView(panel);
      panelAttached = true;
    } else if (!show && panelAttached) {
      win.contentView.removeChildView(panel);
      panelAttached = false;
    }
    if (bounds) panel.setBounds(bounds);
    if (panelAttached) panel.setVisible(!dragging);
  }

  function setPanelState(next: PanelLoadState) {
    panelState = next;
    layout();
    sendPanelState();
    if (next.state === 'ready') flushInserts();
  }

  function loadPanel(tab: PanelTab, target?: EditorPanelTarget) {
    panelTab = tab;
    const url = buildCodeModePanelUrl(opts.hubUrl, {
      projectId: route.projectId,
      sessionId: route.sessionId,
      tab,
      cardId: target && 'cardId' in target ? target.cardId : null,
      epicId: target && 'epicId' in target ? target.epicId : null,
      log: target && 'log' in target ? target.log : null,
    });
    if (!url) {
      setPanelState({
        state: 'offline',
        host: panelHost(opts.hubUrl),
        message: 'The Hub URL is not valid.',
      });
      return;
    }
    if (panelState.state === 'offline') setPanelState({ state: 'loading' });
    // did-fail-load reports the failure; the rejection carries nothing more.
    panel.webContents.loadURL(url).catch(() => {});
  }

  function setPane(next: CodeModePane | null) {
    if (next) lastPane = next;
    if (pane === next) return;
    pane = next;
    layout();
    opts.onPaneFocus?.();
  }

  /** Focus the browser's address bar in the window's page. */
  function focusBrowserAddress() {
    if (win.isDestroyed()) return;
    win.webContents.focus();
    win.webContents.send(CODE_MODE_SHELL_CHANNELS.browserFocusAddress);
  }

  /** Give keyboard focus to `target`; false when that pane cannot take it now. */
  function focusPane(target: CodeModePane): boolean {
    if (win.isDestroyed()) return false;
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
    if (collapsed) {
      collapsed = false;
      layout();
    }
    if (!panelAttached) return false;
    panel.webContents.focus();
    return true;
  }

  /** One key cycles focus through editor, browser and panel; the window's page takes it when none can. */
  function switchFocus() {
    if (win.isDestroyed()) return;
    const order: CodeModePane[] = ['editor', 'browser', 'panel'];
    const from = order.indexOf(pane ?? 'editor');
    for (let step = 1; step < order.length; step++) {
      if (focusPane(order[(from + step) % order.length])) return;
    }
    win.webContents.focus();
  }

  // Back from a dialog or a panel toggle, the pane that had focus gets it
  // again, so typing never lands on the window's own page.
  function restorePaneFocus() {
    if (win.isDestroyed()) return;
    if (editor.webContents.isFocused() || panel.webContents.isFocused()) return;
    if (browser.activeWebContents()?.isFocused?.()) return;
    if (focusPane(lastPane)) return;
    for (const other of ['editor', 'panel'] as const) if (focusPane(other)) return;
  }

  function toggleBrowser(show = !browserShown) {
    if (win.isDestroyed() || show === browserShown) return;
    browserShown = show;
    if (show && browser.listTabs().length === 0) browser.newTab();
    layout();
    sendBrowserState();
    if (show) focusPane('browser');
    else if (pane === 'browser' || browserChromeFocused) {
      browserChromeFocused = false;
      if (!focusPane('editor') && !focusPane('panel')) win.webContents.focus();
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
    else if (action === 'togglePanel') handle.togglePanel();
    else if (action === 'toggleBrowser') toggleBrowser();
    else if (action === 'closeWindow') handle.close();
    else opts.onAppShortcut?.(action);
  }

  // Every key in the window passes here before its page or the menu sees it.
  const onKey = (keyPane: CodeModePane) => (event: { preventDefault(): void }, input: KeyInput) => {
    const route = routeKey(input, {
      platform,
      pane: keyPane,
      editorConnected: editorAttached && (opts.editorConnected?.() ?? false),
    });
    if (route.action === 'pass') return;
    event.preventDefault();
    if (route.action === 'route') opts.runCommand?.(route.command);
    else if (route.action === 'browser') runBrowserKey(route.browser);
    else runShell(route.shell);
  };
  editor.webContents.on('before-input-event', onKey('editor'));
  panel.webContents.on('before-input-event', onKey('panel'));
  // The window's own page stands in for the editor while it is not up, and
  // for the browser while its address bar has focus.
  win.webContents.on('before-input-event', (event, input) =>
    onKey(browserChromeFocused ? 'browser' : 'editor')(event, input),
  );
  editor.webContents.on('focus', () => {
    browserChromeFocused = false;
    setPane('editor');
  });
  panel.webContents.on('focus', () => {
    browserChromeFocused = false;
    setPane('panel');
  });
  win.webContents.on('focus', () => setPane(browserChromeFocused ? 'browser' : null));
  win.on('focus', restorePaneFocus);

  // Closing asks about unsaved files first. The check is synchronous when
  // nothing needs asking, so a quit that was already confirmed is never held.
  win.on('close', (e) => {
    if (closeAllowed || !closeGuard?.needed()) return;
    e.preventDefault();
    if (closeAsking) return;
    closeAsking = true;
    void closeGuard
      .confirm()
      .catch(() => false)
      .then((ok) => {
        closeAsking = false;
        if (win.isDestroyed()) return;
        if (ok) {
          closeAllowed = true;
          win.close();
        } else restorePaneFocus();
      });
  });

  // On Windows and Linux the editor's own menu bar is the window's menu bar;
  // the app menu would make a second one above it.
  if (platform !== 'darwin') win.removeMenu();

  win.on('resize', layout);
  win.webContents.on('did-finish-load', () => {
    layout();
    sendStatus();
    sendPanelState();
    sendBrowserState();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalHttp(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.retry, () => {
    for (const l of retryListeners) l();
  });
  // Retry the page the user was on (they may have switched tabs in the panel).
  function retryPanel() {
    const current = panel.webContents.getURL();
    if (!current || !isPanelUrlOnHub(current, opts.hubUrl)) {
      loadPanel(panelTab);
      return;
    }
    setPanelState({ state: 'loading' });
    panel.webContents.loadURL(current).catch(() => {});
  }
  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.panelRetry, retryPanel);
  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.dragStart, () => {
    dragging = true;
    if (editorAttached) editor.setVisible(false);
    if (panelAttached) panel.setVisible(false);
    browser.setSuspended(true);
  });
  const endDrag = () => {
    dragging = false;
    layout();
    browser.setSuspended(false);
    if (editorAttached) editor.setVisible(true);
  };
  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.dragEnd, (_e, width: unknown) => {
    const next = clampPanelWidth(width, win.getContentSize()[0]);
    opts.panelWidth.set(next).catch((err: unknown) => {
      log(`[code-mode] saving panel width failed: ${(err as Error)?.message ?? err}`);
    });
    endDrag();
  });
  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.browserDragEnd, (_e, size: unknown) => {
    const current = browserLayout;
    if (current) {
      // The saved size belongs to the orientation on screen.
      const work = {
        width:
          current.orientation === 'side' ? current.rect.x + current.rect.width : current.rect.width,
        height: win.getContentSize()[1],
      };
      const next = clampBrowserSplitSize(size, current.orientation, work);
      browserSplit.setSize(current.orientation, next).catch((err: unknown) => {
        log(`[code-mode] saving browser size failed: ${(err as Error)?.message ?? err}`);
      });
    }
    endDrag();
  });
  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.browserChromeFocus, (_e, focused: unknown) => {
    browserChromeFocused = focused === true;
    if (browserChromeFocused) setPane('browser');
  });
  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.browserCommand, (_e, raw: unknown) => {
    if (win.isDestroyed()) return;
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
        // Flip what is on screen: a narrow window already shows side as bottom.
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
    if (win.isDestroyed()) return;
    detachEditor();
    lastStatus = {
      state: 'error',
      message: `The editor stopped (${details.reason}).`,
    };
    sendStatus();
  });

  // The panel stays on its Hub; other links open in the system browser.
  panel.webContents.setWindowOpenHandler(({ url }) => {
    openExternalHttp(url);
    return { action: 'deny' };
  });
  const keepPanelOnHub = (e: { preventDefault(): void }, url: string) => {
    if (isPanelUrlOnHub(url, opts.hubUrl)) return;
    e.preventDefault();
    openExternalHttp(url);
  };
  panel.webContents.on('will-navigate', keepPanelOnHub);
  panel.webContents.on('will-redirect', keepPanelOnHub);
  panel.webContents.on('did-fail-load', (_e, errorCode, errorDescription, _url, isMainFrame) => {
    const next = panelStateForLoadFailure(opts.hubUrl, {
      errorCode,
      errorDescription,
      isMainFrame,
    });
    if (next) setPanelState(next);
  });
  panel.webContents.on('did-navigate', (_e, _url, httpResponseCode) => {
    const next = panelStateForResponse(opts.hubUrl, httpResponseCode);
    if (next) setPanelState(next);
  });
  panel.webContents.on('did-finish-load', () => {
    if (panelState.state === 'loading') setPanelState({ state: 'ready' });
  });
  panel.webContents.on('render-process-gone', (_e, details) => {
    if (win.isDestroyed()) return;
    setPanelState({
      state: 'offline',
      host: panelHost(opts.hubUrl),
      message: `The panel stopped (${details.reason}).`,
    });
  });

  function detachEditor() {
    if (!editorAttached) return;
    editorAttached = false;
    if (!win.isDestroyed()) win.contentView.removeChildView(editor);
  }

  win.on('closed', () => {
    opts.panels.unregister(panelId);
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
    if (!panel.webContents.isDestroyed()) panel.webContents.close();
  });

  void win.loadFile(opts.shellHtml).catch((err: unknown) => {
    log(`[code-mode] shell page failed to load: ${(err as Error)?.message ?? err}`);
  });
  loadPanel(DEFAULT_PANEL_TAB);
  layout();

  const handle: CodeModeWindowHandle = {
    focus() {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
    },
    isDestroyed: () => win.isDestroyed(),
    isFocused: () => !win.isDestroyed() && win.isFocused(),
    onClosed: (listener) => win.on('closed', listener),
    onFocused: (listener) => win.on('focus', listener),
    onRetry: (listener) => retryListeners.push(listener),
    showStatus(status) {
      lastStatus = status;
      if (status.state !== 'ready') detachEditor();
      sendStatus();
    },
    async setCookie(origin, cookie) {
      await editor.webContents.session.cookies.set({
        url: `${origin}/`,
        name: cookie.name,
        value: cookie.value,
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
      });
    },
    async loadEditor(url) {
      editorOrigin = new URL(url).origin;
      await editor.webContents.loadURL(url);
      if (win.isDestroyed()) return;
      if (!editorAttached) {
        // Below the panel, so a narrow window never paints the editor over it.
        win.contentView.addChildView(editor, 0);
        editorAttached = true;
      }
      editor.setVisible(true);
      layout();
      editor.webContents.focus();
    },
    togglePanel() {
      if (win.isDestroyed()) return;
      collapsed = !collapsed;
      layout();
      if (collapsed) {
        if (!focusPane('editor')) win.webContents.focus();
      } else if (!focusPane('panel')) restorePaneFocus();
    },
    switchFocus,
    toggleBrowser: () => toggleBrowser(),
    openInBrowser(url, openOpts) {
      if (win.isDestroyed()) return { ok: false, message: 'The Code mode window is closed.' };
      if (!browserShown) toggleBrowser(true);
      const opened = browser.open(url, openOpts);
      if (opened.ok) focusBrowserPage();
      return opened.ok ? { ok: true } : opened;
    },
    debugBrowser: () => (win.isDestroyed() ? null : browser),
    browserCapture: () => (win.isDestroyed() ? null : capture),
    browserControl: () => (win.isDestroyed() ? null : control),
    browserDebugger: () => (win.isDestroyed() ? null : browserDebugger),
    flowSecrets: () => (win.isDestroyed() ? null : recorder.secrets),
    browserFrames: () => (win.isDestroyed() ? null : frames),
    focusedPane: () => (win.isDestroyed() || !win.isFocused() ? null : pane),
    setCloseGuard(guard) {
      closeGuard = guard;
    },
    removeMenuBar() {
      if (platform !== 'darwin' && !win.isDestroyed()) win.removeMenu();
    },
    focusPanelTab(tab, target) {
      if (win.isDestroyed()) return;
      collapsed = false;
      const showing = panelShowsTab(panel.webContents.getURL(), opts.hubUrl, {
        projectId: route.projectId,
        sessionId: route.sessionId,
        tab,
      });
      // A card or epic to open always loads: the page reads it from the URL.
      if (target || !showing || panelState.state === 'offline') loadPanel(tab, target);
      layout();
      if (panelAttached) panel.webContents.focus();
    },
    focusEditor() {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.focus();
      if (editorAttached) editor.webContents.focus();
    },
    insertIntoComposer(selection) {
      if (win.isDestroyed()) return { ok: false, message: 'The Code mode window is closed.' };
      if (panelState.state === 'offline') {
        return {
          ok: false,
          message: `The Agent Hub panel is offline (${panelState.host}). Retry it, then send again.`,
        };
      }
      collapsed = false;
      layout();
      // The page switches itself to Chat; reloading it here would drop the selection.
      pendingInserts.push(selection);
      flushInserts();
      if (panelAttached) panel.webContents.focus();
      return { ok: true };
    },
    retryPanelIfOffline() {
      if (!win.isDestroyed() && panelState.state === 'offline') retryPanel();
    },
    close() {
      if (!win.isDestroyed()) win.close();
    },
  };
  return handle;
}
