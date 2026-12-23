/**
 * The Agent browser inside the editor's Browser tab: a live view of the
 * Chromium the agent drives with its `browser` and `preview` tools (and the
 * scripts it runs), which is not one of this window's debug browser pages.
 * It is the web app's own Agent browser pane, loaded on its own page, so the
 * person can watch, click and answer a sign-in there as in Chat.
 *
 * The page belongs to the app, not to the agent: it lives in the app's own
 * session, never in the debug browser's tabs, so no agent tool reaches it.
 *
 * Watching keeps the agent's Chromium open on the server, so the page is
 * unloaded once it has been off screen for `HIDDEN_UNLOAD_MS` and loaded
 * again when it is next shown.
 */
import type { Rect } from './code-mode-layout.js';

export const HIDDEN_UNLOAD_MS = 10_000;

export interface LiveViewContents {
  loadURL(url: string): Promise<unknown>;
  focus(): void;
  reload(): void;
  close(): void;
  isDestroyed(): boolean;
  on(event: string, listener: (...args: any[]) => void): unknown;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
}

export interface LiveView {
  webContents: LiveViewContents;
  setBounds(bounds: Rect): void;
}

export interface AgentLiveViewDeps {
  createView(): LiveView;
  attach(view: LiveView): void;
  detach(view: LiveView): void;
  /** The live page's address; null when the app's page is not up. */
  url(): string | null;
  openExternal(url: string): void;
  onFocus(contents: LiveViewContents): void;
  onKey(event: { preventDefault(): void }, input: unknown): void;
  log?(message: string): void;
}

/** The address of the live page for a session, next to the app page at `appUrl`. */
export function agentLiveViewUrl(appUrl: string, sessionId: string): string | null {
  try {
    const url = new URL(appUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.search = '';
    url.hash = '';
    url.searchParams.set('agentBrowser', sessionId);
    return url.href;
  } catch {
    return null;
  }
}

export function createAgentLiveView(deps: AgentLiveViewDeps) {
  let view: LiveView | null = null;
  let attached = false;
  let open = false;
  let unloadTimer: ReturnType<typeof setTimeout> | null = null;

  const live = () => (view && !view.webContents.isDestroyed() ? view : null);

  function cancelUnload() {
    if (unloadTimer) clearTimeout(unloadTimer);
    unloadTimer = null;
  }

  function unload() {
    cancelUnload();
    const v = view;
    view = null;
    if (!v) return;
    if (attached) deps.detach(v);
    attached = false;
    if (!v.webContents.isDestroyed()) v.webContents.close();
  }

  function ensureView(): LiveView | null {
    const current = live();
    if (current) return current;
    unload();
    const url = deps.url();
    if (!url) return null;
    const v = deps.createView();
    const wc = v.webContents;
    wc.setWindowOpenHandler((details) => {
      deps.openExternal(details.url);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (event: { preventDefault(): void }) => event.preventDefault());
    wc.on('focus', () => deps.onFocus(wc));
    wc.on('before-input-event', deps.onKey);
    wc.loadURL(url).catch((err: unknown) => {
      deps.log?.(`[code-mode] agent browser failed to load: ${(err as Error)?.message ?? err}`);
    });
    view = v;
    return v;
  }

  return {
    isOpen: () => open,
    open() {
      open = true;
    },
    close() {
      open = false;
      unload();
    },
    /** Show it at `bounds`; null takes it off the screen. */
    setBounds(bounds: Rect | null) {
      if (open && bounds) {
        cancelUnload();
        const v = ensureView();
        if (!v) return;
        v.setBounds(bounds);
        if (!attached) deps.attach(v);
        attached = true;
        return;
      }
      const v = live();
      if (v && attached) deps.detach(v);
      attached = false;
      if (v && !unloadTimer) {
        unloadTimer = setTimeout(unload, HIDDEN_UNLOAD_MS);
        unloadTimer.unref?.();
      }
    },
    focus(): boolean {
      const v = live();
      if (!v || !attached) return false;
      v.webContents.focus();
      return true;
    },
    reload() {
      live()?.webContents.reload();
    },
    /** The page while it is on screen. */
    shownContents: () => (attached ? (live()?.webContents ?? null) : null),
    dispose() {
      open = false;
      unload();
    },
  };
}
