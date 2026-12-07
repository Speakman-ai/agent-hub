/**
 * Wire protocol between the Agent Hub Chrome extension and a Hub:
 * `/api/chrome-extension/ws`.
 *
 * The extension dials out; the Hub never opens a connection. Auth is the
 * user's personal `ahub_` key, offered as a WebSocket subprotocol next to
 * `CHROME_EXTENSION_SUBPROTOCOL` (the same `agenthub.key.` scheme the desktop
 * runner uses), so the key never lands in a URL or a proxy log. The Hub
 * echoes only the protocol name.
 *
 * After the upgrade the extension sends `hello`; the Hub answers `welcome`
 * and from then on sends `op` frames for its user's sessions. Each op is a
 * devtools read request (shared/utils/devtoolsTool.ts) the extension answers
 * from the tabs of that session's tab group only, with `op-result`.
 */
import type { DevtoolsRequest, DevtoolsResult } from './devtoolsTool.js';

/** Bump when a frame changes incompatibly. Both ends refuse other versions. */
export const CHROME_EXTENSION_PROTOCOL_VERSION = 1;
export const CHROME_EXTENSION_WS_PATH = '/api/chrome-extension/ws';
export const CHROME_EXTENSION_SUBPROTOCOL = `agenthub-chrome-extension.v${CHROME_EXTENSION_PROTOCOL_VERSION}`;

const KEY_PROTOCOL_PREFIX = 'agenthub.key.';
const PERSONAL_KEY_RE = /^ahub_[A-Za-z0-9_-]{8,}$/;

/** The subprotocol entry carrying the personal key. */
export function chromeExtensionKeyProtocol(key: string): string {
  return `${KEY_PROTOCOL_PREFIX}${key}`;
}

/** The personal key among the offered subprotocols, or null. */
export function keyFromChromeExtensionProtocols(offered: Iterable<string>): string | null {
  for (const raw of offered) {
    const p = raw.trim();
    if (!p.startsWith(KEY_PROTOCOL_PREFIX)) continue;
    const key = p.slice(KEY_PROTOCOL_PREFIX.length);
    return PERSONAL_KEY_RE.test(key) ? key : null;
  }
  return null;
}

export const CHROME_EXTENSION_CLOSE = {
  helloTimeout: 4000,
  protocolError: 4001,
  /** A newer connection from the same browser replaced this one. */
  replaced: 4002,
  /** The key was revoked or its user removed. */
  unauthorized: 4003,
} as const;

/** The extension sends a frame at least this often, which keeps its service worker awake. */
export const CHROME_EXTENSION_KEEPALIVE_MS = 20_000;

/**
 * The devtools control ops the extension runs on a session's tabs (new_tab
 * opens one). The other control ops (script, storage writes, uploads,
 * interception, emulation) work only in the desktop Code mode browser.
 */
export const CHROME_DRIVE_OPS = [
  'navigate',
  'back',
  'forward',
  'reload',
  'click',
  'type',
  'select',
  'scroll',
  'wait',
  'press',
  'hover',
  'dialog',
  'switch_tab',
  'close_tab',
] as const;
export const CHROME_DRIVE_OP_SET: ReadonlySet<string> = new Set(CHROME_DRIVE_OPS);

/** One session the user can attach a tab to, as the extension lists it. */
export interface ChromeExtensionSessionInfo {
  id: string;
  name: string;
  agentName: string | null;
  projectId: string | null;
}

// ── extension → Hub ───────────────────────────────────────────────────────

export interface ChromeHelloFrame {
  type: 'hello';
  protocolVersion: number;
  /** Stable per installed extension, so a reconnect replaces its old socket. */
  browserId: string;
  /** Shown in the Hub's list of connected browsers. */
  browserName: string;
  extensionVersion: string;
  /** Sessions the extension holds a tab group for; the Hub closes those that ended. */
  sessions: string[];
}

export interface ChromePingFrame {
  type: 'ping';
  at: number;
}

export interface ChromePongFrame {
  type: 'pong';
  at: number;
}

export interface ChromeOpResultFrame {
  type: 'op-result';
  id: string;
  result: DevtoolsResult;
}

/** Ask for the sessions a tab may be attached to. */
export interface ChromeListSessionsFrame {
  type: 'list-sessions';
  requestId: string;
}

export type ChromeExtensionToHubFrame =
  | ChromeHelloFrame
  | ChromePingFrame
  | ChromePongFrame
  | ChromeOpResultFrame
  | ChromeListSessionsFrame;

// ── Hub → extension ───────────────────────────────────────────────────────

export interface ChromeWelcomeFrame {
  type: 'welcome';
  protocolVersion: number;
  userId: string;
}

/** Run one devtools op on the named session's tabs. */
export interface ChromeOpFrame {
  type: 'op';
  id: string;
  request: Pick<DevtoolsRequest, 'sessionId' | 'action' | 'expectOrigin' | 'expectRequestUrl'> & {
    /** Title for the session's tab group when this op opens one. */
    sessionName?: string;
  };
}

/** The session was archived, deleted or is not the user's: close its tab group. */
export interface ChromeSessionClosedFrame {
  type: 'session-closed';
  sessionId: string;
}

export interface ChromeSessionsFrame {
  type: 'sessions';
  requestId: string;
  sessions: ChromeExtensionSessionInfo[];
}

export type HubToChromeExtensionFrame =
  | ChromeWelcomeFrame
  | ChromePingFrame
  | ChromePongFrame
  | ChromeOpFrame
  | ChromeSessionClosedFrame
  | ChromeSessionsFrame;

// ── parsing ───────────────────────────────────────────────────────────────

export type ParsedFrame<T> = { ok: true; frame: T } | { ok: false; error: string };

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const CHROME_MAX_LISTED_SESSIONS = 200;
const MAX_HELLO_SESSIONS = 500;

class FrameError extends Error {}

function obj(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new FrameError('not an object');
  return raw as Record<string, unknown>;
}

function id(o: Record<string, unknown>, key: string): string {
  const v = o[key];
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new FrameError(`${key} must be an id`);
  return v;
}

function text(o: Record<string, unknown>, key: string, max: number): string {
  const v = o[key];
  if (typeof v !== 'string' || v.length > max) throw new FrameError(`${key} must be text`);
  return v;
}

function num(o: Record<string, unknown>, key: string): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new FrameError(`${key} must be a number`);
  return v;
}

function decode(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FrameError('not JSON');
  }
  return obj(parsed);
}

/**
 * A result as the extension sent it. Only its outline is checked here; the
 * server formats and judges every field the way it does for the desktop
 * debug browser's results.
 */
export function checkDevtoolsResult(raw: unknown): DevtoolsResult {
  const r = obj(raw);
  if (typeof r.ok !== 'boolean') throw new FrameError('result.ok must be a boolean');
  if (r.ok) {
    obj(r.data);
    if (typeof (r.data as { op?: unknown }).op !== 'string') {
      throw new FrameError('result.data.op must be text');
    }
    return r as unknown as DevtoolsResult;
  }
  if (typeof r.op !== 'string' || typeof r.code !== 'string' || typeof r.error !== 'string') {
    throw new FrameError('a failed result needs op, code and error');
  }
  return r as unknown as DevtoolsResult;
}

export function parseChromeExtensionToHubFrame(
  raw: string,
): ParsedFrame<ChromeExtensionToHubFrame> {
  try {
    const o = decode(raw);
    switch (o.type) {
      case 'hello': {
        const sessions = o.sessions === undefined ? [] : o.sessions;
        if (!Array.isArray(sessions) || sessions.length > MAX_HELLO_SESSIONS) {
          throw new FrameError('sessions must be a list');
        }
        return {
          ok: true,
          frame: {
            type: 'hello',
            protocolVersion: num(o, 'protocolVersion'),
            browserId: id(o, 'browserId'),
            browserName: text(o, 'browserName', 200),
            extensionVersion: text(o, 'extensionVersion', 50),
            sessions: sessions.map((s) => {
              if (typeof s !== 'string' || !ID_RE.test(s)) throw new FrameError('bad session id');
              return s;
            }),
          },
        };
      }
      case 'ping':
      case 'pong':
        return { ok: true, frame: { type: o.type, at: num(o, 'at') } };
      case 'op-result':
        return {
          ok: true,
          frame: { type: 'op-result', id: id(o, 'id'), result: checkDevtoolsResult(o.result) },
        };
      case 'list-sessions':
        return { ok: true, frame: { type: 'list-sessions', requestId: id(o, 'requestId') } };
      default:
        throw new FrameError(`unknown frame type ${String(o.type).slice(0, 40)}`);
    }
  } catch (err) {
    return { ok: false, error: err instanceof FrameError ? err.message : 'bad frame' };
  }
}

export function parseHubToChromeExtensionFrame(
  raw: string,
): ParsedFrame<HubToChromeExtensionFrame> {
  try {
    const o = decode(raw);
    switch (o.type) {
      case 'welcome':
        return {
          ok: true,
          frame: {
            type: 'welcome',
            protocolVersion: num(o, 'protocolVersion'),
            userId: text(o, 'userId', 200),
          },
        };
      case 'ping':
      case 'pong':
        return { ok: true, frame: { type: o.type, at: num(o, 'at') } };
      case 'op': {
        const r = obj(o.request);
        const action = obj(r.action);
        if (typeof action.op !== 'string') throw new FrameError('request.action.op must be text');
        return {
          ok: true,
          frame: {
            type: 'op',
            id: id(o, 'id'),
            request: {
              sessionId: id(r, 'sessionId'),
              action: action as unknown as DevtoolsRequest['action'],
              ...(typeof r.expectOrigin === 'string' || r.expectOrigin === null
                ? { expectOrigin: r.expectOrigin as string | null }
                : {}),
              ...(typeof r.expectRequestUrl === 'string'
                ? { expectRequestUrl: r.expectRequestUrl }
                : {}),
              ...(typeof r.sessionName === 'string'
                ? { sessionName: r.sessionName.slice(0, 200) }
                : {}),
            },
          },
        };
      }
      case 'session-closed':
        return { ok: true, frame: { type: 'session-closed', sessionId: id(o, 'sessionId') } };
      case 'sessions': {
        const list = o.sessions;
        if (!Array.isArray(list) || list.length > CHROME_MAX_LISTED_SESSIONS) {
          throw new FrameError('sessions must be a list');
        }
        return {
          ok: true,
          frame: {
            type: 'sessions',
            requestId: id(o, 'requestId'),
            sessions: list.map((s) => {
              const e = obj(s);
              return {
                id: id(e, 'id'),
                name: text(e, 'name', 500),
                agentName: typeof e.agentName === 'string' ? e.agentName.slice(0, 200) : null,
                projectId: typeof e.projectId === 'string' ? e.projectId.slice(0, 200) : null,
              };
            }),
          },
        };
      }
      default:
        throw new FrameError(`unknown frame type ${String(o.type).slice(0, 40)}`);
    }
  } catch (err) {
    return { ok: false, error: err instanceof FrameError ? err.message : 'bad frame' };
  }
}

export function encodeChromeFrame(
  frame: ChromeExtensionToHubFrame | HubToChromeExtensionFrame,
): string {
  return JSON.stringify(frame);
}

/** What every `chrome` op answers while the owner has no connected extension. */
export const CHROME_NOT_CONNECTED_ERROR =
  'Your Chrome is not connected. Ask the human to open the Agent Hub extension in Chrome and sign in to this Hub, then try again.';
