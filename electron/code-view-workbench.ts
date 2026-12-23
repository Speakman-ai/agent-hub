import path from 'node:path';
/**
 * The Electron side of one session's workbench in the main window (the Code
 * view, see code-view-host.ts). Everything sits in one container View the
 * host puts over the page's rectangle: the shell page (code-mode-shell.html)
 * as a WebContentsView at the bottom, the editor above it, and the debug
 * browser's tab views and agent cover above that. While the editor's Browser
 * tab is on screen the shell page moves over the editor at that tab, so the
 * browser's toolbar shows there. Child bounds are relative
 * to the container, so the shared workbench (code-mode-workbench.ts) lays out
 * from (0, 0), with no native panel column: the
 * page's chat stands in for the panel outside the rectangle.
 *
 * Detaching takes the container out of the main window; the editor, its
 * terminals and the browser tabs keep running until the host disposes it.
 */
import { View, WebContentsView, type BrowserWindow } from 'electron';
import { CODE_MODE_PARTITION, type Rect } from './code-mode-layout.js';
import type { KeyInput } from './code-mode-shortcuts.js';
import { SESSION_VIEW_CHANNEL } from './code-view-shortcuts.js';
import { colors } from '../shared/designTokens.js';
import { createWorkbench, type WorkbenchOptions } from './code-mode-workbench.js';
import type { EditorLayouts } from './editor-layout.js';
import { applyEditorUiFont } from './editor-ui-font.js';
import type { HostedWorkbench, HostedWorkbenchEvents } from './code-view-host.js';

export function createCodeViewWorkbench(
  opts: WorkbenchOptions & {
    /** The main window the workbench is shown in. */
    mainWindow: BrowserWindow;
    editorLayouts?: EditorLayouts;
    hubUrl?: string;
    projectId?: string;
    shellHtml: string;
    shellPreload: string;
    events: HostedWorkbenchEvents;
    onTextFocus?(focused: boolean): void;
  },
): HostedWorkbench {
  const log = opts.log ?? (() => {});
  const main = opts.mainWindow;
  const container = new View();
  const shellView = new WebContentsView({
    webPreferences: {
      preload: opts.shellPreload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  container.addChildView(shellView);
  const editor = new WebContentsView({
    webPreferences: {
      partition: CODE_MODE_PARTITION,
      preload: path.join(path.dirname(opts.shellPreload), 'code-view-editor-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const editorLayout = opts.editorLayouts?.forWorkbench(editor.webContents, {
    profile: `${opts.hubUrl ?? 'local'}\n${opts.folder ?? opts.sessionId}`,
    workspace: `${opts.hubUrl ?? 'local'}\n${opts.sessionId}`,
  });
  editor.setBackgroundColor(colors.canvas);
  applyEditorUiFont(editor.webContents);
  editor.webContents.ipc.on('code-view:text-focus', (event, focused: unknown) => {
    if (event.senderFrame !== editor.webContents.mainFrame || typeof focused !== 'boolean') return;
    opts.onTextFocus?.(focused);
  });

  let bounds: Rect | null = null;
  // The last size laid out; a hidden workbench keeps it so nothing reflows.
  let size = { width: 0, height: 0 };
  let attached = false;
  let disposed = false;
  // The Browser tab the shell page is raised over, or null while it fills the area.
  let shellAt: Rect | null = null;
  let overlayFocus: (() => void) | null = null;
  let prePageFocus: { focus(): void; isDestroyed(): boolean } | null = null;
  const dead = () => disposed || main.isDestroyed();

  const workbench = createWorkbench({
    ...opts,
    onPaneFocus: () => {
      main.webContents.send('code-view:pane-focus', {
        sessionId: opts.sessionId,
        hubUrl: opts.hubUrl,
        projectId: opts.projectId,
        pane: workbench.pane(),
      });
      opts.onPaneFocus?.();
    },
    hostedShortcuts: {
      allowed: () => attached && !!bounds && (opts.events.shortcutsAllowed?.() ?? true),
      showView: (view) => main.webContents.send(SESSION_VIEW_CHANNEL, view),
    },
    surface: {
      container,
      // Above the shell page, below the browser tabs and the cover.
      editorIndex: 1,
      shell: shellView.webContents,
      placeShell(rect) {
        if (dead()) return;
        shellAt = rect;
        // Re-adding moves the view: over the editor (index 1 once the editor
        // is in), or back to the bottom.
        container.removeChildView(shellView);
        container.addChildView(shellView, rect ? 1 : 0);
        placeShellView();
      },
      size: () => size,
      origin: () => (bounds ? { x: bounds.x, y: bounds.y } : { x: 0, y: 0 }),
      onScreen: () => attached && !!bounds,
      isDestroyed: dead,
      window: () => (main.isDestroyed() ? null : main),
    },
    editor,
    panel: {
      canFocus: () => !main.isDestroyed(),
      focus() {
        if (opts.events.focusChat()) main.webContents.focus();
      },
      isFocused: () => !main.isDestroyed() && main.webContents.isFocused(),
    },
    insertIntoComposer: (insert) => opts.events.insertIntoComposer(insert),
    togglePanel: () => opts.events.togglePanel(),
    close: () => main.close(),
  });

  // The page's chat stands in for the panel: while this workbench is attached,
  // focus moving to the page is focus on the panel, so the Edit menu and
  // routed keys act on the composer, not the editor that had focus before.
  const onPageFocus = () => {
    if (!attached || dead()) return;
    // A click focuses this page before React opens its menu. Keep the native
    // predecessor until the page confirms that the interaction opened no overlay.
    if (workbench.pane() !== 'panel') prePageFocus = workbench.focusedNativeContents();
    workbench.clearChromeFocus();
    workbench.setPane('panel');
  };
  main.webContents.on('focus', onPageFocus);

  // The page keeps its title; the shell page's <title> is not the window's.
  void shellView.webContents.loadFile(opts.shellHtml).catch((err: unknown) => {
    log(`[code-view] shell page failed to load: ${(err as Error)?.message ?? err}`);
  });

  function place(next: Rect | null) {
    const wasOn = !!bounds;
    bounds = next;
    if (dead()) return;
    if (!next || next.width <= 0 || next.height <= 0) {
      container.setVisible(false);
      workbench.layout();
      return;
    }
    container.setBounds(next);
    container.setVisible(true);
    const changed = !wasOn || next.width !== size.width || next.height !== size.height;
    size = { width: next.width, height: next.height };
    placeShellView();
    if (changed) workbench.layout();
  }

  function placeShellView() {
    shellView.setBounds(shellAt ?? { x: 0, y: 0, width: size.width, height: size.height });
  }

  return {
    attach() {
      if (dead() || attached) return;
      main.contentView.addChildView(container);
      attached = true;
      place(bounds);
      workbench.layout();
    },
    detach() {
      if (!attached) return;
      attached = false;
      overlayFocus = null;
      prePageFocus = null;
      if (!main.isDestroyed()) main.contentView.removeChildView(container);
      workbench.layout();
    },
    setBounds: place,
    showStatus: workbench.showStatus,
    setCookie: workbench.setCookie,
    loadEditor: (url) =>
      editorLayout ? editorLayout.load(url, workbench.loadEditor) : workbench.loadEditor(url),
    prepareClose: editorLayout
      ? async () => {
          editor.setVisible(false);
          await editorLayout.prepareClose();
        }
      : undefined,
    onRetry: workbench.onRetry,
    switchFocus: workbench.switchFocus,
    pageKey: (event: { preventDefault(): void }, input: KeyInput) =>
      workbench.onKey('panel')(event, input),
    toggleBrowser: (show?: boolean) => workbench.toggleBrowser(show),
    showAgentBrowser: workbench.showAgentBrowser,
    revealForAgent: workbench.revealForAgent,
    agentTurnStarted: workbench.agentTurnStarted,
    showChanges: workbench.showChanges,
    openInBrowser: workbench.openInBrowser,
    debugBrowser: workbench.debugBrowser,
    browserCapture: workbench.browserCapture,
    browserControl: workbench.browserControl,
    browserDebugger: workbench.browserDebugger,
    flowSecrets: workbench.flowSecrets,
    browserFrames: workbench.browserFrames,
    pane: workbench.pane,
    focusEditorView: workbench.focusEditorView,
    snapshot() {
      // Capture before an asynchronous image request or hiding moves focus to
      // the page. Preserve shell address-bar focus as well as browser/editor.
      const browser = workbench.debugBrowser()?.activeWebContents();
      const target = shellView.webContents.isFocused()
        ? shellView.webContents
        : editor.webContents.isFocused()
          ? editor.webContents
          : browser?.isFocused?.()
            ? browser
            : (prePageFocus ?? main.webContents);
      overlayFocus = () => {
        if (!dead() && attached && bounds && !target.isDestroyed()) target.focus();
      };
      return workbench.snapshot();
    },
    confirmPageFocus() {
      if (!dead() && attached && main.webContents.isFocused()) prePageFocus = null;
    },
    restoreOverlayFocus() {
      const restore = overlayFocus;
      overlayFocus = null;
      prePageFocus = null;
      restore?.();
    },
    dispose() {
      if (disposed) return;
      if (!main.isDestroyed()) main.webContents.removeListener('focus', onPageFocus);
      editorLayout?.dispose();
      workbench.dispose();
      if (attached && !main.isDestroyed()) main.contentView.removeChildView(container);
      attached = false;
      disposed = true;
      if (!shellView.webContents.isDestroyed()) shellView.webContents.close();
    },
  };
}
