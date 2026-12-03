/**
 * The Electron side of one Code mode window.
 *
 * The window's own page (code-mode-shell.html) draws the status area, the
 * divider and the right-side panel slot. The editor is a WebContentsView laid
 * over the status area once it has loaded, in its own persistent partition so
 * code-server's cookie and storage never mix with the Hub UI's.
 *
 * A WebContentsView sits above the page and takes the mouse, so while the
 * divider is dragged the editor view is hidden and the page tracks the
 * pointer; the final width is saved under userData.
 */
import { BrowserWindow, WebContentsView, shell } from 'electron';
import { promises as fsp, readFileSync } from 'fs';
import path from 'path';
import type { CodeModeStatus, CodeModeWindowHandle } from './code-mode-windows.js';

export const CODE_MODE_SHELL_CHANNELS = {
  status: 'code-mode-shell:status',
  layout: 'code-mode-shell:layout',
  retry: 'code-mode-shell:retry',
  dragStart: 'code-mode-shell:drag-start',
  dragEnd: 'code-mode-shell:drag-end',
} as const;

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
  const panel = clampPanelWidth(panelWidth, size.width);
  return {
    x: 0,
    y: 0,
    width: Math.max(0, size.width - panel - DIVIDER_WIDTH),
    height: Math.max(0, size.height),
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
  shellHtml: string;
  shellPreload: string;
  panelWidth: PanelWidthStore;
  log?: (message: string) => void;
}): CodeModeWindowHandle {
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
  let editorOrigin: string | null = null;
  let editorAttached = false;
  let lastStatus: CodeModeStatus = { state: 'resolving' };
  const retryListeners: Array<() => void> = [];

  // The page keeps its title; Electron would otherwise take the shell's <title>.
  win.on('page-title-updated', (e) => e.preventDefault());
  win.once('ready-to-show', () => win.show());

  const panelWidth = () => clampPanelWidth(opts.panelWidth.get(), win.getContentSize()[0]);
  const layout = () => {
    if (win.isDestroyed()) return;
    const [width, height] = win.getContentSize();
    editor.setBounds(editorBounds({ width, height }, panelWidth()));
    win.webContents.send(CODE_MODE_SHELL_CHANNELS.layout, {
      panelWidth: panelWidth(),
      divider: DIVIDER_WIDTH,
    });
  };
  const sendStatus = () => {
    if (!win.isDestroyed()) win.webContents.send(CODE_MODE_SHELL_CHANNELS.status, lastStatus);
  };

  win.on('resize', layout);
  win.webContents.on('did-finish-load', () => {
    layout();
    sendStatus();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalHttp(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.retry, () => {
    for (const l of retryListeners) l();
  });
  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.dragStart, () => {
    if (editorAttached) editor.setVisible(false);
  });
  win.webContents.ipc.on(CODE_MODE_SHELL_CHANNELS.dragEnd, (_e, width: unknown) => {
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

  function detachEditor() {
    if (!editorAttached) return;
    editorAttached = false;
    if (!win.isDestroyed()) win.contentView.removeChildView(editor);
  }

  win.on('closed', () => {
    if (!editor.webContents.isDestroyed()) editor.webContents.close();
  });

  void win.loadFile(opts.shellHtml).catch((err: unknown) => {
    log(`[code-mode] shell page failed to load: ${(err as Error)?.message ?? err}`);
  });

  return {
    focus() {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
    },
    isDestroyed: () => win.isDestroyed(),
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
        win.contentView.addChildView(editor);
        editorAttached = true;
      }
      editor.setVisible(true);
      layout();
      editor.webContents.focus();
    },
  };
}
