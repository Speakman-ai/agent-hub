/**
 * Sign in to a remote Hub through the Hub's own login page.
 *
 * The page runs in its own window on a fresh in-memory session partition, so
 * it shares no cookies or storage with the app window. Its preload
 * (`hub-login-preload.cjs`) gives the Hub UI only `saveAuthToken`, which the
 * Hub's login code already calls after a successful login. The JWT it hands
 * over is resolved to the caller in memory, never written anywhere, and the
 * window closes.
 */
import { normalizeRemoteBase } from './remote-connection-probe.js';
import { urlOrigin } from './remote-auth-scope.js';

export const HUB_LOGIN_TOKEN_CHANNEL = 'hub-login:save-auth-token';

/**
 * Main's own deadline. The local server waits 10 minutes for the whole add;
 * this leaves room after it for a busy wait (60s) and the mint chain (~50s).
 */
export const HUB_LOGIN_TIMEOUT_MS = 7 * 60_000;

export class HubLoginError extends Error {
  constructor(
    readonly code: 'cancelled' | 'timeout' | 'busy' | 'invalid_url' | 'unavailable',
    message: string,
  ) {
    super(message);
  }
}

interface NavEvent {
  preventDefault(): void;
}

/** The parts of a BrowserWindow this module uses. */
export interface LoginWindowLike {
  loadURL(url: string): Promise<unknown>;
  close(): void;
  focus(): void;
  isDestroyed(): boolean;
  on(event: 'closed', listener: () => void): unknown;
  webContents: {
    id: number;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
    on(
      event: 'will-navigate' | 'will-redirect',
      listener: (event: NavEvent, url: string, ...rest: unknown[]) => void,
    ): unknown;
  };
}

export interface HubLoginWindowDeps {
  createWindow(opts: { partition: string; title: string }): LoginWindowLike;
  openExternal(url: string): void;
  /** Drop the partition's cookies and storage once the window is gone. */
  clearPartition?(partition: string): void;
  timeoutMs?: number;
  /** Unique part of each window's partition name. */
  nextId?: () => string;
}

interface TokenEvent {
  sender: { id: number };
  senderFrame?: { origin?: string; parent?: unknown } | null;
}

interface PendingLogin {
  base: string;
  origin: string;
  win: LoginWindowLike;
  settle(result: { token: string } | { error: HubLoginError }): void;
}

/**
 * The window stays on the Hub's origin. The Hub's login is its own page
 * (password, then MFA), with no third-party identity provider; a page off
 * that origin opens in the default browser and the window stays put, so the
 * person can still sign in here or close it.
 */
export function isAllowedLoginNavigation(url: string, hubOrigin: string): boolean {
  return urlOrigin(url) === hubOrigin;
}

export function createHubLoginWindows(deps: HubLoginWindowDeps) {
  const timeoutMs = deps.timeoutMs ?? HUB_LOGIN_TIMEOUT_MS;
  let counter = 0;
  const nextId = deps.nextId ?? (() => `${Date.now().toString(36)}-${++counter}`);
  // One login window per Hub URL, keyed by the window's webContents id.
  const byContents = new Map<number, PendingLogin>();

  function openFor(base: string): PendingLogin | null {
    for (const p of byContents.values()) if (p.base === base) return p;
    return null;
  }

  /** Open the Hub's login page; resolves with the JWT the Hub UI saves. */
  function signIn(rawUrl: unknown): Promise<string> {
    const base = normalizeRemoteBase(rawUrl);
    const origin = base ? urlOrigin(base) : null;
    if (!base || !origin) {
      return Promise.reject(new HubLoginError('invalid_url', 'Enter a valid http(s) Hub URL.'));
    }
    const existing = openFor(base);
    if (existing) {
      if (!existing.win.isDestroyed()) existing.win.focus();
      return Promise.reject(
        new HubLoginError('busy', 'A sign-in window for this Hub is already open.'),
      );
    }

    const partition = `hub-login:${nextId()}`;
    let win: LoginWindowLike;
    try {
      win = deps.createWindow({ partition, title: `Sign in to ${origin}` });
    } catch (err) {
      return Promise.reject(
        new HubLoginError('unavailable', (err as Error)?.message || 'Could not open a window.'),
      );
    }
    const contentsId = win.webContents.id;

    return new Promise<string>((resolve, reject) => {
      let done = false;
      const timer = setTimeout(
        () =>
          settle({
            error: new HubLoginError('timeout', 'The sign-in window was open too long. Try again.'),
          }),
        timeoutMs,
      );
      timer.unref?.();

      function settle(result: { token: string } | { error: HubLoginError }) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        byContents.delete(contentsId);
        if (!win.isDestroyed()) win.close();
        try {
          deps.clearPartition?.(partition);
        } catch {}
        if ('token' in result) resolve(result.token);
        else reject(result.error);
      }

      byContents.set(contentsId, { base, origin, win, settle });

      win.on('closed', () =>
        settle({ error: new HubLoginError('cancelled', 'The sign-in window was closed.') }),
      );
      win.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:/i.test(url)) deps.openExternal(url);
        return { action: 'deny' };
      });
      const guardNav = (event: NavEvent, url: string) => {
        if (isAllowedLoginNavigation(url, origin)) return;
        event.preventDefault();
        if (/^https?:/i.test(url)) deps.openExternal(url);
      };
      win.webContents.on('will-navigate', guardNav);
      win.webContents.on('will-redirect', guardNav);

      win.loadURL(base).catch((err: unknown) => {
        // A navigation the guard stopped also rejects loadURL; only a failed
        // first load of the Hub itself ends the sign-in.
        if (done) return;
        const message = (err as Error)?.message || 'The Hub did not load.';
        if (/ERR_ABORTED/.test(message)) return;
        settle({ error: new HubLoginError('unavailable', `The Hub did not load: ${message}`) });
      });
    });
  }

  /**
   * Handle the login window's `saveAuthToken`. Only a token from the Hub's
   * own top frame counts; a clear (null) or anything else is ignored.
   */
  function receiveToken(event: TokenEvent, record: unknown): boolean {
    const pending = byContents.get(event.sender.id);
    if (!pending) return false;
    const frame = event.senderFrame;
    if (!frame || frame.parent || frame.origin !== pending.origin) return false;
    const token =
      record && typeof record === 'object' ? (record as { token?: unknown }).token : null;
    if (typeof token !== 'string' || !token) return false;
    pending.settle({ token });
    return true;
  }

  /** Close every open login window (app quit). */
  function closeAll(): void {
    for (const p of [...byContents.values()]) {
      p.settle({ error: new HubLoginError('cancelled', 'The app is closing.') });
    }
  }

  return {
    signIn,
    receiveToken,
    closeAll,
    isOpen: (url: unknown) => !!openFor(normalizeRemoteBase(url) ?? ''),
  };
}

export type HubLoginWindows = ReturnType<typeof createHubLoginWindows>;
