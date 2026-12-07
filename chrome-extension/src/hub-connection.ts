/**
 * The extension's socket to its Hub (shared/utils/chromeExtensionProtocol.ts).
 *
 * The extension always dials out; the Hub never opens a connection.
 *
 * - Keepalive: a `ping` every 20 s while open. Since Chrome 116 WebSocket
 *   traffic resets the service worker's idle timer, so an open socket keeps
 *   the worker alive. An alarm in background.ts wakes a worker Chrome
 *   stopped anyway, and `ensure()` reconnects it.
 * - Reconnect with backoff (1 s up to 60 s, with jitter) after any close,
 *   except when the Hub said the key is no longer valid or another socket of
 *   this browser replaced this one: then it waits for `ensure()` after new
 *   settings or a wake-up.
 */
import {
  CHROME_EXTENSION_CLOSE,
  CHROME_EXTENSION_KEEPALIVE_MS,
  CHROME_EXTENSION_PROTOCOL_VERSION,
  CHROME_EXTENSION_SUBPROTOCOL,
  CHROME_EXTENSION_WS_PATH,
  chromeExtensionKeyProtocol,
  encodeChromeFrame,
  parseHubToChromeExtensionFrame,
  type ChromeExtensionToHubFrame,
  type HubToChromeExtensionFrame,
} from '../../shared/utils/chromeExtensionProtocol.js';

export const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10_000, 30_000, 60_000] as const;

export interface HubSettings {
  hubUrl: string;
  apiKey: string;
  browserId: string;
}

export type HubConnectionState =
  | { state: 'signed_out' }
  | { state: 'connecting'; hubUrl: string }
  | { state: 'connected'; hubUrl: string; userId: string }
  | { state: 'offline'; hubUrl: string; retryInMs: number | null; reason: string };

export interface SocketLike {
  readonly readyState: number;
  readonly protocol: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface HubConnectionDeps {
  createSocket(url: string, protocols: string[]): SocketLike;
  loadSettings(): Promise<HubSettings | null>;
  browserName: () => string;
  extensionVersion: string;
  /** Sessions this browser holds tab groups for, sent in `hello`. */
  sessions: () => string[];
  onFrame(frame: HubToChromeExtensionFrame): void;
  onState?(state: HubConnectionState): void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
  random?: () => number;
  now?: () => number;
  log?: (m: string) => void;
}

const OPEN = 1;

/** `https://hub.example.com/base` → `wss://hub.example.com/base/api/chrome-extension/ws`. */
export function socketUrlFor(hubUrl: string): string {
  const u = new URL(hubUrl);
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw new Error('The Hub URL must be http(s).');
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = `${u.pathname.replace(/\/+$/, '')}${CHROME_EXTENSION_WS_PATH}`;
  u.search = '';
  u.hash = '';
  return u.toString();
}

export class HubConnection {
  private socket: SocketLike | null = null;
  private retryTimer: unknown = null;
  private keepalive: unknown = null;
  private attempt = 0;
  private stopped = true;
  /** No reconnect until `ensure()`: the key was refused or another socket took over. */
  private parked = false;
  private current: HubConnectionState = { state: 'signed_out' };

  constructor(private readonly deps: HubConnectionDeps) {}

  get state(): HubConnectionState {
    return this.current;
  }

  /** Connect unless already connected or connecting; clears a parked state. */
  async ensure(): Promise<void> {
    this.stopped = false;
    this.parked = false;
    if (this.socket || this.retryTimer !== null) return;
    await this.connect();
  }

  /** A wake-up (alarm, worker start): connect again unless parked or already up. */
  async wake(): Promise<void> {
    if (this.parked) return;
    await this.ensure();
  }

  /** Drop the socket and connect again with the current settings. */
  async restart(): Promise<void> {
    this.stop();
    this.attempt = 0;
    await this.ensure();
  }

  stop(): void {
    this.stopped = true;
    this.clearRetry();
    this.stopKeepalive();
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.onclose = null;
      try {
        s.close(1000, 'Stopped');
      } catch {}
    }
  }

  send(frame: ChromeExtensionToHubFrame): boolean {
    const s = this.socket;
    if (!s || s.readyState !== OPEN) return false;
    s.send(encodeChromeFrame(frame));
    return true;
  }

  private setState(next: HubConnectionState): void {
    this.current = next;
    this.deps.onState?.(next);
  }

  private async connect(): Promise<void> {
    const settings = await this.deps.loadSettings();
    if (this.stopped || this.socket) return;
    if (!settings?.hubUrl || !settings.apiKey) {
      this.setState({ state: 'signed_out' });
      return;
    }
    let url: string;
    try {
      url = socketUrlFor(settings.hubUrl);
    } catch (err) {
      this.setState({
        state: 'offline',
        hubUrl: settings.hubUrl,
        retryInMs: null,
        reason: (err as Error).message,
      });
      return;
    }
    this.setState({ state: 'connecting', hubUrl: settings.hubUrl });
    let socket: SocketLike;
    try {
      socket = this.deps.createSocket(url, [
        CHROME_EXTENSION_SUBPROTOCOL,
        chromeExtensionKeyProtocol(settings.apiKey),
      ]);
    } catch (err) {
      this.scheduleRetry(settings.hubUrl, (err as Error).message);
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.send({
        type: 'hello',
        protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
        browserId: settings.browserId,
        browserName: this.deps.browserName(),
        extensionVersion: this.deps.extensionVersion,
        sessions: this.deps.sessions(),
      });
      this.startKeepalive();
    };
    socket.onmessage = (ev) => {
      if (this.socket !== socket) return;
      const parsed = parseHubToChromeExtensionFrame(String(ev.data));
      if (!parsed.ok) {
        this.deps.log?.(`[chrome] dropped frame: ${parsed.error}`);
        return;
      }
      const frame = parsed.frame;
      if (frame.type === 'welcome') {
        this.attempt = 0;
        this.setState({ state: 'connected', hubUrl: settings.hubUrl, userId: frame.userId });
        return;
      }
      if (frame.type === 'ping') {
        this.send({ type: 'pong', at: frame.at });
        return;
      }
      if (frame.type === 'pong') return;
      this.deps.onFrame(frame);
    };
    socket.onerror = () => {};
    socket.onclose = (ev) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopKeepalive();
      if (this.stopped) return;
      if (
        ev.code === CHROME_EXTENSION_CLOSE.unauthorized ||
        ev.code === CHROME_EXTENSION_CLOSE.replaced
      ) {
        this.parked = true;
        this.setState({
          state: 'offline',
          hubUrl: settings.hubUrl,
          retryInMs: null,
          reason:
            ev.code === CHROME_EXTENSION_CLOSE.unauthorized
              ? 'The Hub no longer accepts this sign-in. Sign in again.'
              : 'Another connection from this browser took over.',
        });
        return;
      }
      this.scheduleRetry(
        settings.hubUrl,
        ev.reason ||
          (ev.code === 1006
            ? 'Could not reach the Hub, or it refused the sign-in.'
            : `Closed (${ev.code}).`),
      );
    };
  }

  private scheduleRetry(hubUrl: string, reason: string): void {
    if (this.stopped || this.parked) return;
    const base = RECONNECT_DELAYS_MS[Math.min(this.attempt, RECONNECT_DELAYS_MS.length - 1)];
    this.attempt++;
    const delay = Math.round(base * (0.8 + 0.4 * (this.deps.random ?? Math.random)()));
    this.setState({ state: 'offline', hubUrl, retryInMs: delay, reason });
    this.clearRetry();
    this.retryTimer = (this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryTimer === null) return;
    (this.deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(
      this.retryTimer,
    );
    this.retryTimer = null;
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    const now = this.deps.now ?? Date.now;
    this.keepalive = (this.deps.setInterval ?? ((fn, ms) => setInterval(fn, ms)))(
      () => void this.send({ type: 'ping', at: now() }),
      CHROME_EXTENSION_KEEPALIVE_MS,
    );
  }

  private stopKeepalive(): void {
    if (this.keepalive === null) return;
    (this.deps.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>)))(
      this.keepalive,
    );
    this.keepalive = null;
  }
}
