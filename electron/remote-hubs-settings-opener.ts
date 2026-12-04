/**
 * Bring up Settings, Remote Hubs from main (the Automation menu). The tab
 * lives only in the app's own local UI. When the main window shows it, the
 * tab opens in place. When it shows a remote Hub page (the usual view for
 * desktop-run sessions), the local UI opens in its own window so the Hub
 * page keeps its place, and the tab opens once that page has loaded.
 */

/** What the local UI listens for to switch views. */
export const OPEN_REMOTE_HUBS_SCRIPT =
  "window.dispatchEvent(new CustomEvent('agenthub:open-view', { detail: { view: 'settings:remote-hubs' } }))";

/**
 * The app mounts its listener after the page load event; a dispatch before
 * that is lost, so it is sent again a few times. Opening the tab twice is
 * harmless.
 */
export const OPEN_REMOTE_HUBS_RETRY_MS = [0, 500, 1500, 3000];

export interface SettingsWindowLike {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  getURL(): string;
  executeJavaScript(code: string): Promise<unknown>;
  /** Resolves once the page finished loading. */
  loadURL(url: string): Promise<unknown>;
}

export interface RemoteHubsSettingsOpenerDeps {
  /** The main window, created if it is closed. Null when it cannot be. */
  mainWindow(): SettingsWindowLike | null;
  isLocalUi(url: string): boolean;
  /** The local UI's address. */
  localUiUrl(): string;
  /** A new window for the local UI, not loaded yet. */
  createLocalWindow(): SettingsWindowLike;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

export function createRemoteHubsSettingsOpener(deps: RemoteHubsSettingsOpenerDeps) {
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  let localWindow: SettingsWindowLike | null = null;

  const raise = (win: SettingsWindowLike) => {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };

  const dispatch = (win: SettingsWindowLike, retries: number[]) => {
    for (const ms of retries) {
      setTimer(() => {
        if (!win.isDestroyed()) void win.executeJavaScript(OPEN_REMOTE_HUBS_SCRIPT).catch(() => {});
      }, ms);
    }
  };

  return async function open(): Promise<'in-place' | 'local-window' | 'none'> {
    const main = deps.mainWindow();
    if (main && !main.isDestroyed() && deps.isLocalUi(main.getURL())) {
      raise(main);
      dispatch(main, [0]);
      return 'in-place';
    }
    if (localWindow && !localWindow.isDestroyed() && deps.isLocalUi(localWindow.getURL())) {
      raise(localWindow);
      dispatch(localWindow, [0]);
      return 'local-window';
    }
    const win = deps.createLocalWindow();
    localWindow = win;
    raise(win);
    try {
      await win.loadURL(deps.localUiUrl());
    } catch {
      return 'none';
    }
    dispatch(win, OPEN_REMOTE_HUBS_RETRY_MS);
    return 'local-window';
  };
}
