/**
 * Watch the browser of the QA run that tests a session's own Finalize run.
 *
 * Route: `/api/sessions/:sessionId/finalize-qa/browser/ws`, where the id is the
 * session being finalized, not the hidden QA session. Who may read that session
 * may watch. The server picks the QA session itself, only ever one testing this
 * session's running Finalize run, and moves on to the second attempt's session
 * when that starts.
 *
 * It only sends. Client frames are `{type:'attach', maxWidth?, maxHeight?,
 * quality?}` and `{type:'detach'}`; anything else gets a `view_only` error and
 * goes nowhere. Server frames are the `state`, `frame`, `detached` and `error`
 * of the Agent browser socket. URLs are cut to their path: the origin is an
 * address inside the runner network.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { z } from 'zod';
import { authenticateWsDetailed, type WsAuthResult } from '../auth.js';
import {
  attachBrowserScreencastViewer,
  SCREENCAST_MAX_DIMENSION,
  SCREENCAST_MIN_DIMENSION,
  type ScreencastState,
  type ScreencastViewer,
} from '../browser-screencast.js';
import {
  authOwnerRequest,
  DEFAULT_BROWSER_WS_ATTACH_TIMEOUT_MS,
  DEFAULT_BROWSER_WS_MAX_BUFFERED_BYTES,
  denyUpgrade,
} from '../browser-screencast-websocket.js';
import { userCanReadSession, type OwnerResolvable } from '../session-ownership.js';
import { isUpgradeClaimed } from '../upgrade-claim.js';
import { subscribeFinalizeQaProgress } from './qa-progress.js';

const PATH_RE = /^\/api\/sessions\/([^/]+)\/finalize-qa\/browser\/ws\/?$/;
const MAX_PAYLOAD_BYTES = 4 * 1024;

const Dim = z.number().int().min(SCREENCAST_MIN_DIMENSION).max(SCREENCAST_MAX_DIMENSION);
const AttachFrame = z
  .object({
    type: z.literal('attach'),
    maxWidth: Dim.optional(),
    maxHeight: Dim.optional(),
    quality: z.number().int().min(10).max(100).optional(),
  })
  .strict();

export function parseQaWatchWebSocketSessionId(rawUrl: string | undefined): string | null {
  const match = PATH_RE.exec(rawUrl?.split('?')[0] ?? '');
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export interface QaWatchWebSocketDeps {
  sessionExists: (sessionId: string) => boolean;
  /** `watchableQaSession` of the active organization. */
  qaSessionOf: (sessionId: string) => string | null;
  authenticate?: (request: IncomingMessage) => WsAuthResult;
  canRead?: (req: OwnerResolvable, sessionId: string) => boolean;
  attachViewer?: (qaSessionId: string, viewer: ScreencastViewer) => () => void;
  subscribe?: (listener: (sessionId: string) => void) => () => void;
}

const WAITING: ScreencastState = { status: 'waiting', url: null, viewport: null, surface: null };

function pathOf(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return null;
  }
}

export function attachQaWatchWebSocket(
  server: Server,
  deps: QaWatchWebSocketDeps,
): { close(): void } {
  const authenticate = deps.authenticate ?? authenticateWsDetailed;
  const canRead = deps.canRead ?? userCanReadSession;
  const attachViewer = deps.attachViewer ?? attachBrowserScreencastViewer;
  const subscribe = deps.subscribe ?? subscribeFinalizeQaProgress;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (isUpgradeClaimed(request)) return;
    const sessionId = parseQaWatchWebSocketSessionId(request.url);
    if (!sessionId) return;
    const auth = authenticate(request);
    if (!auth.ok) return denyUpgrade(socket, 'HTTP/1.1 401 Unauthorized');
    if (!deps.sessionExists(sessionId) || !canRead(authOwnerRequest(auth), sessionId)) {
      return denyUpgrade(socket, 'HTTP/1.1 404 Not Found');
    }
    wss.handleUpgrade(request, socket, head, (ws) => watch(ws, sessionId));
  };

  function watch(ws: WebSocket, sessionId: string): void {
    const viewerId = randomUUID();
    let options: Pick<ScreencastViewer, 'maxWidth' | 'maxHeight' | 'quality'> | null = null;
    let shown: { qaSessionId: string; detach: () => void } | null = null;

    const send = (frame: Record<string, unknown>): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      // A slow viewer sees fewer frames rather than a growing delay.
      if (frame.type === 'frame' && ws.bufferedAmount > DEFAULT_BROWSER_WS_MAX_BUFFERED_BYTES) {
        return;
      }
      ws.send(JSON.stringify(frame), () => {});
    };
    const sendError = (code: string, message: string) => send({ type: 'error', code, message });

    const drop = (): void => {
      const s = shown;
      shown = null;
      s?.detach();
    };

    /** Show the QA session testing now, if it is not the one shown. */
    const follow = (): void => {
      if (!options) return;
      const qaSessionId = deps.qaSessionOf(sessionId);
      if (shown && shown.qaSessionId === qaSessionId) return;
      const wasShown = shown !== null;
      drop();
      if (!qaSessionId) {
        send({ type: 'state', ...WAITING, ...(wasShown ? { status: 'closed' } : {}) });
        return;
      }
      const mine = { qaSessionId, detach: () => {} };
      shown = mine;
      mine.detach = attachViewer(qaSessionId, {
        id: viewerId,
        ...options,
        onFrame: (f) => {
          if (shown === mine) send({ type: 'frame', ...f, url: pathOf(f.url) });
        },
        onState: (s) => {
          if (shown === mine) send({ type: 'state', ...s, url: pathOf(s.url) });
        },
      });
    };

    const attachTimer = setTimeout(() => {
      if (options) return;
      sendError('attach_timeout', 'Attach frame not received in time');
      ws.close(1008, 'Attach timeout');
    }, DEFAULT_BROWSER_WS_ATTACH_TIMEOUT_MS);
    attachTimer.unref?.();
    const unsubscribe = subscribe((id) => {
      if (id === sessionId) follow();
    });

    ws.on('message', (raw: RawData, isBinary: boolean) => {
      let frame: unknown = null;
      try {
        frame = isBinary ? null : JSON.parse(raw.toString());
      } catch {
        /* answered below */
      }
      const type = (frame as { type?: unknown } | null)?.type;
      if (type === 'detach') {
        options = null;
        drop();
        send({ type: 'detached' });
        return;
      }
      if (type !== 'attach') {
        sendError('view_only', 'This browser is running a QA test, so it can only be watched.');
        return;
      }
      const parsed = AttachFrame.safeParse(frame);
      if (!parsed.success) return sendError('invalid_frame', 'Attach frame is not valid');
      clearTimeout(attachTimer);
      if (options) return sendError('already_attached', 'This connection is already attached');
      const { type: _type, ...rest } = parsed.data;
      options = rest;
      follow();
    });
    ws.on('close', () => {
      clearTimeout(attachTimer);
      unsubscribe();
      drop();
    });
    ws.on('error', () => {});
  }

  server.on('upgrade', onUpgrade);
  return {
    close: () => {
      server.off('upgrade', onUpgrade);
      for (const client of wss.clients) client.close(1001, 'Server shutting down');
      wss.close();
    },
  };
}
