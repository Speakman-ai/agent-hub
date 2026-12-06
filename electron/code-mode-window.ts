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
 * The editor and the debug browser beside or below it are the workbench
 * shared with the Code view in the main window (code-mode-workbench.ts); this
 * file adds the window around it and the panel column.
 */
import { BrowserWindow, WebContentsView } from 'electron';
import type { CodeModeWindowHandle } from './code-mode-windows.js';
import type { ComposerInsert, EditorPanelTarget } from './code-mode-editor-protocol.js';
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
import { applyEditorUiFont } from './editor-ui-font.js';
import { colors } from '../shared/designTokens.js';
import {
  CODE_MODE_PARTITION,
  CODE_MODE_SHELL_CHANNELS,
  clampPanelWidth,
  type PanelWidthStore,
  type Rect,
} from './code-mode-layout.js';
import { createWorkbench, openExternalHttp, type WorkbenchOptions } from './code-mode-workbench.js';

export {
  BROWSER_CHROME_HEIGHT,
  CODE_MODE_PARTITION,
  CODE_MODE_SHELL_CHANNELS,
  DEFAULT_BROWSER_SIZE,
  DEFAULT_PANEL_WIDTH,
  DIVIDER_WIDTH,
  FLOW_BAR_HEIGHT,
  FLOW_PROMPT_ROW_HEIGHT,
  FLOW_PROMPT_VISIBLE_ROWS,
  MIN_BROWSER_HEIGHT,
  MIN_BROWSER_WIDTH,
  PROBLEMS_DRAWER_HEIGHT,
  browserFitsBeside,
  clampBrowserSplitSize,
  clampPanelWidth,
  codeModeLayout,
  createBrowserSplitStore,
  createPanelWidthStore,
  editorBounds,
  flowBarHeight,
  type BrowserLayout,
  type BrowserOrientation,
  type BrowserSplit,
  type BrowserSplitStore,
  type CodeModeLayout,
  type PanelWidthStore,
  type Rect,
} from './code-mode-layout.js';

export function createCodeModeWindow(
  opts: WorkbenchOptions & {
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
  },
): CodeModeWindowHandle {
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
  applyEditorUiFont(editor.webContents);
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

  let panelAttached = false;
  let panelTab: PanelTab = DEFAULT_PANEL_TAB;
  let panelState: PanelLoadState = { state: 'loading' };
  let closeGuard: { needed(): boolean; confirm(): Promise<boolean> } | null = null;
  let closeAllowed = false;
  let closeAsking = false;
  // Selections that arrived while the panel page was loading.
  let pendingInserts: ComposerInsert[] = [];

  const workbench = createWorkbench({
    ...opts,
    surface: {
      container: win.contentView,
      // Below the panel, so a narrow window never paints the editor over it.
      editorIndex: 0,
      shell: win.webContents,
      size: () => {
        const [width, height] = win.getContentSize();
        return { width, height };
      },
      origin: () => ({ x: 0, y: 0 }),
      isDestroyed: () => win.isDestroyed(),
      window: () => (win.isDestroyed() ? null : win),
    },
    editor,
    panel: {
      hasColumn: true,
      resize: savePanelWidth,
      width: (contentWidth) => clampPanelWidth(opts.panelWidth.get(), contentWidth),
      sync: syncPanelView,
      setDragging(dragging) {
        if (panelAttached) panel.setVisible(!dragging);
      },
      canFocus: () => panelAttached,
      focus: () => panel.webContents.focus(),
      isFocused: () => panel.webContents.isFocused(),
    },
    insertIntoComposer: (insert) => handle.insertIntoComposer(insert),
    togglePanel: () => handle.togglePanel(),
    close: () => handle.close(),
  });
  const { layout, focusPane, restorePaneFocus } = workbench;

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

  const sendPanelState = () => {
    if (!win.isDestroyed()) win.webContents.send(CODE_MODE_SHELL_CHANNELS.panel, panelState);
  };

  // The panel view is attached while it can show the Hub: not collapsed, not
  // offline. While the divider drags it is hidden so the shell gets the mouse.
  function syncPanelView(bounds: Rect | null, dragging: boolean) {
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

  panel.webContents.on('before-input-event', workbench.onKey('panel'));
  panel.webContents.on('focus', () => {
    workbench.clearChromeFocus();
    workbench.setPane('panel');
  });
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
  win.webContents.on('did-finish-load', sendPanelState);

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
  function savePanelWidth(width: unknown) {
    const next = clampPanelWidth(width, win.getContentSize()[0]);
    opts.panelWidth.set(next).catch((err: unknown) => {
      log(`[code-mode] saving panel width failed: ${(err as Error)?.message ?? err}`);
    });
  }
  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.dragEnd, (_e, width: unknown) => {
    savePanelWidth(width);
    workbench.endDrag();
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

  win.on('closed', () => {
    opts.panels.unregister(panelId);
    workbench.dispose();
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
    onRetry: workbench.onRetry,
    showStatus: workbench.showStatus,
    setCookie: workbench.setCookie,
    loadEditor: workbench.loadEditor,
    togglePanel() {
      if (win.isDestroyed()) return;
      const collapsed = !workbench.collapsed();
      workbench.setCollapsed(collapsed);
      layout();
      if (collapsed) {
        if (!focusPane('editor')) win.webContents.focus();
      } else if (!focusPane('panel')) restorePaneFocus();
    },
    switchFocus: workbench.switchFocus,
    toggleBrowser: workbench.toggleBrowser,
    openInBrowser(url, openOpts) {
      if (win.isDestroyed()) return { ok: false, message: 'The Code mode window is closed.' };
      return workbench.openInBrowser(url, openOpts);
    },
    debugBrowser: workbench.debugBrowser,
    browserCapture: workbench.browserCapture,
    browserControl: workbench.browserControl,
    browserDebugger: workbench.browserDebugger,
    flowSecrets: workbench.flowSecrets,
    browserFrames: workbench.browserFrames,
    focusedPane: () => (win.isDestroyed() || !win.isFocused() ? null : workbench.pane()),
    setCloseGuard(guard) {
      closeGuard = guard;
    },
    removeMenuBar() {
      if (platform !== 'darwin' && !win.isDestroyed()) win.removeMenu();
    },
    focusPanelTab(tab, target) {
      if (win.isDestroyed()) return;
      workbench.setCollapsed(false);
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
      workbench.focusEditorView();
    },
    insertIntoComposer(selection) {
      if (win.isDestroyed()) return { ok: false, message: 'The Code mode window is closed.' };
      if (panelState.state === 'offline') {
        return {
          ok: false,
          message: `The Agent Hub panel is offline (${panelState.host}). Retry it, then send again.`,
        };
      }
      workbench.setCollapsed(false);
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
