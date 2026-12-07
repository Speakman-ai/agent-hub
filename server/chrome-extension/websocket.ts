/**
 * Hub endpoint the Agent Hub Chrome extension connects to:
 * `/api/chrome-extension/ws` (shared/utils/chromeExtensionProtocol.ts).
 *
 * Auth is the caller's personal `ahub_` key offered as a subprotocol and
 * checked before the upgrade is accepted. The global break-glass key and
 * JWTs name no user to own a browser, so they get a 401. After the upgrade
 * the extension must send `hello` within `helloTimeoutMs`; the socket is then
 * registered under the key's user.
 *
 * The extension keeps its service worker awake by sending a frame every
 * 20 s; the Hub pings too and drops a socket that stops answering.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { claimUpgrade, isUpgradeClaimed } from '../upgrade-claim.js';
import {
  CHROME_EXTENSION_CLOSE,
  CHROME_EXTENSION_PROTOCOL_VERSION,
  CHROME_EXTENSION_SUBPROTOCOL,
  CHROME_EXTENSION_WS_PATH,
  encodeChromeFrame,
  keyFromChromeExtensionProtocols,
  parseChromeExtensionToHubFrame,
  type HubToChromeExtensionFrame,
} from '../../shared/utils/chromeExtensionProtocol.js';
import { closeReason } from '../desktop-runner/hub-websocket.js';
import type {
  ChromeConnectionHandle,
  ChromeExtensionRegistry,
  ChromeTransport,
} from './registry.js';

export const DEFAULT_CHROME_HELLO_TIMEOUT_MS = 10_000;
export const DEFAULT_CHROME_PING_INTERVAL_MS = 30_000;
export const DEFAULT_CHROME_REVALIDATE_MS = 60_000;
/** A full-page screenshot is the largest result. */
export const DEFAULT_CHROME_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

export interface ChromeExtensionWebSocketDeps {
  registry: ChromeExtensionRegistry;
  /** Resolve a personal key to its user; null when unknown, revoked or expired. */
  verifyKey: (key: string) => { userId: string } | null;
  /**
   * Of the sessions a browser holds tab groups for, those that ended or are
   * not the user's; the Hub tells the browser to close their groups.
   */
  endedSessions?: (userId: string, sessionIds: string[]) => string[];
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  /**
   * How often an open socket rechecks its key, so a key that expired, or a
   * revocation this process was not told about, ends the connection.
   */
  revalidateMs?: number;
  maxPayloadBytes?: number;
  logger?: { info: (m: string) => void; warn: (m: string) => void };
}

export function isChromeExtensionWebSocketPath(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const pathOnly = (rawUrl.split('?')[0] ?? '').replace(/\/+$/, '');
  return pathOnly === CHROME_EXTENSION_WS_PATH;
}

function offeredProtocols(request: IncomingMessage): string[] {
  const header = request.headers['sec-websocket-protocol'];
  const raw = Array.isArray(header) ? header.join(',') : (header ?? '');
  return raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
}

function denyUpgrade(socket: Duplex, statusLine: string): void {
  if (socket.destroyed) return;
  socket.write(`${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

export function attachChromeExtensionWebSocket(
  server: Server,
  deps: ChromeExtensionWebSocketDeps,
): { wss: WebSocketServer; revalidate(): void; close(): void } {
  const logger = deps.logger ?? {
    info: (m: string) => console.info(m),
    warn: (m: string) => console.warn(m),
  };
  const helloTimeoutMs = deps.helloTimeoutMs ?? DEFAULT_CHROME_HELLO_TIMEOUT_MS;
  const pingIntervalMs = deps.pingIntervalMs ?? DEFAULT_CHROME_PING_INTERVAL_MS;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: deps.maxPayloadBytes ?? DEFAULT_CHROME_MAX_PAYLOAD_BYTES,
    // Echo only the protocol name; the key protocol must never be selected.
    handleProtocols: (protocols) =>
      protocols.has(CHROME_EXTENSION_SUBPROTOCOL) ? CHROME_EXTENSION_SUBPROTOCOL : false,
  });

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (isUpgradeClaimed(request) || !isChromeExtensionWebSocketPath(request.url)) return;
    claimUpgrade(request);
    const offered = offeredProtocols(request);
    if (!offered.includes(CHROME_EXTENSION_SUBPROTOCOL)) {
      denyUpgrade(socket, 'HTTP/1.1 400 Bad Request');
      return;
    }
    const key = keyFromChromeExtensionProtocols(offered);
    let verified: { userId: string } | null = null;
    try {
      verified = key ? deps.verifyKey(key) : null;
    } catch {
      verified = null;
    }
    if (!verified) {
      denyUpgrade(socket, 'HTTP/1.1 401 Unauthorized');
      return;
    }
    const userId = verified.userId;
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request, userId, key);
    });
  };
  server.on('upgrade', onUpgrade);

  const revalidateMs = deps.revalidateMs ?? DEFAULT_CHROME_REVALIDATE_MS;
  /** Every open socket's key check; run on a timer and on any revocation. */
  const checks = new Set<() => void>();

  wss.on('connection', (ws: WebSocket, _request: IncomingMessage, userId: string, key: string) => {
    let handle: ChromeConnectionHandle | null = null;
    const transport: ChromeTransport = {
      send(frame: HubToChromeExtensionFrame) {
        if (ws.readyState !== WebSocket.OPEN) return false;
        ws.send(encodeChromeFrame(frame));
        return true;
      },
      close(code, reason) {
        if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) return;
        try {
          ws.close(code, closeReason(reason));
        } catch {
          ws.terminate();
        }
      },
    };

    const helloTimer = setTimeout(() => {
      if (!handle) transport.close(CHROME_EXTENSION_CLOSE.helloTimeout, 'No hello');
    }, helloTimeoutMs);
    helloTimer.unref?.();

    // The key must stay valid for the life of the socket: revoked, expired
    // or its user gone, the browser is dropped and its ops fail as not connected.
    let revoked = false;
    const check = () => {
      if (revoked) return;
      let still: { userId: string } | null = null;
      try {
        still = deps.verifyKey(key);
      } catch {
        still = null;
      }
      if (still && still.userId === userId) return;
      revoked = true;
      handle?.unregister();
      transport.close(CHROME_EXTENSION_CLOSE.unauthorized, 'The key is no longer valid');
    };
    checks.add(check);
    const revalidateTimer = setInterval(check, revalidateMs);
    revalidateTimer.unref?.();

    let alive = true;
    const pingTimer = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      try {
        ws.ping();
      } catch {
        /* closing */
      }
    }, pingIntervalMs);
    pingTimer.unref?.();
    ws.on('pong', () => {
      alive = true;
    });

    ws.on('message', (raw: RawData) => {
      alive = true;
      const parsed = parseChromeExtensionToHubFrame(raw.toString());
      if (!parsed.ok) {
        if (!handle) transport.close(CHROME_EXTENSION_CLOSE.protocolError, parsed.error);
        else logger.warn(`[chrome-extension] dropped frame for ${userId}: ${parsed.error}`);
        return;
      }
      if (revoked) return;
      const frame = parsed.frame;
      if (!handle) {
        if (frame.type !== 'hello') {
          transport.close(CHROME_EXTENSION_CLOSE.protocolError, 'Expected hello');
          return;
        }
        if (frame.protocolVersion !== CHROME_EXTENSION_PROTOCOL_VERSION) {
          transport.close(
            CHROME_EXTENSION_CLOSE.protocolError,
            `Protocol ${frame.protocolVersion} is not supported; this Hub speaks ${CHROME_EXTENSION_PROTOCOL_VERSION}`,
          );
          return;
        }
        clearTimeout(helloTimer);
        handle = deps.registry.register(
          userId,
          {
            browserId: frame.browserId,
            browserName: frame.browserName,
            extensionVersion: frame.extensionVersion,
          },
          transport,
        );
        transport.send({
          type: 'welcome',
          protocolVersion: CHROME_EXTENSION_PROTOCOL_VERSION,
          userId,
        });
        // Groups of sessions archived or deleted while the browser was away.
        if (frame.sessions.length && deps.endedSessions) {
          let ended: string[] = [];
          try {
            ended = deps.endedSessions(userId, frame.sessions);
          } catch (err) {
            logger.warn(`[chrome-extension] session check failed: ${(err as Error).message}`);
          }
          for (const sessionId of ended) transport.send({ type: 'session-closed', sessionId });
        }
        logger.info(`[chrome-extension] ${frame.browserName} connected for ${userId}`);
        return;
      }
      if (frame.type === 'hello') return;
      handle.handleFrame(frame);
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      clearInterval(revalidateTimer);
      checks.delete(check);
      handle?.unregister();
    });
    ws.on('error', (err) => {
      logger.warn(`[chrome-extension] socket error: ${err.message}`);
    });
  });

  return {
    wss,
    revalidate() {
      for (const check of [...checks]) check();
    },
    close() {
      server.off('upgrade', onUpgrade);
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}
