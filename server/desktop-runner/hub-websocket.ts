/**
 * Hub endpoint desktop runners connect to: `/api/desktop-runner/ws`.
 *
 * Auth is the caller's personal `ahub_` key, offered as a WebSocket
 * subprotocol (see `shared/utils/desktopRunnerProtocol.ts`) and checked
 * before the upgrade is accepted. Only per-user keys are accepted: the global
 * break-glass key and JWTs carry no machine owner, and agents' per-session
 * spawn keys are not the user, so they get a 401. After
 * the upgrade the runner must send `hello` within `helloTimeoutMs`; the
 * connection is then registered under the key's user.
 *
 * There is no REST bootstrap for this socket, so the wire protocol is not in
 * the OpenAPI registry; `GET /api/desktop-runners` (routes/desktop-runners.ts)
 * is.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { claimUpgrade, isUpgradeClaimed } from '../upgrade-claim.js';
import { isAgentKeyName } from '../agent-key-name.js';
import {
  DESKTOP_RUNNER_CLOSE,
  DESKTOP_RUNNER_TURNED_OFF_REASON,
  DESKTOP_RUNNER_PROTOCOL_VERSION,
  DESKTOP_RUNNER_SUBPROTOCOL,
  DESKTOP_RUNNER_WS_PATH,
  encodeFrame,
  keyFromRunnerProtocols,
  parseRunnerToHubFrame,
  type HubToRunnerFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { DesktopRunnerRegistry, RunnerRegistration, RunnerTransport } from './registry.js';

export const DEFAULT_RUNNER_HELLO_TIMEOUT_MS = 10_000;
export const DEFAULT_RUNNER_PING_INTERVAL_MS = 30_000;
export const DEFAULT_RUNNER_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

export interface DesktopRunnerWebSocketDeps {
  registry: DesktopRunnerRegistry;
  /** Resolve a personal key to its user; null when unknown, revoked or expired. */
  verifyKey: (key: string) => { userId: string } | null;
  /** The Hub's per-machine epic worker cap, sent in `welcome` for the app to show. */
  defaultWorkerSessionCap?: () => number | null | undefined;
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  maxPayloadBytes?: number;
  logger?: { info: (m: string) => void; warn: (m: string) => void };
}

/**
 * The machine owner for a verified personal key, or null when the key may
 * not register a machine. Per-session spawn keys (`spawn:<sessionId>`) carry
 * the session owner's id but are held by that session's agent: registering
 * with one would put the agent in the owner's place, and a second connection
 * under the owner's machine id replaces the real one.
 */
export function desktopRunnerKeyOwner(
  verified: { userId: string; name: string } | null,
  userExists: (userId: string) => boolean,
): { userId: string } | null {
  if (!verified || isAgentKeyName(verified.name)) return null;
  return userExists(verified.userId) ? { userId: verified.userId } : null;
}

/** True for the runner path (query string and trailing slash allowed). */
export function isDesktopRunnerWebSocketPath(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const pathOnly = (rawUrl.split('?')[0] ?? '').replace(/\/+$/, '');
  return pathOnly === DESKTOP_RUNNER_WS_PATH;
}

function offeredProtocols(request: IncomingMessage): string[] {
  const header = request.headers['sec-websocket-protocol'];
  const raw = Array.isArray(header) ? header.join(',') : (header ?? '');
  return raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
}

/** WebSocket close reasons are capped at 123 UTF-8 bytes; `ws.close` throws past that. */
export const MAX_CLOSE_REASON_BYTES = 123;

/** Truncate a close reason to fit, without splitting a UTF-8 character. */
export function closeReason(reason: string): string {
  if (Buffer.byteLength(reason, 'utf8') <= MAX_CLOSE_REASON_BYTES) return reason;
  let out = '';
  for (const ch of reason) {
    if (Buffer.byteLength(out + ch, 'utf8') > MAX_CLOSE_REASON_BYTES) break;
    out += ch;
  }
  return out;
}

function denyUpgrade(socket: Duplex, statusLine: string): void {
  if (socket.destroyed) return;
  socket.write(`${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

export function attachDesktopRunnerWebSocket(
  server: Server,
  deps: DesktopRunnerWebSocketDeps,
): { wss: WebSocketServer; close(): void } {
  const logger = deps.logger ?? {
    info: (m: string) => console.info(m),
    warn: (m: string) => console.warn(m),
  };
  const helloTimeoutMs = deps.helloTimeoutMs ?? DEFAULT_RUNNER_HELLO_TIMEOUT_MS;
  const pingIntervalMs = deps.pingIntervalMs ?? DEFAULT_RUNNER_PING_INTERVAL_MS;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: deps.maxPayloadBytes ?? DEFAULT_RUNNER_MAX_PAYLOAD_BYTES,
    // Echo only the protocol name; the key protocol must never be selected.
    handleProtocols: (protocols) =>
      protocols.has(DESKTOP_RUNNER_SUBPROTOCOL) ? DESKTOP_RUNNER_SUBPROTOCOL : false,
  });

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (isUpgradeClaimed(request) || !isDesktopRunnerWebSocketPath(request.url)) return;
    claimUpgrade(request);
    const offered = offeredProtocols(request);
    if (!offered.includes(DESKTOP_RUNNER_SUBPROTOCOL)) {
      denyUpgrade(socket, 'HTTP/1.1 400 Bad Request');
      return;
    }
    const key = keyFromRunnerProtocols(offered);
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
      wss.emit('connection', ws, request, userId);
    });
  };
  server.on('upgrade', onUpgrade);

  wss.on('connection', (ws: WebSocket, _request: IncomingMessage, userId: string) => {
    let machineId: string | null = null;
    let registration: RunnerRegistration | null = null;
    const transport: RunnerTransport = {
      send(frame: HubToRunnerFrame) {
        if (ws.readyState !== WebSocket.OPEN) return false;
        ws.send(encodeFrame(frame));
        return true;
      },
      close(code, reason) {
        if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) return;
        try {
          ws.close(code, closeReason(reason));
        } catch {
          // A close that cannot be framed must still end the connection.
          ws.terminate();
        }
      },
    };

    const helloTimer = setTimeout(() => {
      if (!machineId) transport.close(DESKTOP_RUNNER_CLOSE.helloTimeout, 'No hello');
    }, helloTimeoutMs);
    helloTimer.unref?.();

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
      const parsed = parseRunnerToHubFrame(raw.toString());
      if (!parsed.ok) {
        if (!machineId) transport.close(DESKTOP_RUNNER_CLOSE.protocolError, parsed.error);
        else logger.warn(`[desktop-runner] dropped frame from ${machineId}: ${parsed.error}`);
        return;
      }
      const frame = parsed.frame;
      if (!machineId) {
        if (frame.type !== 'hello') {
          transport.close(DESKTOP_RUNNER_CLOSE.protocolError, 'Expected hello');
          return;
        }
        if (frame.protocolVersion !== DESKTOP_RUNNER_PROTOCOL_VERSION) {
          transport.close(
            DESKTOP_RUNNER_CLOSE.protocolError,
            `Protocol ${frame.protocolVersion} is not supported; this Hub speaks ${DESKTOP_RUNNER_PROTOCOL_VERSION}`,
          );
          return;
        }
        clearTimeout(helloTimer);
        machineId = frame.machineId;
        registration = deps.registry.register(
          {
            userId,
            machineId,
            machineName: frame.machineName,
            appVersion: frame.appVersion,
            folders: frame.folders,
            ...(frame.capabilities ? { capabilities: frame.capabilities } : {}),
            ...(frame.automatedTurns !== undefined ? { automatedTurns: frame.automatedTurns } : {}),
            ...(frame.workerSessionCap !== undefined
              ? { workerSessionCap: frame.workerSessionCap }
              : {}),
            ...(frame.reviewerEngine ? { reviewerEngine: frame.reviewerEngine } : {}),
          },
          transport,
        );
        const defaultCap = deps.defaultWorkerSessionCap?.();
        transport.send({
          type: 'welcome',
          protocolVersion: DESKTOP_RUNNER_PROTOCOL_VERSION,
          userId,
          ...(defaultCap ? { defaultWorkerSessionCap: defaultCap } : {}),
        });
        logger.info(`[desktop-runner] ${frame.machineName} (${machineId}) connected`);
        return;
      }
      if (frame.type === 'hello') return;
      if (frame.type === 'ping') {
        transport.send({ type: 'pong', at: frame.at });
        return;
      }
      if (frame.type === 'pong') return;
      // Bound to this connection: a replaced socket's late frames are dropped.
      registration?.handleFrame(frame);
    });

    ws.on('close', (_code: number, reason: Buffer) => {
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      registration?.unregister({
        turnedOff: reason?.toString('utf8') === DESKTOP_RUNNER_TURNED_OFF_REASON,
      });
    });
    ws.on('error', (err) => {
      logger.warn(`[desktop-runner] socket error: ${err.message}`);
    });
  });

  return {
    wss,
    close() {
      server.off('upgrade', onUpgrade);
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}
