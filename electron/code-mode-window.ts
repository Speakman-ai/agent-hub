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
 * A WebContentsView sits above the page and takes the mouse, so while the
 * divider is dragged the editor view is hidden and the page tracks the
 * pointer; the final width is saved under userData.
 */
import { BrowserWindow, WebContentsView, shell } from 'electron';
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

export const CODE_MODE_SHELL_CHANNELS = {
  status: 'code-mode-shell:status',
  layout: 'code-mode-shell:layout',
  retry: 'code-mode-shell:retry',
  panel: 'code-mode-shell:panel',
  panelRetry: 'code-mode-shell:panel-retry',
  dragStart: 'code-mode-shell:drag-start',
  dragEnd: 'code-mode-shell:drag-end',
} as const;

/** Shell keys the window handles itself; the rest go to `onAppShortcut`. */
type WindowShellAction = 'switchFocus' | 'togglePanel' | 'closeWindow';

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

/**
 * Editor and panel bounds. A collapsed panel gives the editor the full width
 * and has no bounds; the divider goes with it.
 */
export function codeModeLayout(
  size: { width: number; height: number },
  panelWidth: number,
  collapsed: boolean,
): { editor: Rect; panel: Rect | null } {
  const height = Math.max(0, size.height);
  if (collapsed) {
    return { editor: { x: 0, y: 0, width: Math.max(0, size.width), height }, panel: null };
  }
  const panel = clampPanelWidth(panelWidth, size.width);
  const editorWidth = Math.max(0, size.width - panel - DIVIDER_WIDTH);
  return {
    editor: { x: 0, y: 0, width: editorWidth, height },
    panel: {
      x: editorWidth + DIVIDER_WIDTH,
      y: 0,
      width: Math.max(0, size.width - editorWidth - DIVIDER_WIDTH),
      height,
    },
  };
}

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
  /** Keyboard focus moved between the editor and the panel. */
  onPaneFocus?: () => void;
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
    backgroundColor: '#030712',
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
  editor.setBackgroundColor('#1e1e1e');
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
  panel.setBackgroundColor('#111827');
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
    const bounds = codeModeLayout({ width, height }, panelWidth(), collapsed);
    editor.setBounds(bounds.editor);
    syncPanelView(bounds.panel);
    win.webContents.send(CODE_MODE_SHELL_CHANNELS.layout, {
      panelWidth: panelWidth(),
      divider: DIVIDER_WIDTH,
      collapsed,
      focused: collapsed ? null : pane,
    });
  };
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

  /** Give keyboard focus to `target`; false when that pane cannot take it now. */
  function focusPane(target: CodeModePane): boolean {
    if (win.isDestroyed()) return false;
    if (target === 'editor') {
      if (!editorAttached) return false;
      editor.webContents.focus();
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

  /** One key moves focus between editor and panel; the window's page takes it when neither can. */
  function switchFocus() {
    if (win.isDestroyed()) return;
    const target: CodeModePane = pane === 'panel' ? 'editor' : 'panel';
    if (!focusPane(target)) win.webContents.focus();
  }

  // Back from a dialog or a panel toggle, the pane that had focus gets it
  // again, so typing never lands on the window's own page.
  function restorePaneFocus() {
    if (win.isDestroyed()) return;
    if (editor.webContents.isFocused() || panel.webContents.isFocused()) return;
    if (!focusPane(lastPane)) focusPane(lastPane === 'editor' ? 'panel' : 'editor');
  }

  function runShell(action: CodeModeShellAction) {
    if (action === 'switchFocus') switchFocus();
    else if (action === 'togglePanel') handle.togglePanel();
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
    else runShell(route.shell);
  };
  editor.webContents.on('before-input-event', onKey('editor'));
  panel.webContents.on('before-input-event', onKey('panel'));
  // The window's own page stands in for the editor while it is not up.
  win.webContents.on('before-input-event', onKey('editor'));
  editor.webContents.on('focus', () => setPane('editor'));
  panel.webContents.on('focus', () => setPane('panel'));
  win.webContents.on('focus', () => setPane(null));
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
  });
  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.dragEnd, (_e, width: unknown) => {
    dragging = false;
    const next = clampPanelWidth(width, win.getContentSize()[0]);
    opts.panelWidth.set(next).catch((err: unknown) => {
      log(`[code-mode] saving panel width failed: ${(err as Error)?.message ?? err}`);
    });
    layout();
    if (editorAttached) editor.setVisible(true);
  });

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
