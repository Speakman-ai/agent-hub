/**
 * Desktop runner: lets a cloud Hub run session turns and terminals on this
 * machine, in folders linked to its projects.
 *
 * Main keeps one outbound WebSocket per signed-in Hub with local sessions on
 * ("Allow local sessions from <Hub>", on by default, off per Hub when the user
 * turns it off; never for a public Hub over plain HTTP). The personal `ahub_`
 * key is read from the keystore here in main and offered as a WebSocket
 * subprotocol; it never reaches the local server or an agent process.
 *
 * Main does not run anything itself. Turns and terminal frames are checked
 * against the linked folders and forwarded to the bundled local server over
 * the fork IPC channel (server/desktop-runner/local-host.ts), which runs them
 * through its normal chat and terminal paths with the user's own env and CLI
 * login. Replies come back on the same channel and are relayed to the Hub.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  DESKTOP_RUNNER_CAPABILITIES,
  DESKTOP_RUNNER_CLOSE,
  DESKTOP_RUNNER_IPC_HUB_CLOSED,
  DESKTOP_RUNNER_IPC_IN,
  DESKTOP_RUNNER_IPC_OUT,
  DESKTOP_RUNNER_IPC_PUSH,
  DESKTOP_RUNNER_IPC_FETCH,
  DESKTOP_RUNNER_PROTOCOL_VERSION,
  DESKTOP_RUNNER_SUBPROTOCOL,
  DESKTOP_RUNNER_TURNED_OFF_REASON,
  DESKTOP_RUNNER_WS_PATH,
  encodeFrame,
  parseHubToRunnerFrame,
  parseRunnerToHubFrame,
  runnerKeyProtocol,
  type HubToRunnerFrame,
  type RunnerFolder,
  type RunnerToHubFrame,
} from '../shared/utils/desktopRunnerProtocol.js';
import {
  isMachineReviewEngine,
  MACHINE_REVIEW_ENGINES,
  type MachineReviewEngine,
} from '../shared/utils/engineStartFailure.js';
import { createAutomatedTurnTracker, type AutomatedTurn } from './automated-turns.js';
import { normalizeRemoteBase } from './remote-connection-probe.js';
import { localSessionsTransportRefusal } from './hub-transport.js';
import {
  RemoteHubError,
  type RemoteHubBridgeService,
  type RemoteHubService,
} from './remote-hub-service.js';
import type { SessionBranchPushRequest, SessionBranchPushResult } from './session-branch-push.js';
import type {
  SessionBranchFetchRequest,
  SessionBranchFetchResult,
} from './session-branch-fetch.js';

export { DESKTOP_RUNNER_IPC_IN, DESKTOP_RUNNER_IPC_OUT };

// ── settings: machine id + per-Hub opt-in ───────────────────────────────────

interface SettingsFile {
  machineId?: string;
  /**
   * Normalized Hub URL -> allowed. With `allowFormat` 2, absent means on and
   * false is the user's choice to turn it off. Without it (a file from before
   * local sessions were on by default), only true is on: turning a Hub off
   * deleted its entry, so absence there can be the user's off.
   */
  allow?: Record<string, boolean>;
  allowFormat?: number;
  /** Normalized Hub URL -> automated turns allowed. Absent means on. */
  automatedTurns?: Record<string, boolean>;
  /**
   * Hubs the switch was turned off for while not connected. The next hello
   * reports off, so the Hub refuses the turns it held, before the real value.
   */
  automatedTurnsOffUnsent?: Record<string, boolean>;
  /** Hubs that already showed the first automated turn notice. */
  automatedTurnNoticeShown?: Record<string, boolean>;
  /** Normalized Hub URL -> epic workers this machine runs at once. Absent uses the Hub default. */
  workerSessionCap?: Record<string, number>;
  /** Normalized Hub URL -> engine reviews run with here. Absent: the reviewer agent's. */
  reviewerEngine?: Record<string, string>;
}

export const WORKER_SESSION_CAP_MIN = 1;
export const WORKER_SESSION_CAP_MAX = 32;

/**
 * A worker cap from user input: a whole number clamped to 1 to 32, null for
 * "use the Hub default". Throws on anything that is not a number.
 */
export function normalizeWorkerSessionCap(raw: unknown): number | null {
  if (raw === null) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new Error('workerSessionCap must be a number from 1 to 32, or null.');
  }
  return Math.min(WORKER_SESSION_CAP_MAX, Math.max(WORKER_SESSION_CAP_MIN, Math.round(raw)));
}

export interface DesktopRunnerSettings {
  machineId(): string;
  isAllowed(hubUrl: string): boolean;
  setAllowed(hubUrl: string, allowed: boolean): void;
  /**
   * Move a file from before local sessions were on by default to the current
   * format, keeping every Hub in `existingHubUrls` as it was. No-op once done.
   */
  migrateAllow(existingHubUrls: string[]): void;
  /** Whether automation the owner set up on that Hub may start turns here; on by default. */
  automatedTurnsAllowed(hubUrl: string): boolean;
  setAutomatedTurnsAllowed(hubUrl: string, allowed: boolean): void;
  /** Whether an off switch has not reached the Hub yet. */
  automatedTurnsOffUnsent(hubUrl: string): boolean;
  setAutomatedTurnsOffUnsent(hubUrl: string, unsent: boolean): void;
  /** True the first time it is called for a Hub, false after that. */
  claimFirstAutomatedTurnNotice(hubUrl: string): boolean;
  /** Epic workers this machine runs at once for the Hub; null uses the Hub default. */
  workerSessionCap(hubUrl: string): number | null;
  setWorkerSessionCap(hubUrl: string, cap: number | null): void;
  /** The engine reviews from the Hub run with here; null uses the reviewer agent's. */
  reviewerEngine(hubUrl: string): MachineReviewEngine | null;
  setReviewerEngine(hubUrl: string, engine: string | null): void;
}

/** A reviewer engine from user input, or null for "the reviewer agent's". Throws on others. */
export function normalizeReviewerEngine(raw: unknown): MachineReviewEngine | null {
  if (raw === null) return null;
  if (isMachineReviewEngine(raw)) return raw;
  throw new Error(`reviewerEngine must be one of ${MACHINE_REVIEW_ENGINES.join(', ')}, or null.`);
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** `allow` where absence means on. */
const ALLOW_FORMAT = 2;

export function createDesktopRunnerSettings(
  dataDir: string,
  newId: () => string = randomUUID,
): DesktopRunnerSettings {
  const file = path.join(dataDir, 'desktop-runner.json');

  function read(): SettingsFile {
    // A fresh install starts in the current format; its first write records it.
    if (!existsSync(file)) return { allowFormat: ALLOW_FORMAT };
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as SettingsFile) : {};
    } catch {
      return {};
    }
  }

  function write(next: SettingsFile): void {
    mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  }

  return {
    machineId() {
      const current = read();
      if (typeof current.machineId === 'string' && ID_RE.test(current.machineId)) {
        return current.machineId;
      }
      const machineId = newId();
      write({ ...current, machineId });
      return machineId;
    },
    isAllowed(hubUrl) {
      const base = normalizeRemoteBase(hubUrl);
      if (!base || localSessionsTransportRefusal(base)) return false;
      const current = read();
      // On unless turned off; a public Hub over plain HTTP can never be on (see setAllowed).
      if (current.allowFormat === ALLOW_FORMAT) return current.allow?.[base] !== false;
      return current.allow?.[base] === true;
    },
    setAllowed(hubUrl, allowed) {
      const base = normalizeRemoteBase(hubUrl);
      if (!base) throw new Error('Not a Hub URL.');
      const current = read();
      const allow = { ...(current.allow ?? {}) };
      if (current.allowFormat === ALLOW_FORMAT) {
        if (allowed) delete allow[base];
        else allow[base] = false;
      } else if (allowed) allow[base] = true;
      else delete allow[base];
      write({ ...current, allow });
    },
    migrateAllow(existingHubUrls) {
      const current = read();
      if (current.allowFormat === ALLOW_FORMAT) return;
      // Hubs this install already knew keep what they had: off unless the user
      // turned them on. Hubs added later get the on-by-default.
      const allow: Record<string, boolean> = {};
      for (const url of existingHubUrls) {
        const base = normalizeRemoteBase(url);
        if (base && current.allow?.[base] !== true) allow[base] = false;
      }
      write({ ...current, allow, allowFormat: ALLOW_FORMAT });
    },
    automatedTurnsAllowed(hubUrl) {
      const base = normalizeRemoteBase(hubUrl);
      return !base || read().automatedTurns?.[base] !== false;
    },
    setAutomatedTurnsAllowed(hubUrl, allowed) {
      const base = normalizeRemoteBase(hubUrl);
      if (!base) throw new Error('Not a Hub URL.');
      const current = read();
      const automatedTurns = { ...(current.automatedTurns ?? {}) };
      if (allowed) delete automatedTurns[base];
      else automatedTurns[base] = false;
      write({ ...current, automatedTurns });
    },
    automatedTurnsOffUnsent(hubUrl) {
      const base = normalizeRemoteBase(hubUrl);
      return !!base && read().automatedTurnsOffUnsent?.[base] === true;
    },
    setAutomatedTurnsOffUnsent(hubUrl, unsent) {
      const base = normalizeRemoteBase(hubUrl);
      if (!base) return;
      const current = read();
      const pending = { ...(current.automatedTurnsOffUnsent ?? {}) };
      if (unsent === (pending[base] === true)) return;
      if (unsent) pending[base] = true;
      else delete pending[base];
      write({ ...current, automatedTurnsOffUnsent: pending });
    },
    claimFirstAutomatedTurnNotice(hubUrl) {
      const base = normalizeRemoteBase(hubUrl);
      if (!base) return false;
      const current = read();
      if (current.automatedTurnNoticeShown?.[base]) return false;
      write({
        ...current,
        automatedTurnNoticeShown: { ...(current.automatedTurnNoticeShown ?? {}), [base]: true },
      });
      return true;
    },
    workerSessionCap(hubUrl) {
      const base = normalizeRemoteBase(hubUrl);
      const v = base ? read().workerSessionCap?.[base] : undefined;
      return typeof v === 'number' &&
        Number.isInteger(v) &&
        v >= WORKER_SESSION_CAP_MIN &&
        v <= WORKER_SESSION_CAP_MAX
        ? v
        : null;
    },
    setWorkerSessionCap(hubUrl, cap) {
      const base = normalizeRemoteBase(hubUrl);
      if (!base) throw new Error('Not a Hub URL.');
      const value = normalizeWorkerSessionCap(cap);
      const current = read();
      const caps = { ...(current.workerSessionCap ?? {}) };
      if (value === null) delete caps[base];
      else caps[base] = value;
      write({ ...current, workerSessionCap: caps });
    },
    reviewerEngine(hubUrl) {
      const base = normalizeRemoteBase(hubUrl);
      const v = base ? read().reviewerEngine?.[base] : undefined;
      return isMachineReviewEngine(v) ? v : null;
    },
    setReviewerEngine(hubUrl, engine) {
      const base = normalizeRemoteBase(hubUrl);
      if (!base) throw new Error('Not a Hub URL.');
      const value = normalizeReviewerEngine(engine);
      const current = read();
      const engines = { ...(current.reviewerEngine ?? {}) };
      if (value === null) delete engines[base];
      else engines[base] = value;
      write({ ...current, reviewerEngine: engines });
    },
  };
}

// ── connections ─────────────────────────────────────────────────────────────

/** The slice of the WHATWG WebSocket main uses (Node's global WebSocket in Electron). */
export interface RunnerSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', fn: () => void): void;
  addEventListener(type: 'message', fn: (ev: { data: unknown }) => void): void;
  addEventListener(type: 'close', fn: (ev: { code: number; reason: string }) => void): void;
  addEventListener(type: 'error', fn: (ev: unknown) => void): void;
}

export type RunnerSocketFactory = (url: string, protocols: string[]) => RunnerSocket;

const OPEN = 1;

export interface RunnerHub {
  id: string;
  url: string;
  status: string;
}

export type RunnerState = 'off' | 'connecting' | 'connected' | 'retrying' | 'stopped';

export interface RunnerStatus {
  allowed: boolean;
  /** Automation the owner set up on this Hub may start turns here. */
  automatedTurns: boolean;
  /** Epic workers this machine runs at once for the Hub; null uses the Hub default. */
  workerSessionCap: number | null;
  /** The Hub's default from its last `welcome`; null before one or from an older Hub. */
  hubWorkerSessionCap: number | null;
  /** The engine reviews from this Hub run with here; null uses the reviewer agent's. */
  reviewerEngine: string | null;
  state: RunnerState;
  message: string | null;
}

export interface DesktopRunnerDeps {
  settings: DesktopRunnerSettings;
  hubs(): RunnerHub[];
  /** The stored personal key for a Hub. Throws when there is none. */
  getKey(hubUrl: string): string;
  /** Folders linked to projects on this Hub (basenames only). */
  listFolders(hub: RunnerHub): Promise<RunnerFolder[]>;
  /**
   * Send to the bundled local server: a Hub frame, or notice that a Hub
   * connection ended. False only when it could not be handed to IPC at all
   * (server not running). A later delivery failure calls `onFailed`.
   */
  forwardToServer(msg: ServerBoundMessage, onFailed?: (err: Error) => void): boolean;
  /**
   * Re-check the stored key over HTTP. The Hub refuses a bad key before the
   * WebSocket upgrade, which a WHATWG WebSocket only sees as close code 1006,
   * so a connection that fails before `welcome` asks here why.
   */
  checkKey(hub: RunnerHub): Promise<'ok' | 'rejected' | 'unknown'>;
  createSocket: RunnerSocketFactory;
  machineName(): string;
  appVersion(): string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Reconnect delay: base * 2^attempt, capped. */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  onStatusChange?: () => void;
  logger?: { info: (m: string) => void; warn: (m: string) => void };
  /** Streams the preview window to the Agent browser pane; main serves these frames itself. */
  screencast?: RunnerScreencastHandler;
  /**
   * Push a session's branch for the Finalize hand-off. Main runs it because
   * it holds the Hub key. Absent: the app does not offer `session-handoff`.
   */
  pushBranch?: (req: SessionBranchPushRequest) => Promise<SessionBranchPushResult>;
  /** Fetch the branch of a session moving here from the Hub into the linked repo. */
  fetchBranch?: (req: SessionBranchFetchRequest) => Promise<SessionBranchFetchResult>;
  /** The automated turns running here changed (started, ended, stopping, switch flipped). */
  onAutomatedTurnsChange?: () => void;
  /** The first automated turn ran for this Hub on this computer. Called once per Hub, ever. */
  onFirstAutomatedTurn?: (hubUrl: string) => void;
  now?: () => number;
  /**
   * True while a Code mode window is open on the session. Its editor may hold
   * unsaved buffers for the folder, so a worktree removal waits until it closes.
   */
  isCodeModeOpen?: (sessionId: string) => boolean;
  /**
   * A turn the owner typed on another device (web, mobile, another machine)
   * is starting here. Main shows a notice so someone at this machine is not
   * surprised. Called once per turn, never for this machine's own messages
   * or for automation.
   */
  onTurnFromOtherDevice?: (turn: {
    hubUrl: string;
    sessionId: string;
    sessionName: string | null;
  }) => void;
}

export type HubScreencastFrame = Extract<
  HubToRunnerFrame,
  { type: 'screencast-start' | 'screencast-stop' | 'screencast-input' | 'screencast-navigate' }
>;

export interface RunnerScreencastHandler {
  /** `send` reaches the Hub the frame came from, while its connection lasts. */
  handleHubFrame(
    hubUrl: string,
    frame: HubScreencastFrame,
    send: (frame: RunnerToHubFrame) => boolean,
  ): void;
  hubClosed(hubUrl: string): void;
}

export type ServerBoundMessage =
  | {
      type: typeof DESKTOP_RUNNER_IPC_IN;
      hubUrl: string;
      hubId: string;
      frame: HubToRunnerFrame;
    }
  | { type: typeof DESKTOP_RUNNER_IPC_HUB_CLOSED; hubUrl: string };

/** The slice of a forked ChildProcess used to reach the local server. */
export interface ServerProcessLike {
  connected?: boolean;
  send?(msg: unknown, callback: (err: Error | null) => void): boolean;
}

/**
 * Hand a message to the local server over IPC. `send()` returning false
 * means the IPC backlog is over its threshold, not that the message was
 * dropped: it is still queued and will run. Only a thrown error or the
 * callback's error means it was not delivered.
 */
export function sendToServerProcess(
  proc: ServerProcessLike | null | undefined,
  msg: ServerBoundMessage,
  onFailed?: (err: Error) => void,
): boolean {
  if (!proc?.connected || typeof proc.send !== 'function') return false;
  try {
    proc.send(msg, (err) => {
      if (err) onFailed?.(err);
    });
  } catch {
    return false;
  }
  return true;
}

export function runnerSocketUrl(hubUrl: string): string | null {
  const base = normalizeRemoteBase(hubUrl);
  if (!base) return null;
  const u = new URL(`${base}${DESKTOP_RUNNER_WS_PATH}`);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.href;
}

interface Connection {
  hub: RunnerHub;
  socket: RunnerSocket | null;
  state: RunnerState;
  message: string | null;
  attempt: number;
  timer: unknown;
  folders: RunnerFolder[];
  /** Set by `stop`, so the close handler does not reconnect. */
  closing: boolean;
  /** The current socket got the Hub's `welcome`, so it passed authentication. */
  welcomed: boolean;
  /** What the current socket's hello said about automated turns. */
  helloAutomatedTurns: boolean | null;
  /** The worker cap the current socket's hello carried. */
  helloWorkerSessionCap: number | null;
  /** The reviewer engine the hello reported. */
  helloReviewerEngine: string | null;
}

export function createDesktopRunner(deps: DesktopRunnerDeps) {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  const baseMs = deps.backoffBaseMs ?? 1_000;
  const maxMs = deps.backoffMaxMs ?? 60_000;
  const logger = deps.logger ?? { info: console.info, warn: console.warn };
  const connections = new Map<string, Connection>();
  // Turns forwarded to the local server and not yet answered, per Hub: turnId -> sessionId.
  // If the server dies, the Hub is told each one failed; otherwise it would wait forever.
  const inflight = new Map<string, Map<string, string>>();
  // Why a Hub's runner stopped (rejected key, version mismatch, no key). A
  // stop is terminal for routine syncs; only a user action that can fix the
  // cause (sign in, re-verify, toggle local sessions) retries it, through
  // `sync({ retryStopped: true })`.
  const stopped = new Map<string, string>();
  // The Hub's default worker cap from its last welcome, kept across reconnects.
  const hubDefaultCaps = new Map<string, number>();

  const notify = () => deps.onStatusChange?.();
  const automated = createAutomatedTurnTracker({
    now: deps.now,
    onChange: () => deps.onAutomatedTurnsChange?.(),
  });

  function setState(conn: Connection, state: RunnerState, message: string | null = null) {
    conn.state = state;
    conn.message = message;
    notify();
  }

  /** Every setting the Hub keeps per machine; the Hub replaces them all on each frame. */
  function runnerSettingsFrame(hubUrl: string): RunnerToHubFrame {
    const cap = deps.settings.workerSessionCap(hubUrl);
    const reviewerEngine = deps.settings.reviewerEngine(hubUrl);
    return {
      type: 'runner-settings',
      automatedTurns: deps.settings.automatedTurnsAllowed(hubUrl),
      ...(cap !== null ? { workerSessionCap: cap } : {}),
      ...(reviewerEngine ? { reviewerEngine } : {}),
    };
  }

  function send(conn: Connection, frame: RunnerToHubFrame): boolean {
    if (!conn.socket || conn.socket.readyState !== OPEN) return false;
    conn.socket.send(encodeFrame(frame));
    return true;
  }

  function scheduleReconnect(conn: Connection) {
    const delay = Math.min(maxMs, baseMs * 2 ** conn.attempt);
    conn.attempt += 1;
    setState(conn, 'retrying', conn.message);
    conn.timer = setTimer(() => {
      conn.timer = null;
      if (connections.get(conn.hub.url) === conn) void open(conn);
    }, delay);
  }

  /** Refuse frames for projects this machine has no folder for, before the server sees them. */
  function linked(conn: Connection, remoteProjectId: string): boolean {
    return conn.folders.some((f) => f.remoteProjectId === remoteProjectId);
  }

  function onHubFrame(conn: Connection, frame: HubToRunnerFrame) {
    const forward = (onFailed?: () => void) =>
      deps.forwardToServer(
        { type: DESKTOP_RUNNER_IPC_IN, hubUrl: conn.hub.url, hubId: conn.hub.id, frame },
        onFailed,
      );
    switch (frame.type) {
      case 'welcome':
        conn.welcomed = true;
        conn.attempt = 0;
        if (frame.defaultWorkerSessionCap !== undefined) {
          hubDefaultCaps.set(conn.hub.url, frame.defaultWorkerSessionCap);
        } else {
          hubDefaultCaps.delete(conn.hub.url);
        }
        // A switch change after the hello restarts the handshake (see
        // setAutomatedTurnsAllowed), so the hello is current here. It said off
        // while an off was unsent, so the Hub refused what it held; that off
        // is now delivered, and the Hub gets the real value.
        if (
          conn.helloAutomatedTurns === false &&
          deps.settings.automatedTurnsOffUnsent(conn.hub.url)
        ) {
          deps.settings.setAutomatedTurnsOffUnsent(conn.hub.url, false);
        }
        if (
          deps.settings.automatedTurnsAllowed(conn.hub.url) !== conn.helloAutomatedTurns ||
          deps.settings.workerSessionCap(conn.hub.url) !== conn.helloWorkerSessionCap ||
          deps.settings.reviewerEngine(conn.hub.url) !== conn.helloReviewerEngine
        ) {
          send(conn, runnerSettingsFrame(conn.hub.url));
        }
        setState(conn, 'connected');
        return;
      case 'ping':
        send(conn, { type: 'pong', at: frame.at });
        return;
      case 'pong':
        return;
      case 'turn':
        // The owner picked this review's engine and asked to keep it for this machine.
        if (frame.review?.rememberEngine && isMachineReviewEngine(frame.engine)) {
          try {
            if (deps.settings.reviewerEngine(conn.hub.url) !== frame.engine) {
              deps.settings.setReviewerEngine(conn.hub.url, frame.engine);
              send(conn, runnerSettingsFrame(conn.hub.url));
              notify();
            }
          } catch (err) {
            logger.warn(
              `[desktop-runner] could not save the reviewer engine: ${(err as Error).message}`,
            );
          }
        }
        // The machine's own switch wins over whatever the Hub believes.
        if (frame.automation && !deps.settings.automatedTurnsAllowed(conn.hub.url)) {
          send(conn, {
            type: 'turn-error',
            turnId: frame.turnId,
            sessionId: frame.sessionId,
            code: 'automation_disabled',
            message: `Automated turns are turned off in the desktop app on ${deps.machineName()}.`,
          });
          return;
        }
        if (!linked(conn, frame.remoteProjectId)) {
          send(conn, {
            type: 'turn-error',
            turnId: frame.turnId,
            sessionId: frame.sessionId,
            code: 'not_linked',
            message: `No folder on ${deps.machineName()} is linked to ${frame.remoteProjectId}.`,
          });
          return;
        }
        if (
          frame.sentFrom &&
          !frame.automation &&
          !frame.review &&
          frame.sentFrom.machineId !== deps.settings.machineId()
        ) {
          try {
            deps.onTurnFromOtherDevice?.({
              hubUrl: conn.hub.url,
              sessionId: frame.sessionId,
              sessionName: frame.sentFrom.sessionName ?? null,
            });
          } catch (err) {
            logger.warn(`[desktop-runner] turn notice failed: ${(err as Error).message}`);
          }
        }
        {
          const unavailable = () => {
            automated.end(conn.hub.url, frame.turnId);
            send(conn, {
              type: 'turn-error',
              turnId: frame.turnId,
              sessionId: frame.sessionId,
              code: 'local_server_unavailable',
              message: 'The Agent Hub desktop app is not running its local server.',
            });
          };
          if (!forward(unavailable)) {
            unavailable();
            return;
          }
          let turns = inflight.get(conn.hub.url);
          if (!turns) {
            turns = new Map();
            inflight.set(conn.hub.url, turns);
          }
          turns.set(frame.turnId, frame.sessionId);
          if (frame.automation) {
            automated.start({
              hubUrl: conn.hub.url,
              turnId: frame.turnId,
              sessionId: frame.sessionId,
              sessionName: frame.sessionName ?? null,
              remoteProjectId: frame.remoteProjectId,
              agentId: frame.agentId,
              source: frame.automation.source,
            });
            if (deps.settings.claimFirstAutomatedTurnNotice(conn.hub.url)) {
              deps.onFirstAutomatedTurn?.(conn.hub.url);
            }
          }
        }
        return;
      case 'pty-open':
        if (!linked(conn, frame.remoteProjectId)) {
          send(conn, {
            type: 'pty-error',
            sessionId: frame.sessionId,
            message: `No folder on ${deps.machineName()} is linked to ${frame.remoteProjectId}.`,
          });
          return;
        }
        {
          const unavailable = () =>
            send(conn, {
              type: 'pty-error',
              sessionId: frame.sessionId,
              message: 'The Agent Hub desktop app is not running its local server.',
            });
          if (!forward(unavailable)) unavailable();
        }
        return;
      case 'preview-watch':
      case 'preview-start': {
        const failed = (message: string) =>
          send(conn, {
            type: 'preview-status',
            sessionId: frame.sessionId,
            ports: [],
            server: 'failed',
            message,
            logTail: [],
          });
        if (!linked(conn, frame.remoteProjectId)) {
          failed(`No folder on ${deps.machineName()} is linked to ${frame.remoteProjectId}.`);
          return;
        }
        const unavailable = () =>
          failed('The Agent Hub desktop app is not running its local server.');
        if (!forward(unavailable)) unavailable();
        return;
      }
      case 'push-branch': {
        const refuse = (code: 'not_linked' | 'local_server_unavailable', message: string) =>
          send(conn, {
            type: 'push-result',
            requestId: frame.requestId,
            sessionId: frame.sessionId,
            ok: false,
            code,
            message,
          });
        if (!deps.pushBranch) {
          refuse('local_server_unavailable', 'This desktop app cannot hand sessions off.');
          return;
        }
        if (!linked(conn, frame.remoteProjectId)) {
          refuse(
            'not_linked',
            `No folder on ${deps.machineName()} is linked to ${frame.remoteProjectId}.`,
          );
          return;
        }
        const unavailable = () =>
          refuse(
            'local_server_unavailable',
            'The Agent Hub desktop app is not running its local server.',
          );
        if (!forward(unavailable)) unavailable();
        return;
      }
      case 'adopt-branch': {
        const refuse = (code: 'not_linked' | 'local_server_unavailable', message: string) =>
          send(conn, {
            type: 'adopt-result',
            requestId: frame.requestId,
            sessionId: frame.sessionId,
            ok: false,
            code,
            message,
          });
        if (!deps.fetchBranch) {
          refuse('local_server_unavailable', 'This desktop app cannot take sessions over.');
          return;
        }
        if (!linked(conn, frame.remoteProjectId)) {
          refuse(
            'not_linked',
            `No folder on ${deps.machineName()} is linked to ${frame.remoteProjectId}.`,
          );
          return;
        }
        const unavailable = () =>
          refuse(
            'local_server_unavailable',
            'The Agent Hub desktop app is not running its local server.',
          );
        if (!forward(unavailable)) unavailable();
        return;
      }
      case 'review-diff': {
        const refuse = (code: 'not_linked' | 'local_server_unavailable', message: string) =>
          send(conn, {
            type: 'review-diff-result',
            requestId: frame.requestId,
            sessionId: frame.sessionId,
            ok: false,
            code,
            message,
          });
        if (!linked(conn, frame.remoteProjectId)) {
          refuse(
            'not_linked',
            `No folder on ${deps.machineName()} is linked to ${frame.remoteProjectId}.`,
          );
          return;
        }
        const unavailable = () =>
          refuse(
            'local_server_unavailable',
            'The Agent Hub desktop app is not running its local server.',
          );
        if (!forward(unavailable)) unavailable();
        return;
      }
      case 'code-files': {
        const refuse = (status: number, error: string, message: string) =>
          send(conn, {
            type: 'code-files-result',
            requestId: frame.requestId,
            sessionId: frame.sessionId,
            status,
            body: { error, message },
          });
        if (!linked(conn, frame.remoteProjectId)) {
          refuse(
            404,
            'not_linked',
            `No folder on ${deps.machineName()} is linked to ${frame.remoteProjectId}.`,
          );
          return;
        }
        const unavailable = () =>
          refuse(
            503,
            'local_server_unavailable',
            'The Agent Hub desktop app is not running its local server.',
          );
        if (!forward(unavailable)) unavailable();
        return;
      }
      case 'review-branches': {
        const refuse = (code: 'not_linked' | 'local_server_unavailable', message: string) =>
          send(conn, {
            type: 'review-branches-result',
            requestId: frame.requestId,
            sessionId: frame.sessionId,
            ok: false,
            code,
            message,
          });
        if (!linked(conn, frame.remoteProjectId)) {
          refuse(
            'not_linked',
            `No folder on ${deps.machineName()} is linked to ${frame.remoteProjectId}.`,
          );
          return;
        }
        const unavailable = () =>
          refuse(
            'local_server_unavailable',
            'The Agent Hub desktop app is not running its local server.',
          );
        if (!forward(unavailable)) unavailable();
        return;
      }
      case 'finalize-git': {
        const refuse = (code: 'not_linked' | 'local_server_unavailable', message: string) =>
          send(conn, {
            type: 'finalize-git-result',
            requestId: frame.requestId,
            sessionId: frame.sessionId,
            ok: false,
            code,
            message,
          });
        if (!linked(conn, frame.remoteProjectId)) {
          refuse(
            'not_linked',
            `No folder on ${deps.machineName()} is linked to ${frame.remoteProjectId}.`,
          );
          return;
        }
        const unavailable = () =>
          refuse(
            'local_server_unavailable',
            'The Agent Hub desktop app is not running its local server.',
          );
        if (!forward(unavailable)) unavailable();
        return;
      }
      case 'worktree-cleanup': {
        const answer = (outcome: 'not_linked' | 'failed' | 'busy', message: string) =>
          send(conn, {
            type: 'worktree-cleanup-result',
            cleanupId: frame.cleanupId,
            sessionId: frame.sessionId,
            outcome,
            folderName: frame.worktreeName,
            branch: null,
            branchKept: false,
            message,
          });
        if (!linked(conn, frame.remoteProjectId)) {
          answer(
            'not_linked',
            `No folder on ${deps.machineName()} is linked to ${frame.remoteProjectId}.`,
          );
          return;
        }
        if (deps.isCodeModeOpen?.(frame.sessionId)) {
          answer(
            'busy',
            'A Code mode window is open on this session. The folder is removed after it closes.',
          );
          return;
        }
        const unavailable = () =>
          answer('failed', 'The Agent Hub desktop app is not running its local server.');
        if (!forward(unavailable)) unavailable();
        return;
      }
      case 'screencast-start':
      case 'screencast-stop':
      case 'screencast-input':
      case 'screencast-navigate': {
        const refuse = () => {
          if (frame.type === 'screencast-input' || frame.type === 'screencast-navigate') {
            send(conn, {
              type: 'screencast-input-result',
              sessionId: frame.sessionId,
              inputId: frame.inputId,
              ok: false,
              code: 'no_browser',
              message: 'This desktop app cannot stream its preview.',
            });
          } else if (frame.type === 'screencast-start') {
            send(conn, {
              type: 'screencast-state',
              sessionId: frame.sessionId,
              status: 'closed',
              url: null,
              viewport: null,
              busy: false,
            });
          }
        };
        if (
          !deps.screencast ||
          (frame.type === 'screencast-start' && !linked(conn, frame.remoteProjectId))
        ) {
          refuse();
          return;
        }
        deps.screencast.handleHubFrame(conn.hub.url, frame, (f) => send(conn, f));
        return;
      }
      default:
        forward();
    }
  }

  async function open(conn: Connection) {
    // Checked before the key is read, so it never goes out over plain HTTP.
    const insecure = localSessionsTransportRefusal(conn.hub.url);
    if (insecure) {
      halt(conn, insecure);
      return;
    }
    const url = runnerSocketUrl(conn.hub.url);
    if (!url) {
      halt(conn, 'The Hub URL is not valid.');
      return;
    }
    let protocols: string[];
    try {
      protocols = [DESKTOP_RUNNER_SUBPROTOCOL, runnerKeyProtocol(deps.getKey(conn.hub.url))];
    } catch {
      halt(conn, 'No personal key is stored for this Hub. Sign in again.');
      return;
    }
    try {
      conn.folders = await deps.listFolders(conn.hub);
    } catch {
      conn.folders = [];
    }
    if (connections.get(conn.hub.url) !== conn || conn.closing) return;
    setState(conn, 'connecting');
    let socket: RunnerSocket;
    try {
      socket = deps.createSocket(url, protocols);
    } catch (err) {
      conn.message = (err as Error)?.message || 'Could not open the connection.';
      scheduleReconnect(conn);
      return;
    }
    conn.socket = socket;
    conn.welcomed = false;
    conn.helloAutomatedTurns = null;
    conn.helloWorkerSessionCap = null;
    conn.helloReviewerEngine = null;
    socket.addEventListener('open', () => {
      const automatedTurns =
        deps.settings.automatedTurnsAllowed(conn.hub.url) &&
        !deps.settings.automatedTurnsOffUnsent(conn.hub.url);
      const workerSessionCap = deps.settings.workerSessionCap(conn.hub.url);
      conn.helloAutomatedTurns = automatedTurns;
      conn.helloWorkerSessionCap = workerSessionCap;
      const reviewerEngine = deps.settings.reviewerEngine(conn.hub.url);
      conn.helloReviewerEngine = reviewerEngine;
      send(conn, {
        type: 'hello',
        protocolVersion: DESKTOP_RUNNER_PROTOCOL_VERSION,
        machineId: deps.settings.machineId(),
        machineName: deps.machineName().slice(0, 255),
        appVersion: deps.appVersion().slice(0, 64),
        folders: conn.folders,
        capabilities: DESKTOP_RUNNER_CAPABILITIES.filter(
          (c) =>
            (c !== 'preview-screencast' || !!deps.screencast) &&
            (c !== 'session-handoff' || !!deps.pushBranch) &&
            (c !== 'session-adopt' || !!deps.fetchBranch) &&
            // Local Finalize ends in the hand-off push, which main runs.
            (c !== 'finalize-local' || !!deps.pushBranch),
        ),
        automatedTurns,
        ...(workerSessionCap !== null ? { workerSessionCap } : {}),
        ...(reviewerEngine ? { reviewerEngine } : {}),
      });
    });
    socket.addEventListener('message', (ev) => {
      // A message already queued on a stopped or replaced connection must not
      // start work after the server was told this Hub is gone.
      if (conn.socket !== socket || conn.closing || connections.get(conn.hub.url) !== conn) {
        return;
      }
      if (typeof ev.data !== 'string') return;
      const parsed = parseHubToRunnerFrame(ev.data);
      if (!parsed.ok) {
        logger.warn(`[desktop-runner] dropped frame from ${conn.hub.url}: ${parsed.error}`);
        return;
      }
      onHubFrame(conn, parsed.frame);
    });
    // Node's WHATWG WebSocket reports a failed handshake (e.g. the Hub's 401)
    // with `error` and no `close`, so both events end the socket, once.
    let ended = false;
    const onEnd = (code: number, reason: string) => {
      if (ended) return;
      ended = true;
      if (conn.socket !== socket) return;
      conn.socket = null;
      // The Hub that owned this connection's terminals and turns is gone;
      // a reconnect reopens terminals and gets a fresh snapshot.
      hubClosed(conn);
      if (conn.closing || connections.get(conn.hub.url) !== conn) return;
      if (code === DESKTOP_RUNNER_CLOSE.protocolError) {
        halt(conn, reason || 'This app and the Hub speak different versions.');
        return;
      }
      conn.message = reason || null;
      if (conn.welcomed) {
        scheduleReconnect(conn);
        return;
      }
      void retryOrStopAfterFailedHandshake(conn);
    };
    socket.addEventListener('error', () => {
      // An open socket's error is followed by close. A failed handshake's is
      // not, and calling close() on it would only raise another error.
      if (socket.readyState === OPEN) return;
      onEnd(1006, '');
    });
    socket.addEventListener('close', (ev) => onEnd(ev.code, ev.reason));
  }

  /** Never authenticated: stop when the Hub now rejects the key, else back off and retry. */
  async function retryOrStopAfterFailedHandshake(conn: Connection) {
    let verdict: 'ok' | 'rejected' | 'unknown' = 'unknown';
    try {
      verdict = await deps.checkKey(conn.hub);
    } catch {
      verdict = 'unknown';
    }
    if (conn.closing || connections.get(conn.hub.url) !== conn || conn.socket) return;
    if (verdict === 'rejected') {
      halt(conn, 'The Hub rejected the saved key. Sign in again.');
      return;
    }
    scheduleReconnect(conn);
  }

  /** Stop for good until something changes: drop the connection, keep the reason. */
  function halt(conn: Connection, message: string) {
    if (connections.get(conn.hub.url) !== conn) return;
    conn.closing = true;
    connections.delete(conn.hub.url);
    if (conn.timer) clearTimer(conn.timer);
    conn.timer = null;
    stopped.set(conn.hub.url, message);
    notify();
  }

  function stop(url: string, reason = 'Disconnected') {
    const conn = connections.get(url);
    if (!conn) return;
    conn.closing = true;
    connections.delete(url);
    if (conn.timer) clearTimer(conn.timer);
    const hadSocket = conn.socket !== null;
    try {
      conn.socket?.close(1000, reason);
    } catch {
      /* already closed */
    }
    conn.socket = null;
    if (hadSocket) hubClosed(conn);
    notify();
  }

  /**
   * The local server stopped (it crashed, or was restarted): every turn it
   * was running is lost. Each Hub is told so at once, so its session ends the
   * turn and sends what was queued behind it, instead of waiting for a
   * `turn-done` that will never come.
   */
  function localServerGone(how: string) {
    for (const [url, turns] of inflight) {
      inflight.delete(url);
      const conn = connections.get(url);
      for (const [turnId, sessionId] of turns) {
        automated.end(url, turnId);
        if (!conn) continue;
        send(conn, {
          type: 'turn-error',
          turnId,
          sessionId,
          code: 'local_server_unavailable',
          message: `The Agent Hub local server on ${deps.machineName()} ${how} during this turn, so the turn was lost. Send the message again.`,
        });
      }
    }
    notify();
  }

  function hubClosed(conn: Connection) {
    inflight.delete(conn.hub.url);
    automated.hubClosed(conn.hub.url);
    try {
      deps.screencast?.hubClosed(conn.hub.url);
    } catch (err) {
      logger.warn(`[desktop-runner] screencast cleanup failed: ${(err as Error).message}`);
    }
    try {
      deps.forwardToServer({ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: conn.hub.url });
    } catch {
      /* the server is gone, and so is what it held */
    }
  }

  /**
   * Open connections for allowed, signed-in Hubs and close the rest. Routine
   * calls leave stopped Hubs stopped; pass `retryStopped` after a user action
   * that may have fixed why they stopped.
   */
  function sync(opts: { retryStopped?: boolean } = {}) {
    if (opts.retryStopped) stopped.clear();
    const wanted = new Map<string, RunnerHub>();
    const hubs = deps.hubs();
    // Before any Hub is judged, so a Hub turned off under the old default stays off.
    deps.settings.migrateAllow(hubs.map((h) => h.url));
    for (const hub of hubs) {
      if (hub.status !== 'signed_out' && deps.settings.isAllowed(hub.url)) wanted.set(hub.url, hub);
    }
    for (const url of [...connections.keys()]) {
      const conn = connections.get(url)!;
      if (!wanted.has(url) || wanted.get(url)!.id !== conn.hub.id) {
        // The Hub refuses messages for this machine's sessions only when the
        // user turned local sessions off; a sign-out or quit lets them queue.
        stop(url, deps.settings.isAllowed(url) ? 'Disconnected' : DESKTOP_RUNNER_TURNED_OFF_REASON);
      }
    }
    for (const [url, hub] of wanted) {
      if (connections.has(url) || stopped.has(url)) continue;
      const conn: Connection = {
        hub,
        socket: null,
        state: 'connecting',
        message: null,
        attempt: 0,
        timer: null,
        folders: [],
        closing: false,
        welcomed: false,
        helloAutomatedTurns: null,
        helloWorkerSessionCap: null,
        helloReviewerEngine: null,
      };
      connections.set(url, conn);
      void open(conn);
    }
    notify();
  }

  /**
   * The local server checked a session folder; push it and tell the Hub how
   * it went. The answer goes to the Hub's connection as it is when the push
   * ends, so a reconnect in between still gets it.
   */
  async function runPush(msg: Record<string, unknown>) {
    const str = (k: string) => (typeof msg[k] === 'string' ? (msg[k] as string) : '');
    const hubUrl = str('hubUrl');
    const requestId = str('requestId');
    const sessionId = str('sessionId');
    const target = msg.target === 'hub' || msg.target === 'origin' ? msg.target : null;
    const protectedBranches = Array.isArray(msg.protectedBranches)
      ? msg.protectedBranches.filter((b): b is string => typeof b === 'string')
      : [];
    if (!connections.has(hubUrl) || !requestId || !sessionId || !target || !deps.pushBranch) {
      return;
    }
    let result: SessionBranchPushResult;
    try {
      result = await deps.pushBranch({
        hubUrl,
        projectId: str('remoteProjectId'),
        target,
        cwd: str('cwd'),
        branch: str('branch'),
        headSha: str('headSha'),
        protectedBranches,
      });
    } catch (err) {
      result = { ok: false, error: (err as Error)?.message || 'git push failed' };
    }
    const conn = connections.get(hubUrl);
    if (!conn) return;
    send(
      conn,
      result.ok
        ? {
            type: 'push-result',
            requestId,
            sessionId,
            ok: true,
            branch: str('branch'),
            headSha: str('headSha'),
          }
        : {
            type: 'push-result',
            requestId,
            sessionId,
            ok: false,
            code: 'push_failed',
            message: result.error.slice(0, 4000),
          },
    );
  }

  /**
   * The local server checked the linked repo for a session moving here;
   * fetch the Hub's branch into it and tell the Hub how it went.
   */
  async function runFetch(msg: Record<string, unknown>) {
    const str = (k: string) => (typeof msg[k] === 'string' ? (msg[k] as string) : '');
    const hubUrl = str('hubUrl');
    const requestId = str('requestId');
    const sessionId = str('sessionId');
    const target = msg.target === 'hub' || msg.target === 'origin' ? msg.target : null;
    if (!connections.has(hubUrl) || !requestId || !sessionId || !target || !deps.fetchBranch) {
      return;
    }
    let result: SessionBranchFetchResult;
    try {
      result = await deps.fetchBranch({
        hubUrl,
        projectId: str('remoteProjectId'),
        target,
        cwd: str('cwd'),
        branch: str('branch'),
        headSha: str('headSha'),
      });
    } catch (err) {
      result = { ok: false, error: (err as Error)?.message || 'git fetch failed' };
    }
    const conn = connections.get(hubUrl);
    if (!conn) return;
    send(
      conn,
      result.ok
        ? { type: 'adopt-result', requestId, sessionId, ok: true }
        : {
            type: 'adopt-result',
            requestId,
            sessionId,
            ok: false,
            code: 'fetch_failed',
            message: result.error.slice(0, 4000),
          },
    );
  }

  /** A frame the local server sent for a Hub. */
  function handleServerMessage(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    if ((raw as { type?: unknown }).type === DESKTOP_RUNNER_IPC_PUSH) {
      void runPush(raw as Record<string, unknown>);
      return true;
    }
    if ((raw as { type?: unknown }).type === DESKTOP_RUNNER_IPC_FETCH) {
      void runFetch(raw as Record<string, unknown>);
      return true;
    }
    const msg = raw as { type?: unknown; hubUrl?: unknown; frame?: unknown };
    if (msg.type !== DESKTOP_RUNNER_IPC_OUT || typeof msg.hubUrl !== 'string') return false;
    const conn = connections.get(msg.hubUrl);
    const parsed = parseRunnerToHubFrame(msg.frame);
    if (!conn || !parsed.ok) return true;
    // Last check before a worktree removal: a Code mode window opened since
    // the request arrived still holds the folder. Answer for the Hub: not now.
    if (
      parsed.frame.type === 'worktree-cleanup-confirm' &&
      deps.isCodeModeOpen?.(parsed.frame.sessionId)
    ) {
      deps.forwardToServer({
        type: DESKTOP_RUNNER_IPC_IN,
        hubUrl: conn.hub.url,
        hubId: conn.hub.id,
        frame: {
          type: 'worktree-cleanup-confirmed',
          cleanupId: parsed.frame.cleanupId,
          sessionId: parsed.frame.sessionId,
          proceed: false,
          inUse: true,
        },
      });
      return true;
    }
    let frame = parsed.frame;
    if (frame.type === 'turn-done' || frame.type === 'turn-error') {
      inflight.get(conn.hub.url)?.delete(frame.turnId);
      const tracked = automated.get(conn.hub.url, frame.turnId);
      automated.end(conn.hub.url, frame.turnId);
      if (frame.type === 'turn-done' && frame.cancelled && tracked?.stopping) {
        frame = { ...frame, stoppedOnMachine: true };
      }
    }
    send(conn, frame);
    return true;
  }

  /** Re-read linked folders and tell connected Hubs. */
  async function refreshFolders() {
    for (const conn of connections.values()) {
      try {
        conn.folders = await deps.listFolders(conn.hub);
      } catch {
        continue;
      }
      send(conn, { type: 'folders', folders: conn.folders });
    }
  }

  function status(hubUrl: string): RunnerStatus {
    const base = normalizeRemoteBase(hubUrl) ?? hubUrl;
    const allowed = deps.settings.isAllowed(base);
    const automatedTurns = deps.settings.automatedTurnsAllowed(base);
    const workerSessionCap = deps.settings.workerSessionCap(base);
    const hubWorkerSessionCap = hubDefaultCaps.get(base) ?? null;
    const reviewerEngine = deps.settings.reviewerEngine(base);
    const conn = connections.get(base);
    if (!conn) {
      const reason = allowed ? stopped.get(base) : undefined;
      if (reason) {
        return {
          allowed,
          automatedTurns,
          workerSessionCap,
          hubWorkerSessionCap,
          reviewerEngine,
          state: 'stopped',
          message: reason,
        };
      }
      return {
        allowed,
        automatedTurns,
        workerSessionCap,
        hubWorkerSessionCap,
        reviewerEngine,
        state: 'off',
        message: allowed ? 'Signed out of this Hub.' : null,
      };
    }
    return {
      allowed,
      automatedTurns,
      workerSessionCap,
      hubWorkerSessionCap,
      reviewerEngine,
      state: conn.state,
      message: conn.message,
    };
  }

  /** Throws when turning local sessions on for a Hub reached over plain public HTTP. */
  function setAllowed(hubUrl: string, allowed: boolean) {
    const insecure = allowed ? localSessionsTransportRefusal(hubUrl) : null;
    if (insecure) throw new Error(insecure);
    deps.settings.setAllowed(hubUrl, allowed);
    sync({ retryStopped: true });
  }

  /**
   * Store the switch for automated turns and tell the Hub now, without
   * reconnecting, so a running turn is not interrupted. An off the Hub did not
   * hear about is reported in the next hello.
   */
  function setAutomatedTurnsAllowed(hubUrl: string, allowed: boolean) {
    deps.settings.setAutomatedTurnsAllowed(hubUrl, allowed);
    const base = normalizeRemoteBase(hubUrl) ?? hubUrl;
    const conn = connections.get(base);
    const sent = !!conn && conn.welcomed && send(conn, runnerSettingsFrame(base));
    if (!allowed && !sent) deps.settings.setAutomatedTurnsOffUnsent(base, true);
    // Between hello and welcome the Hub already acted on the hello (it drains
    // held turns on connect), so no later frame can take it back in order.
    // Start the handshake again: this connection has no turns yet, and the
    // new hello carries the switch, or off while an off is unsent.
    if (conn?.socket && !conn.welcomed && conn.helloAutomatedTurns !== null) {
      stop(base, 'Automated turns setting changed');
      sync();
    }
    deps.onAutomatedTurnsChange?.();
  }

  /**
   * Store how many epic workers this machine runs at once for the Hub and
   * tell it now, without reconnecting. The Hub applies it to the next card it
   * dispatches; workers already running keep running. Before the Hub's
   * welcome, the welcome handler sends it if the hello carried another value.
   */
  function setWorkerSessionCap(hubUrl: string, cap: number | null) {
    deps.settings.setWorkerSessionCap(hubUrl, cap);
    const base = normalizeRemoteBase(hubUrl) ?? hubUrl;
    const conn = connections.get(base);
    if (conn?.welcomed) send(conn, runnerSettingsFrame(base));
    notify();
  }

  function setReviewerEngine(hubUrl: string, engine: string | null) {
    deps.settings.setReviewerEngine(hubUrl, engine);
    const base = normalizeRemoteBase(hubUrl) ?? hubUrl;
    const conn = connections.get(base);
    if (conn?.welcomed) send(conn, runnerSettingsFrame(base));
    notify();
  }

  /**
   * Stop an automated turn here: the local server gets the same cancel the
   * Hub's Stop sends, and its `turn-done` tells the Hub it was stopped here.
   */
  function stopAutomatedTurn(hubUrl: string, turnId: string): boolean {
    const conn = connections.get(hubUrl);
    const turn = automated.get(hubUrl, turnId);
    if (!conn || !turn) return false;
    // Stopping hides Stop in the tray, so it holds only while the cancel is
    // on its way: a refusal now or a failed delivery later offers Stop again.
    // The local server answers over IPC, never synchronously.
    const sent = deps.forwardToServer(
      {
        type: DESKTOP_RUNNER_IPC_IN,
        hubUrl: conn.hub.url,
        hubId: conn.hub.id,
        frame: { type: 'cancel', turnId },
      },
      () => automated.setStopping(hubUrl, turnId, false),
    );
    if (sent) automated.setStopping(hubUrl, turnId, true);
    return sent;
  }

  return {
    sync,
    stopAll: () => {
      for (const url of [...connections.keys()]) stop(url);
    },
    handleServerMessage,
    localServerGone,
    refreshFolders,
    status,
    setAllowed,
    setAutomatedTurnsAllowed,
    setWorkerSessionCap,
    setReviewerEngine,
    stopAutomatedTurn,
    automatedTurns: (): AutomatedTurn[] => automated.list(),
    automatedTurn: (hubUrl: string, turnId: string) => automated.get(hubUrl, turnId),
    automatedTurnForSession: (sessionId: string) => automated.forSession(sessionId),
  };
}

export type DesktopRunner = ReturnType<typeof createDesktopRunner>;

/** Folders linked to `hub`'s projects, from the local server's project list. */
export function linkedFolders(
  projects: Array<{
    cwd: string;
    remoteLink?: { hubId?: string; hubUrl?: string; projectId?: string } | null;
  }>,
  hub: RunnerHub,
): RunnerFolder[] {
  const out = new Map<string, RunnerFolder>();
  for (const p of projects) {
    const link = p.remoteLink;
    if (!link?.projectId || !ID_RE.test(link.projectId)) continue;
    const sameHub =
      (link.hubId && link.hubId === hub.id) || normalizeRemoteBase(link.hubUrl) === hub.url;
    if (!sameHub) continue;
    const parts = p.cwd.split(/[\\/]+/).filter(Boolean);
    out.set(link.projectId, {
      remoteProjectId: link.projectId,
      folderName: (parts[parts.length - 1] ?? p.cwd).slice(0, 255),
    });
  }
  return [...out.values()];
}

/**
 * The Remote Hubs bridge service with the runner opt-in added: each listed
 * Hub carries its `runner` status, `setRunnerAllowed` flips the opt-in, and
 * changes to the stored Hubs resync the connections.
 */
export function withRunnerOps(
  service: RemoteHubService,
  runner: Pick<
    DesktopRunner,
    | 'status'
    | 'setAllowed'
    | 'sync'
    | 'setAutomatedTurnsAllowed'
    | 'setWorkerSessionCap'
    | 'setReviewerEngine'
  >,
  machine?: { id(): string; name(): string },
): RemoteHubBridgeService {
  const withStatus = <T extends { url: string }>(hub: T) => ({
    ...hub,
    runner: runner.status(hub.url),
  });
  // Every op that changes a Hub resyncs first (signing in or re-verifying may
  // have fixed a stopped runner), then returns Hubs with the status as it is
  // after that sync, so the Remote Hubs row never loses its runner controls.
  const thenSync =
    <A, R>(fn: (args: A) => Promise<R>, decorate: (result: R) => R = (r) => r) =>
    async (args: A): Promise<R> => {
      let result: R;
      try {
        result = await fn(args);
      } finally {
        runner.sync({ retryStopped: true });
      }
      return decorate(result);
    };
  const withHubStatus = <R extends { hub: { url: string } }>(result: R): R => ({
    ...result,
    hub: withStatus(result.hub),
  });
  return {
    ...service,
    list: () => service.list().map(withStatus),
    addManual: thenSync(service.addManual, withHubStatus),
    addReuse: thenSync(service.addReuse, withHubStatus),
    verify: thenSync(service.verify, withStatus),
    // The removed Hub has no runner any more; its row disappears.
    remove: thenSync(service.remove),
    // Which machine uploaded sessions ran on. Named even while local sessions
    // from that Hub are off: the Hub refuses an upload it cannot attribute
    // yet, so it is retried instead of completing as Cloud for good.
    runnerMachine: ({ url }) => {
      if (typeof url !== 'string' || !url) {
        throw new RemoteHubError('invalid_request', 'url is required.');
      }
      if (!machine) return null;
      return { machineId: machine.id(), machineName: machine.name().slice(0, 255) };
    },
    setRunnerAllowed: ({ id, allowed, automatedTurns, workerSessionCap, reviewerEngine }) => {
      const valid = (v: unknown) => v === undefined || typeof v === 'boolean';
      if (
        !valid(allowed) ||
        !valid(automatedTurns) ||
        (allowed === undefined &&
          automatedTurns === undefined &&
          workerSessionCap === undefined &&
          reviewerEngine === undefined)
      ) {
        throw new RemoteHubError(
          'invalid_request',
          'allowed or automatedTurns must be true or false.',
        );
      }
      let cap: number | null | undefined;
      if (workerSessionCap !== undefined) {
        try {
          cap = normalizeWorkerSessionCap(workerSessionCap);
        } catch (err) {
          throw new RemoteHubError('invalid_request', (err as Error).message);
        }
      }
      let engine: string | null | undefined;
      if (reviewerEngine !== undefined) {
        try {
          engine = normalizeReviewerEngine(reviewerEngine);
        } catch (err) {
          throw new RemoteHubError('invalid_request', (err as Error).message);
        }
      }
      const hub = service.list().find((h) => h.id === id);
      if (!hub) throw new RemoteHubError('unknown_hub', 'No remote Hub with that id.');
      if (allowed === true) {
        const insecure = localSessionsTransportRefusal(hub.url);
        if (insecure) throw new RemoteHubError('invalid_request', insecure);
      }
      if (engine !== undefined) runner.setReviewerEngine(hub.url, engine);
      if (typeof allowed === 'boolean') runner.setAllowed(hub.url, allowed);
      if (typeof automatedTurns === 'boolean') {
        if (automatedTurns && !runner.status(hub.url).allowed) {
          throw new RemoteHubError(
            'invalid_request',
            'Allow local sessions from this Hub before allowing automated turns.',
          );
        }
        runner.setAutomatedTurnsAllowed(hub.url, automatedTurns);
      }
      if (cap !== undefined) {
        const status = runner.status(hub.url);
        if (cap !== null && !(status.allowed && status.automatedTurns)) {
          throw new RemoteHubError(
            'invalid_request',
            'Allow automated turns from this Hub before setting how many epic workers run here.',
          );
        }
        runner.setWorkerSessionCap(hub.url, cap);
      }
      return withStatus(hub);
    },
  };
}
