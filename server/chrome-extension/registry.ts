/**
 * Which of a user's Chrome browsers are connected to this Hub, and the relay
 * of `chrome` tool ops to them.
 *
 * Connections are keyed by user, then by the extension's browser id, so a
 * reconnecting browser replaces its old socket. A session's ops go only to
 * browsers of the user who owns it; the caller passes that owner, never a
 * user named by the request. With several browsers connected the most
 * recently connected one answers.
 *
 * An op whose browser goes away (socket closed, replaced, or silent past its
 * deadline) resolves with the not-connected result instead of hanging the
 * turn, so a drop mid-session reads the same as no browser at all.
 */
import { EventEmitter } from 'node:events';
import {
  CHROME_EXTENSION_CLOSE,
  CHROME_NOT_CONNECTED_ERROR,
  type ChromeExtensionToHubFrame,
  type ChromeOpFrame,
  type HubToChromeExtensionFrame,
} from '../../shared/utils/chromeExtensionProtocol.js';
import type { DevtoolsRequest, DevtoolsResult } from '../../shared/utils/devtoolsTool.js';

export const CHROME_OP_TIMEOUT_MS = 30_000;

export interface ChromeTransport {
  send(frame: HubToChromeExtensionFrame): boolean;
  close(code: number, reason: string): void;
}

export interface ChromeBrowserInfo {
  browserId: string;
  browserName: string;
  extensionVersion: string;
  connectedAt: number;
}

interface Pending {
  op: string;
  resolve: (r: DevtoolsResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Connection {
  userId: string;
  info: ChromeBrowserInfo;
  transport: ChromeTransport;
  pending: Map<string, Pending>;
}

export interface ChromeConnectionHandle {
  /** A frame from this socket after `hello`. Frames of a replaced socket are dropped. */
  handleFrame(frame: ChromeExtensionToHubFrame): void;
  unregister(): void;
}

export function notConnectedResult(op: string): DevtoolsResult {
  return { ok: false, op, code: 'no_window', error: CHROME_NOT_CONNECTED_ERROR };
}

type Events = {
  connect: [{ userId: string; browserId: string }];
  disconnect: [{ userId: string; browserId: string }];
  'list-sessions': [{ userId: string; requestId: string; reply: ChromeTransport['send'] }];
};

export class ChromeExtensionRegistry extends EventEmitter<Events> {
  private readonly users = new Map<string, Map<string, Connection>>();
  private seq = 0;

  constructor(private readonly opts: { opTimeoutMs?: number; now?: () => number } = {}) {
    super();
  }

  register(
    userId: string,
    info: Omit<ChromeBrowserInfo, 'connectedAt'>,
    transport: ChromeTransport,
  ): ChromeConnectionHandle {
    const conn: Connection = {
      userId,
      info: { ...info, connectedAt: (this.opts.now ?? Date.now)() },
      transport,
      pending: new Map(),
    };
    const byBrowser = this.users.get(userId) ?? new Map<string, Connection>();
    const old = byBrowser.get(info.browserId);
    byBrowser.set(info.browserId, conn);
    this.users.set(userId, byBrowser);
    if (old) {
      this.failPending(old);
      old.transport.close(CHROME_EXTENSION_CLOSE.replaced, 'Replaced by a newer connection');
    }
    this.emit('connect', { userId, browserId: info.browserId });
    return {
      handleFrame: (frame) => {
        if (this.users.get(userId)?.get(info.browserId) !== conn) return;
        this.onFrame(conn, frame);
      },
      unregister: () => {
        this.failPending(conn);
        const map = this.users.get(userId);
        if (map?.get(info.browserId) !== conn) return;
        map.delete(info.browserId);
        if (map.size === 0) this.users.delete(userId);
        this.emit('disconnect', { userId, browserId: info.browserId });
      },
    };
  }

  isConnected(userId: string | null | undefined): boolean {
    return !!userId && (this.users.get(userId)?.size ?? 0) > 0;
  }

  browsersOf(userId: string): ChromeBrowserInfo[] {
    return [...(this.users.get(userId)?.values() ?? [])]
      .map((c) => c.info)
      .sort((a, b) => b.connectedAt - a.connectedAt);
  }

  /**
   * Run one devtools request on `ownerUserId`'s browser for `sessionId`.
   * Never rejects: every failure is a DevtoolsResult.
   */
  drive(
    ownerUserId: string | null | undefined,
    sessionId: string,
    action: DevtoolsRequest['action'],
    opts: {
      expectOrigin?: string | null;
      expectRequestUrl?: string;
      timeoutMs?: number;
      sessionName?: string;
    } = {},
  ): Promise<DevtoolsResult> {
    const op = String((action as { op?: unknown }).op ?? '');
    const conn = ownerUserId ? this.newest(ownerUserId) : null;
    if (!conn) return Promise.resolve(notConnectedResult(op));
    const id = `op-${++this.seq}`;
    return new Promise<DevtoolsResult>((resolve) => {
      const timeoutMs = opts.timeoutMs ?? this.opts.opTimeoutMs ?? CHROME_OP_TIMEOUT_MS;
      const timer = setTimeout(() => {
        if (!conn.pending.delete(id)) return;
        resolve({
          ok: false,
          op,
          code: 'timeout',
          error: `Your Chrome did not answer within ${Math.round(timeoutMs / 1000)} s.`,
        });
      }, timeoutMs);
      timer.unref?.();
      conn.pending.set(id, { op, resolve, timer });
      const frame: ChromeOpFrame = {
        type: 'op',
        id,
        request: {
          sessionId,
          action,
          ...(opts.expectOrigin !== undefined ? { expectOrigin: opts.expectOrigin } : {}),
          ...(opts.expectRequestUrl !== undefined
            ? { expectRequestUrl: opts.expectRequestUrl }
            : {}),
          ...(opts.sessionName ? { sessionName: opts.sessionName } : {}),
        },
      };
      if (!conn.transport.send(frame)) {
        clearTimeout(timer);
        conn.pending.delete(id);
        resolve(notConnectedResult(op));
      }
    });
  }

  /** Tell every browser of `userId` to close the session's tab group. */
  closeSession(userId: string | null | undefined, sessionId: string): void {
    if (!userId) return;
    for (const conn of this.users.get(userId)?.values() ?? []) {
      conn.transport.send({ type: 'session-closed', sessionId });
    }
  }

  /** Close every socket of a user (key revoked, user removed). */
  disconnectUser(userId: string, reason: string): void {
    for (const conn of [...(this.users.get(userId)?.values() ?? [])]) {
      conn.transport.close(CHROME_EXTENSION_CLOSE.unauthorized, reason);
    }
  }

  private newest(userId: string): Connection | null {
    let best: Connection | null = null;
    for (const c of this.users.get(userId)?.values() ?? []) {
      if (!best || c.info.connectedAt >= best.info.connectedAt) best = c;
    }
    return best;
  }

  private onFrame(conn: Connection, frame: ChromeExtensionToHubFrame): void {
    switch (frame.type) {
      case 'op-result': {
        const p = conn.pending.get(frame.id);
        if (!p) return;
        conn.pending.delete(frame.id);
        clearTimeout(p.timer);
        p.resolve(frame.result);
        return;
      }
      case 'ping':
        conn.transport.send({ type: 'pong', at: frame.at });
        return;
      case 'list-sessions':
        this.emit('list-sessions', {
          userId: conn.userId,
          requestId: frame.requestId,
          reply: (f) => conn.transport.send(f),
        });
        return;
      default:
        return;
    }
  }

  private failPending(conn: Connection): void {
    for (const [id, p] of [...conn.pending]) {
      conn.pending.delete(id);
      clearTimeout(p.timer);
      p.resolve(notConnectedResult(p.op));
    }
  }
}

export const chromeExtensionRegistry = new ChromeExtensionRegistry();
