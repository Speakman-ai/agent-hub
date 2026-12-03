/**
 * Electron main's end of the editor bridge (see code-mode-editor-protocol.ts).
 *
 * One HTTP server on 127.0.0.1, started on the first Code mode window. Each
 * window registers for a random token that names its session; closing the
 * window revokes it. Requests without a known token, or that come from a
 * browser page (an Origin header, or a Host other than our loopback
 * address), are refused before the body is read.
 */
import { randomBytes, timingSafeEqual } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import {
  EDITOR_BRIDGE_ENV,
  EDITOR_BRIDGE_MAX_BODY_BYTES,
  EDITOR_BRIDGE_PATH,
  parseEditorBridgeRequest,
  shortCardId,
  type EditorBridgeResponse,
  type EditorPanelTab,
  type EditorSessionContext,
} from './code-mode-editor-protocol.js';

const LOOPBACK = '127.0.0.1';

export interface EditorBridgeTarget {
  sessionId: string;
  hubUrl: string;
  projectId: string;
}

export interface EditorBridgeDeps {
  /** Focus the session's window with its panel on `tab`; false when it has no window. */
  focusPanelTab(sessionId: string, tab: EditorPanelTab): boolean;
  loadContext(target: EditorBridgeTarget): Promise<EditorSessionContext>;
  log?: (message: string) => void;
  newToken?: () => string;
}

export interface EditorBridgeRegistration {
  /** Env for code-server; resolves once the bridge is listening. */
  env: Promise<Record<string, string>>;
  revoke(): void;
}

export interface EditorBridgeReply {
  status: number;
  body: EditorBridgeResponse;
}

function fail(
  status: number,
  error: Extract<EditorBridgeResponse, { ok: false }>['error'],
  message: string,
): EditorBridgeReply {
  return { status, body: { ok: false, error, message } };
}

function sameToken(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? '');
  return match ? match[1] : null;
}

export function createEditorBridge(deps: EditorBridgeDeps) {
  const log = deps.log ?? (() => {});
  const newToken = deps.newToken ?? (() => randomBytes(32).toString('hex'));
  const registrations = new Map<string, EditorBridgeTarget>();
  let server: http.Server | null = null;
  let listening: Promise<number> | null = null;

  function targetFor(token: string | null): EditorBridgeTarget | null {
    if (!token) return null;
    for (const [known, target] of registrations) {
      if (sameToken(known, token)) return target;
    }
    return null;
  }

  /** Handle one message; exported through the bridge for tests. */
  async function handle(token: string | null, raw: unknown): Promise<EditorBridgeReply> {
    const target = targetFor(token);
    if (!target) return fail(401, 'unauthorized', 'Missing or unknown bridge token.');
    const parsed = parseEditorBridgeRequest(raw);
    if (!parsed.ok) return fail(400, 'bad-request', parsed.message);
    const msg = parsed.value;
    if (msg.type === 'context') {
      try {
        return { status: 200, body: { ok: true, context: await deps.loadContext(target) } };
      } catch (err) {
        return fail(502, 'unavailable', `Could not reach the Hub: ${errorText(err)}`);
      }
    }
    if (msg.tab === 'epic') {
      // When the Hub can't be reached, open the tab anyway; the panel says if there is no epic.
      const context = await deps.loadContext(target).catch(() => null);
      if (context && !context.epicId) {
        return fail(409, 'no-epic', 'This session is not linked to an epic.');
      }
    }
    if (!deps.focusPanelTab(target.sessionId, msg.tab)) {
      return fail(404, 'no-window', 'The Code mode window for this session is closed.');
    }
    return { status: 200, body: { ok: true } };
  }

  async function onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (reply: EditorBridgeReply) => {
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    };
    const port = (server?.address() as AddressInfo | null)?.port;
    if (
      req.method !== 'POST' ||
      req.url !== EDITOR_BRIDGE_PATH ||
      req.headers.origin !== undefined ||
      req.headers.host !== `${LOOPBACK}:${port}`
    ) {
      send(fail(403, 'unauthorized', 'Not an editor bridge request.'));
      req.resume();
      return;
    }
    const token = bearerToken(req.headers.authorization);
    if (!targetFor(token)) {
      send(fail(401, 'unauthorized', 'Missing or unknown bridge token.'));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > EDITOR_BRIDGE_MAX_BODY_BYTES) {
        send(fail(413, 'bad-request', 'Message too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      send(fail(400, 'bad-request', 'Body is not JSON.'));
      return;
    }
    send(await handle(token, body));
  }

  function listen(): Promise<number> {
    listening ??= new Promise<number>((resolve, reject) => {
      const s = http.createServer((req, res) => {
        onRequest(req, res).catch((err: unknown) => {
          log(`[editor-bridge] ${errorText(err)}`);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });
      s.on('error', reject);
      s.listen(0, LOOPBACK, () => {
        server = s;
        s.unref();
        resolve((s.address() as AddressInfo).port);
      });
    }).catch((err: unknown) => {
      listening = null;
      throw err;
    });
    return listening;
  }

  function register(target: EditorBridgeTarget): EditorBridgeRegistration {
    const token = newToken();
    registrations.set(token, target);
    return {
      env: listen().then((port) => ({
        [EDITOR_BRIDGE_ENV.port]: String(port),
        [EDITOR_BRIDGE_ENV.token]: token,
        [EDITOR_BRIDGE_ENV.sessionId]: target.sessionId,
      })),
      revoke: () => {
        registrations.delete(token);
      },
    };
  }

  function close(): Promise<void> {
    registrations.clear();
    const s = server;
    server = null;
    listening = null;
    return new Promise((resolve) => (s ? s.close(() => resolve()) : resolve()));
  }

  return { register, handle, close, port: () => (server?.address() as AddressInfo | null)?.port };
}

export type EditorBridge = ReturnType<typeof createEditorBridge>;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reads the session's linked card and epic from its Hub with the stored key.
 * Only Hub data comes back; nothing from the laptop is sent.
 */
export function createHubSessionContextLoader(deps: {
  getKey(hubUrl: string): string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}) {
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;

  async function getJson(url: string, key: string): Promise<Record<string, unknown>> {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'X-API-Key': key },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    const body = (await res.json()) as unknown;
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  }

  return async function loadContext(target: EditorBridgeTarget): Promise<EditorSessionContext> {
    const key = deps.getKey(target.hubUrl);
    const base = `${target.hubUrl.replace(/\/+$/, '')}/api/sessions/${encodeURIComponent(
      target.sessionId,
    )}`;
    const [session, summary] = await Promise.all([
      getJson(base, key),
      getJson(`${base}/summary`, key),
    ]);
    const linked = summary.linkedCard as { id?: unknown; title?: unknown } | null | undefined;
    const card =
      linked && typeof linked.id === 'string' && linked.id
        ? {
            id: linked.id,
            shortId: shortCardId(linked.id),
            title: typeof linked.title === 'string' ? linked.title : '',
          }
        : null;
    const epicId =
      typeof session.linked_epic_id === 'string' && session.linked_epic_id
        ? session.linked_epic_id
        : null;
    return { sessionId: target.sessionId, card, epicId };
  };
}
