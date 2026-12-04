/**
 * Bring up a Settings tab from main: Remote Hubs for the Automation menu, AI
 * providers for the Code mode editor, first-run setup for Help > Set Up Agent
 * Hub. These views live only in the app's own
 * local UI. When the main window shows it, the
 * tab opens in place. When it shows a remote Hub page (the usual view for
 * desktop-run sessions), the local UI opens in its own window so the Hub
 * page keeps its place, and the tab opens once that page has loaded.
 */

export const SETTINGS_VIEWS = [
  'settings:remote-hubs',
  'settings:ai-providers',
  'desktop-setup',
] as const;
export type SettingsView = (typeof SETTINGS_VIEWS)[number];

/** What the local UI listens for to switch views. */
export function openViewScript(view: SettingsView): string {
  return `window.dispatchEvent(new CustomEvent('agenthub:open-view', { detail: { view: '${view}' } }))`;
}

export const OPEN_REMOTE_HUBS_SCRIPT = openViewScript('settings:remote-hubs');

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

  const dispatch = (win: SettingsWindowLike, view: SettingsView, retries: number[]) => {
    const script = openViewScript(view);
    for (const ms of retries) {
      setTimer(() => {
        if (!win.isDestroyed()) void win.executeJavaScript(script).catch(() => {});
      }, ms);
    }
  };

  return async function open(
    view: SettingsView = 'settings:remote-hubs',
  ): Promise<'in-place' | 'local-window' | 'none'> {
    const main = deps.mainWindow();
    if (main && !main.isDestroyed() && deps.isLocalUi(main.getURL())) {
      raise(main);
      dispatch(main, view, [0]);
      return 'in-place';
    }
    if (localWindow && !localWindow.isDestroyed() && deps.isLocalUi(localWindow.getURL())) {
      raise(localWindow);
      dispatch(localWindow, view, [0]);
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
    dispatch(win, view, OPEN_REMOTE_HUBS_RETRY_MS);
    return 'local-window';
  };
}
