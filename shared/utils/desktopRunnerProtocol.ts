/**
 * Wire protocol between a desktop runner (the Electron app) and a cloud Hub.
 *
 * The runner keeps one outbound WebSocket per signed-in Hub. The Hub sends
 * turns, cancels and terminal input for desktop-run sessions; the runner
 * answers with the turn's stream events and terminal output. Every frame is
 * a JSON object with a `type`. Both ends parse with the functions here, so a
 * malformed or unknown frame is refused the same way on either side.
 *
 * Auth rides on the WebSocket subprotocol list (`[DESKTOP_RUNNER_SUBPROTOCOL,
 * runnerKeyProtocol(key)]`), not the URL, so the personal key never lands in
 * proxy access logs. The Hub echoes only `DESKTOP_RUNNER_SUBPROTOCOL`.
 */

/**
 * Bump when a frame changes incompatibly. Both ends refuse other versions.
 *
 * New frame types are added compatibly instead: after hello, either end drops
 * a frame it cannot parse with a warning. A feature that needs replies from
 * the runner is gated on a capability the runner lists in its hello, so a Hub
 * never waits on an app too old to answer.
 */
export const DESKTOP_RUNNER_PROTOCOL_VERSION = 1;

/** Optional features a runner can serve, listed in `hello.capabilities`. */
export const DESKTOP_RUNNER_CAPABILITIES = ['preview'] as const;
export type DesktopRunnerCapability = (typeof DESKTOP_RUNNER_CAPABILITIES)[number];

export const DESKTOP_RUNNER_WS_PATH = '/api/desktop-runner/ws';
export const DESKTOP_RUNNER_SUBPROTOCOL = `agenthub-desktop-runner.v${DESKTOP_RUNNER_PROTOCOL_VERSION}`;
const KEY_PROTOCOL_PREFIX = 'agenthub.key.';

/** Fork IPC channels between Electron main and the bundled local server. */
export const DESKTOP_RUNNER_IPC_IN = 'agenthub:desktop-runner:in';
export const DESKTOP_RUNNER_IPC_OUT = 'agenthub:desktop-runner:out';
/** Main to server: `{ type, hubUrl }` when a Hub connection ends; drop what it owned. */
export const DESKTOP_RUNNER_IPC_HUB_CLOSED = 'agenthub:desktop-runner:hub-closed';
/** Server to main: drive the local preview browser (`{ type, id, sessionId, origin, op, args }`). */
export const DESKTOP_RUNNER_IPC_PREVIEW_OP = 'agenthub:desktop-runner:preview-op';
/** Main to server: the result of one preview op (`{ type, id, result }`). */
export const DESKTOP_RUNNER_IPC_PREVIEW_RESULT = 'agenthub:desktop-runner:preview-result';

/** Close codes the Hub uses; the runner reads them to decide whether to retry. */
export const DESKTOP_RUNNER_CLOSE = {
  /** Version mismatch or malformed hello: retrying will not help. */
  protocolError: 4400,
  /** Another connection for the same machine replaced this one. */
  replaced: 4409,
  /** No hello in time. */
  helloTimeout: 4408,
} as const;

/** Personal keys are `ahub_` + URL-safe characters, which are valid subprotocol tokens. */
const PERSONAL_KEY_RE = /^ahub_[A-Za-z0-9_-]{8,}$/;

export function runnerKeyProtocol(key: string): string {
  if (!PERSONAL_KEY_RE.test(key)) throw new Error('Not a personal API key.');
  return `${KEY_PROTOCOL_PREFIX}${key}`;
}

/** The key carried in an offered subprotocol list, or null. */
export function keyFromRunnerProtocols(offered: Iterable<string>): string | null {
  for (const raw of offered) {
    const p = raw.trim();
    if (!p.startsWith(KEY_PROTOCOL_PREFIX)) continue;
    const key = p.slice(KEY_PROTOCOL_PREFIX.length);
    return PERSONAL_KEY_RE.test(key) ? key : null;
  }
  return null;
}

// ── frames ─────────────────────────────────────────────────────────────────

export interface RunnerFolder {
  /** Project id on the Hub this connection talks to. */
  remoteProjectId: string;
  /** Basename of the linked local folder; the full path never leaves the machine. */
  folderName: string;
}

export interface RunnerHelloFrame {
  type: 'hello';
  protocolVersion: number;
  machineId: string;
  machineName: string;
  appVersion: string;
  folders: RunnerFolder[];
  /** Features this app serves beyond turns and terminals. Absent on older apps. */
  capabilities?: DesktopRunnerCapability[];
}

/** Sent when folders are linked or unlinked while connected. */
export interface RunnerFoldersFrame {
  type: 'folders';
  folders: RunnerFolder[];
}

export interface RunnerEventFrame {
  type: 'event';
  turnId: string;
  sessionId: string;
  /** One event the local server broadcast for the turn (stream, done, tool use, ...). */
  event: Record<string, unknown>;
}

export interface RunnerTurnDoneFrame {
  type: 'turn-done';
  turnId: string;
  sessionId: string;
  /** True when the turn ended because the Hub cancelled it. */
  cancelled?: boolean;
}

export type TurnErrorCode =
  | 'not_linked'
  | 'disabled'
  | 'busy'
  | 'invalid'
  | 'local_server_unavailable'
  | 'failed';

export interface RunnerTurnErrorFrame {
  type: 'turn-error';
  turnId: string;
  sessionId: string;
  code: TurnErrorCode;
  message: string;
}

export interface PtyDataFrame {
  type: 'pty-data';
  sessionId: string;
  /** Base64 of the UTF-8 terminal bytes. */
  data: string;
}

export interface RunnerPtyExitFrame {
  type: 'pty-exit';
  sessionId: string;
  exitCode: number | null;
  signal?: number | null;
}

export interface RunnerPtyErrorFrame {
  type: 'pty-error';
  sessionId: string;
  message: string;
}

/** Local preview state for one session: listening ports and the dev server the Hub started. */
export type LocalPreviewServerStatus = 'idle' | 'starting' | 'ready' | 'failed' | 'stopped';

export interface RunnerPreviewStatusFrame {
  type: 'preview-status';
  sessionId: string;
  /** TCP ports listening from processes in the session's folder, ascending. */
  ports: number[];
  server: LocalPreviewServerStatus;
  message: string | null;
  /** Last dev-server output lines, oldest first. */
  logTail: string[];
}

/** What the runner needs to run a project's `prEnv.devServer` locally. Secrets are never sent. */
export interface LocalDevServerSpec {
  startCommand: string;
  buildCommand: string | null;
  /** Relative to the linked folder. */
  cwd: string | null;
  env: Record<string, string>;
  /** The primary port; injected as PORT and used for readiness. */
  port: number | null;
}

export interface PingFrame {
  type: 'ping';
  at: number;
}

export interface PongFrame {
  type: 'pong';
  at: number;
}

export interface HubWelcomeFrame {
  type: 'welcome';
  protocolVersion: number;
  userId: string;
}

export interface HubTurnFrame {
  type: 'turn';
  turnId: string;
  sessionId: string;
  remoteProjectId: string;
  agentId: string;
  /** Role of the cloud agent, used to pick the matching local agent when ids differ. */
  agentRole?: string | null;
  engine: string;
  model: string | null;
  message: string;
  systemPrompt: string;
  cliSessionId?: string | null;
  /** The project's dev server, so the agent's `preview` start can run it locally. */
  devServer?: LocalDevServerSpec | null;
}

export interface HubCancelFrame {
  type: 'cancel';
  turnId: string;
}

export interface HubPtyOpenFrame {
  type: 'pty-open';
  sessionId: string;
  remoteProjectId: string;
  cols: number;
  rows: number;
}

export interface HubPtyResizeFrame {
  type: 'pty-resize';
  sessionId: string;
  cols: number;
  rows: number;
}

export interface HubPtyCloseFrame {
  type: 'pty-close';
  sessionId: string;
}

/** Someone is looking at the session's preview: detect its ports for a while. */
export interface HubPreviewWatchFrame {
  type: 'preview-watch';
  sessionId: string;
  remoteProjectId: string;
}

export interface HubPreviewStartFrame {
  type: 'preview-start';
  sessionId: string;
  remoteProjectId: string;
  devServer: LocalDevServerSpec;
}

export interface HubPreviewStopFrame {
  type: 'preview-stop';
  sessionId: string;
}

export type RunnerToHubFrame =
  | RunnerHelloFrame
  | RunnerFoldersFrame
  | RunnerEventFrame
  | RunnerTurnDoneFrame
  | RunnerTurnErrorFrame
  | PtyDataFrame
  | RunnerPtyExitFrame
  | RunnerPtyErrorFrame
  | RunnerPreviewStatusFrame
  | PingFrame
  | PongFrame;

export type HubToRunnerFrame =
  | HubWelcomeFrame
  | HubTurnFrame
  | HubCancelFrame
  | HubPtyOpenFrame
  | PtyDataFrame
  | HubPtyResizeFrame
  | HubPtyCloseFrame
  | HubPreviewWatchFrame
  | HubPreviewStartFrame
  | HubPreviewStopFrame
  | PingFrame
  | PongFrame;

export type ParseResult<T> = { ok: true; frame: T } | { ok: false; error: string };

// ── parsing ────────────────────────────────────────────────────────────────

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_TEXT = 4 * 1024 * 1024;
const MAX_FOLDERS = 500;
const MAX_DIMENSION = 10_000;
const TURN_ERROR_CODES = new Set<TurnErrorCode>([
  'not_linked',
  'disabled',
  'busy',
  'invalid',
  'local_server_unavailable',
  'failed',
]);

const PREVIEW_STATUSES = new Set<LocalPreviewServerStatus>([
  'idle',
  'starting',
  'ready',
  'failed',
  'stopped',
]);
const MAX_PORTS = 64;
export const PREVIEW_LOG_TAIL_MAX_LINES = 200;
export const PREVIEW_LOG_LINE_MAX_CHARS = 2000;
const MAX_ENV_ENTRIES = 64;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

class FrameError extends Error {}

/** Echo at most a short, printable prefix of a peer-supplied type in errors. */
function describeType(type: unknown): string {
  const raw = typeof type === 'string' ? type : typeof type;
  const safe = raw.replace(/[^A-Za-z0-9._:-]/g, '?');
  return safe.length > 32 ? `${safe.slice(0, 32)}...` : safe;
}

type Obj = Record<string, unknown>;

function id(o: Obj, key: string): string {
  const v = o[key];
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new FrameError(`${key} must be an id`);
  return v;
}

function text(o: Obj, key: string, max = MAX_TEXT): string {
  const v = o[key];
  if (typeof v !== 'string') throw new FrameError(`${key} must be a string`);
  if (v.length > max) throw new FrameError(`${key} is too long`);
  return v;
}

function optText(o: Obj, key: string, max = 256): string | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  return text(o, key, max);
}

function int(o: Obj, key: string, min: number, max: number): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new FrameError(`${key} must be an integer from ${min} to ${max}`);
  }
  return v;
}

function optInt(o: Obj, key: string): number | null {
  const v = o[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v))
    throw new FrameError(`${key} must be an integer`);
  return v;
}

function folders(o: Obj): RunnerFolder[] {
  const v = o.folders;
  if (!Array.isArray(v) || v.length > MAX_FOLDERS) throw new FrameError('folders must be a list');
  return v.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new FrameError('folder must be an object');
    const f = raw as Obj;
    return { remoteProjectId: id(f, 'remoteProjectId'), folderName: text(f, 'folderName', 255) };
  });
}

function ports(o: Obj): number[] {
  const v = o.ports;
  if (!Array.isArray(v) || v.length > MAX_PORTS) throw new FrameError('ports must be a list');
  for (const p of v) {
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 65535) {
      throw new FrameError('ports must be TCP ports');
    }
  }
  return [...new Set(v as number[])].sort((a, b) => a - b);
}

function logTail(o: Obj): string[] {
  const v = o.logTail;
  if (!Array.isArray(v) || v.length > PREVIEW_LOG_TAIL_MAX_LINES) {
    throw new FrameError('logTail must be a list');
  }
  return v.map((line) => {
    if (typeof line !== 'string') throw new FrameError('logTail lines must be strings');
    return line.length > PREVIEW_LOG_LINE_MAX_CHARS
      ? line.slice(0, PREVIEW_LOG_LINE_MAX_CHARS)
      : line;
  });
}

function capabilities(o: Obj): DesktopRunnerCapability[] | undefined {
  const v = o.capabilities;
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 32) throw new FrameError('capabilities must be a list');
  // Unknown capabilities come from newer apps; keep only the ones this build knows.
  const known = new Set<string>(DESKTOP_RUNNER_CAPABILITIES);
  return v.filter((c): c is DesktopRunnerCapability => typeof c === 'string' && known.has(c));
}

function devServerSpec(raw: unknown): LocalDevServerSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new FrameError('devServer must be an object');
  }
  const d = raw as Obj;
  const startCommand = text(d, 'startCommand', 2000);
  if (!startCommand.trim()) throw new FrameError('devServer.startCommand is empty');
  const cwd = optText(d, 'cwd', 512);
  if (cwd && (cwd.startsWith('/') || cwd.startsWith('\\') || /^[A-Za-z]:/.test(cwd))) {
    throw new FrameError('devServer.cwd must be relative');
  }
  if (cwd && cwd.split(/[\\/]+/).includes('..')) {
    throw new FrameError('devServer.cwd must stay inside the folder');
  }
  const envRaw = d.env ?? {};
  if (!envRaw || typeof envRaw !== 'object' || Array.isArray(envRaw)) {
    throw new FrameError('devServer.env must be an object');
  }
  const entries = Object.entries(envRaw as Obj);
  if (entries.length > MAX_ENV_ENTRIES) throw new FrameError('devServer.env has too many entries');
  const env: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!ENV_KEY_RE.test(k) || typeof v !== 'string' || v.length > 4096) {
      throw new FrameError('devServer.env must map names to strings');
    }
    env[k] = v;
  }
  const port = d.port === undefined || d.port === null ? null : int(d, 'port', 1, 65535);
  return {
    startCommand,
    buildCommand: optText(d, 'buildCommand', 2000),
    cwd,
    env,
    port,
  };
}

function base64(o: Obj, key: string): string {
  const v = text(o, key);
  if (v.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) {
    throw new FrameError(`${key} must be base64`);
  }
  return v;
}

function decode(raw: unknown): Obj {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length > MAX_TEXT * 2) throw new FrameError('frame is too large');
    try {
      value = JSON.parse(raw);
    } catch {
      throw new FrameError('frame is not JSON');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new FrameError('frame must be an object');
  }
  return value as Obj;
}

function shared(o: Obj): PtyDataFrame | PingFrame | PongFrame | null {
  switch (o.type) {
    case 'pty-data':
      return { type: 'pty-data', sessionId: id(o, 'sessionId'), data: base64(o, 'data') };
    case 'ping':
    case 'pong':
      return { type: o.type, at: int(o, 'at', 0, Number.MAX_SAFE_INTEGER) };
    default:
      return null;
  }
}

function runnerFrame(o: Obj): RunnerToHubFrame {
  const common = shared(o);
  if (common) return common;
  switch (o.type) {
    case 'hello': {
      const caps = capabilities(o);
      return {
        type: 'hello',
        protocolVersion: int(o, 'protocolVersion', 1, 1_000_000),
        machineId: id(o, 'machineId'),
        machineName: text(o, 'machineName', 255),
        appVersion: text(o, 'appVersion', 64),
        folders: folders(o),
        ...(caps ? { capabilities: caps } : {}),
      };
    }
    case 'folders':
      return { type: 'folders', folders: folders(o) };
    case 'event': {
      const event = o.event;
      if (!event || typeof event !== 'object' || Array.isArray(event)) {
        throw new FrameError('event must be an object');
      }
      return {
        type: 'event',
        turnId: id(o, 'turnId'),
        sessionId: id(o, 'sessionId'),
        event: event as Obj,
      };
    }
    case 'turn-done':
      return {
        type: 'turn-done',
        turnId: id(o, 'turnId'),
        sessionId: id(o, 'sessionId'),
        ...(o.cancelled === true ? { cancelled: true } : {}),
      };
    case 'turn-error': {
      const code = o.code as TurnErrorCode;
      if (!TURN_ERROR_CODES.has(code)) throw new FrameError('code is not a turn error code');
      return {
        type: 'turn-error',
        turnId: id(o, 'turnId'),
        sessionId: id(o, 'sessionId'),
        code,
        message: text(o, 'message', 4096),
      };
    }
    case 'pty-exit':
      return {
        type: 'pty-exit',
        sessionId: id(o, 'sessionId'),
        exitCode: optInt(o, 'exitCode'),
        signal: optInt(o, 'signal'),
      };
    case 'pty-error':
      return {
        type: 'pty-error',
        sessionId: id(o, 'sessionId'),
        message: text(o, 'message', 4096),
      };
    case 'preview-status': {
      const server = o.server as LocalPreviewServerStatus;
      if (!PREVIEW_STATUSES.has(server)) throw new FrameError('server is not a preview status');
      return {
        type: 'preview-status',
        sessionId: id(o, 'sessionId'),
        ports: ports(o),
        server,
        message: optText(o, 'message', 4096),
        logTail: logTail(o),
      };
    }
    default:
      throw new FrameError(`unknown frame type ${describeType(o.type)}`);
  }
}

function hubFrame(o: Obj): HubToRunnerFrame {
  const common = shared(o);
  if (common) return common;
  switch (o.type) {
    case 'welcome':
      return {
        type: 'welcome',
        protocolVersion: int(o, 'protocolVersion', 1, 1_000_000),
        userId: text(o, 'userId', 256),
      };
    case 'turn':
      return {
        type: 'turn',
        turnId: id(o, 'turnId'),
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        agentId: id(o, 'agentId'),
        agentRole: optText(o, 'agentRole', 64),
        engine: id(o, 'engine'),
        model: optText(o, 'model', 128),
        message: text(o, 'message'),
        systemPrompt: text(o, 'systemPrompt'),
        cliSessionId: optText(o, 'cliSessionId', 256),
        ...(o.devServer ? { devServer: devServerSpec(o.devServer) } : {}),
      };
    case 'cancel':
      return { type: 'cancel', turnId: id(o, 'turnId') };
    case 'pty-open':
      return {
        type: 'pty-open',
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        cols: int(o, 'cols', 1, MAX_DIMENSION),
        rows: int(o, 'rows', 1, MAX_DIMENSION),
      };
    case 'pty-resize':
      return {
        type: 'pty-resize',
        sessionId: id(o, 'sessionId'),
        cols: int(o, 'cols', 1, MAX_DIMENSION),
        rows: int(o, 'rows', 1, MAX_DIMENSION),
      };
    case 'pty-close':
      return { type: 'pty-close', sessionId: id(o, 'sessionId') };
    case 'preview-watch':
      return {
        type: 'preview-watch',
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
      };
    case 'preview-start':
      return {
        type: 'preview-start',
        sessionId: id(o, 'sessionId'),
        remoteProjectId: id(o, 'remoteProjectId'),
        devServer: devServerSpec(o.devServer),
      };
    case 'preview-stop':
      return { type: 'preview-stop', sessionId: id(o, 'sessionId') };
    default:
      throw new FrameError(`unknown frame type ${describeType(o.type)}`);
  }
}

function parseWith<T>(raw: unknown, fn: (o: Obj) => T): ParseResult<T> {
  try {
    return { ok: true, frame: fn(decode(raw)) };
  } catch (err) {
    if (err instanceof FrameError) return { ok: false, error: err.message };
    throw err;
  }
}

/** Parse a frame the Hub received from a runner (string or already-decoded object). */
export function parseRunnerToHubFrame(raw: unknown): ParseResult<RunnerToHubFrame> {
  return parseWith(raw, runnerFrame);
}

/** Parse a frame a runner received from the Hub (string or already-decoded object). */
export function parseHubToRunnerFrame(raw: unknown): ParseResult<HubToRunnerFrame> {
  return parseWith(raw, hubFrame);
}

/**
 * The port a desktop-run session's preview is on, or null when it is not
 * ready. With a configured dev-server port only that port counts (an API on
 * another port is not the preview); without one, the lowest listening port.
 * The runner, its agent tool and the Hub all decide readiness with this.
 */
export function localPreviewPort(
  ports: readonly number[],
  configuredPort: number | null,
): number | null {
  if (configuredPort !== null) return ports.includes(configuredPort) ? configuredPort : null;
  return ports.length > 0 ? Math.min(...ports) : null;
}

/**
 * The canonical origin of a local preview port: what `new URL(...).origin`
 * returns, so port 80 is `http://localhost`. Every origin comparison (Electron's
 * pin, the agent tool's backstop) uses this form.
 */
export function localPreviewOriginForPort(port: number): string {
  return new URL(`http://localhost:${port}`).origin;
}

/** Validate a dev-server spec built elsewhere; null when it is not usable. */
export function parseLocalDevServerSpec(raw: unknown): LocalDevServerSpec | null {
  try {
    return devServerSpec(raw);
  } catch (err) {
    if (err instanceof FrameError) return null;
    throw err;
  }
}

export function encodeFrame(frame: RunnerToHubFrame | HubToRunnerFrame): string {
  return JSON.stringify(frame);
}
