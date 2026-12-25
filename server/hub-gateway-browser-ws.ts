/**
 * Desktop Hub gateway, agent-browser socket: the Agent browser pane of a Hub
 * session opens `/api/sessions/:id/browser/ws` on this local server, which has
 * no such session and would answer 404 forever (the pane then sits on
 * "Connecting..."). For a session that is not in the local DB while a project
 * is linked, this listener takes the upgrade and relays it to the session's
 * Hub as the signed-in user, frames passing through unchanged.
 *
 * The view-only socket of a Finalize QA run
 * (`/api/sessions/:id/finalize-qa/browser/ws`) is relayed the same way, also for
 * a desktop runner's copy of a Hub session: its Finalize runs on the Hub.
 *
 * A local session, including a desktop runner's copy of a Hub session, keeps
 * the local screencast listener. So does any upgrade carrying an agent
 * credential: the relay calls the Hub as the desktop's signed-in person, and
 * an agent on this machine must not watch or drive other Hub sessions with
 * that identity (the REST gateway keeps an agent's session calls local too). The key goes in the X-API-Key header on the
 * upstream upgrade, never in a URL.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import { parseBrowserScreencastWebSocketSessionId } from './browser-screencast-websocket.js';
import { parseQaWatchWebSocketSessionId } from './finalize/qa-watch-websocket.js';
import {
  gatewayTargets,
  HubGatewayError,
  resolveRoute,
  type GatewayTarget,
  type HubGatewayDeps,
} from './hub-gateway.js';
import { remoteHost } from './linked-remote.js';
import { getRemoteHubCredential } from './remote-hubs.js';
import { claimUpgrade, isUpgradeClaimed } from './upgrade-claim.js';

/** Above this many bytes buffered to the pane, Hub video frames are skipped. */
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const MAX_QUEUED_CLIENT_FRAMES = 64;
const UPSTREAM_HANDSHAKE_TIMEOUT_MS = 15_000;

export interface HubBrowserRoute {
  target: GatewayTarget;
  /** The Hub path of the session, e.g. `/api/sessions/<id>`. */
  path: string;
}

export interface HubGatewayBrowserWsDeps {
  /** Whether the id is a session in the local DB (those stay local). */
  hasLocalSession: (sessionId: string) => boolean;
  /** Whether a local session is this computer's copy of a Hub session. */
  isRunnerSession?: (sessionId: string) => boolean;
  /** Whether any project is linked to a Hub through the gateway. */
  hasGateway: () => boolean;
  /** The Hub that owns a session, or null when none does. */
  resolveSession: (sessionId: string) => Promise<HubBrowserRoute | null>;
  credential: (hubUrl: string) => Promise<{ key: string }>;
  handshakeTimeoutMs?: number;
}

export interface HubGatewayBrowserWsHandle {
  close(): void;
}

/** Wire the relay to the REST gateway's routing and the saved Hub sign-ins. */
export function hubGatewayBrowserWsDeps(deps: HubGatewayDeps): HubGatewayBrowserWsDeps {
  return {
    hasLocalSession: deps.hasLocalSession,
    isRunnerSession: deps.isRunnerSession,
    hasGateway: () => gatewayTargets(deps.getProjects).length > 0,
    resolveSession: async (sessionId) => {
      const route = await resolveRoute(
        deps,
        'GET',
        `/api/sessions/${encodeURIComponent(sessionId)}`,
        new URLSearchParams(),
        null,
      );
      return route ? { target: route.target, path: route.path } : null;
    },
    credential: (hubUrl) => getRemoteHubCredential(hubUrl),
  };
}

const AGENT_HUB_SESSION_ID_HEADER = 'x-agent-hub-session-id';

/**
 * Whether an upgrade comes from an agent rather than the desktop window. The
 * window sends no key header and, if anything, a login JWT as `token`; agents
 * hold API keys (`x-api-key`, a Bearer or `apiKey` query) or name their session.
 */
export function isAgentUpgrade(request: IncomingMessage): boolean {
  const h = request.headers;
  if (h['x-api-key'] || h.authorization || h[AGENT_HUB_SESSION_ID_HEADER]) return true;
  let params: URLSearchParams;
  try {
    params = new URL(request.url ?? '/', 'http://local').searchParams;
  } catch {
    return true;
  }
  if (params.has('apiKey')) return true;
  return params.getAll('token').some((t) => t.startsWith('ahub_'));
}

export function hubBrowserWsUrl(
  hubUrl: string,
  sessionPath: string,
  socket: 'browser' | 'finalize-qa/browser' = 'browser',
): string {
  return `${hubUrl.replace(/\/+$/, '').replace(/^http/i, 'ws')}${sessionPath}/${socket}/ws`;
}

/** A close code that may be sent on the wire; reserved ones become 1000. */
function sendableCloseCode(code: number): number {
  if (code >= 3000 && code <= 4999) return code;
  if (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) {
    return code;
  }
  return 1000;
}

function upstreamRejection(status: number, host: string): string {
  if (status === 401) return `Signed out of ${host}. Sign in again to watch this browser.`;
  if (status === 403) return `Browser tools are turned off for this session on ${host}.`;
  if (status === 404) return `${host} does not show this session's browser to you.`;
  return `${host} refused the browser connection (HTTP ${status}).`;
}

export function attachHubGatewayBrowserWs(
  server: Server,
  deps: HubGatewayBrowserWsDeps,
): HubGatewayBrowserWsHandle {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const handshakeTimeoutMs = deps.handshakeTimeoutMs ?? UPSTREAM_HANDSHAKE_TIMEOUT_MS;

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (isUpgradeClaimed(request)) return;
    const qaWatched = parseQaWatchWebSocketSessionId(request.url);
    const sessionId = qaWatched ?? parseBrowserScreencastWebSocketSessionId(request.url);
    if (!sessionId) return;
    if (isAgentUpgrade(request)) return;
    let local: boolean;
    try {
      const own =
        deps.hasLocalSession(sessionId) && !(qaWatched && deps.isRunnerSession?.(sessionId));
      local = own || !deps.hasGateway();
    } catch {
      local = true;
    }
    if (local) return;
    claimUpgrade(request);
    wss.handleUpgrade(request, socket, head, (client) =>
      relay(client, sessionId, qaWatched ? 'finalize-qa/browser' : 'browser'),
    );
  };

  function relay(
    client: WebSocket,
    sessionId: string,
    socket: 'browser' | 'finalize-qa/browser',
  ): void {
    const queue: Array<{ data: RawData; isBinary: boolean }> = [];
    let upstream: WebSocket | null = null;
    let clientClosed = false;

    // Shown in the pane, which keeps the socket so Reconnect retries it.
    const fail = (message: string) => {
      if (client.readyState !== WebSocket.OPEN) return;
      client.send(JSON.stringify({ type: 'error', code: 'hub_gateway', message }));
    };

    client.on('message', (data, isBinary) => {
      if (upstream?.readyState === WebSocket.OPEN) {
        upstream.send(data, { binary: isBinary });
      } else if (queue.length < MAX_QUEUED_CLIENT_FRAMES) {
        queue.push({ data, isBinary });
      }
    });
    client.on('close', () => {
      clientClosed = true;
      if (upstream && upstream.readyState !== WebSocket.CLOSED) upstream.terminate();
    });
    client.on('error', () => {});

    void (async () => {
      let route: HubBrowserRoute | null;
      try {
        route = await deps.resolveSession(sessionId);
      } catch (err) {
        fail(err instanceof HubGatewayError ? err.message : 'Could not reach the Hub.');
        return;
      }
      if (clientClosed) return;
      if (!route) {
        fail('This session was not found on this computer or a linked Hub.');
        return;
      }
      const host = remoteHost(route.target.link.hubUrl);
      let key: string;
      try {
        ({ key } = await deps.credential(route.target.link.hubUrl));
      } catch {
        fail(`Signed out of ${host}. Sign in again to watch this browser.`);
        return;
      }
      if (clientClosed) return;

      const up = new WebSocket(hubBrowserWsUrl(route.target.link.hubUrl, route.path, socket), {
        headers: { 'X-API-Key': key },
        handshakeTimeout: handshakeTimeoutMs,
        followRedirects: false,
        perMessageDeflate: false,
      });
      upstream = up;
      let rejected = false;
      up.on('unexpected-response', (_req, res) => {
        rejected = true;
        fail(upstreamRejection(res.statusCode ?? 0, host));
        res.resume();
        up.terminate();
      });
      up.on('error', () => {});
      up.on('open', () => {
        for (const q of queue.splice(0)) up.send(q.data, { binary: q.isBinary });
      });
      up.on('message', (data, isBinary) => {
        if (client.readyState !== WebSocket.OPEN) return;
        if (!isBinary && client.bufferedAmount > MAX_BUFFERED_BYTES) {
          const head = Buffer.isBuffer(data) ? data.toString('utf8', 0, 32) : '';
          if (head.startsWith('{"type":"frame"')) return;
        }
        client.send(data, { binary: isBinary });
      });
      up.on('close', (code, reason) => {
        if (rejected || clientClosed) return;
        // The pane reconnects with backoff after an unplanned close.
        if (client.readyState === WebSocket.OPEN) {
          client.close(sendableCloseCode(code), reason.toString().slice(0, 120));
        }
      });
    })();
  }

  server.on('upgrade', onUpgrade);
  return {
    close() {
      server.off('upgrade', onUpgrade);
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}
