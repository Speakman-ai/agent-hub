/**
 * Local preview for desktop-run sessions, on the user's machine.
 *
 * The desktop app's local server watches which ports the session's processes
 * listen on (see `port-detect.ts`) and, when asked, runs the project's
 * `prEnv.devServer` command in the linked folder. Every change is reported to
 * the Hub as a `preview-status` frame, which the Hub turns into the session's
 * preview event, so the pane shows `http://localhost:<port>`.
 *
 * The dev server is a background shell of the local server (the runtime
 * behind `bg.sh`), labelled "preview". That runtime owns the process: its
 * own process group, stop with a grace period and force kill, log capture,
 * reaping after a restart, and the Background shells panel. This module
 * only starts it, reads its status and log, and asks it to stop.
 *
 * Polling runs only while the session is in use: a turn is running, its
 * terminal is open, the dev server is running, or the Hub renewed a watch
 * lease because someone has the preview pane open.
 *
 * Stop is human-only, as on the cloud: only the Hub's `preview-stop` (sent by
 * the pane's Stop button) ends the dev server. The agent's `preview` tool can
 * start it but has no stop.
 */
import type { LocalVerifyClient } from './local-host.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  LocalDevServerSpec,
  LocalPreviewServerStatus,
  RunnerPreviewStatusFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  localPreviewPort,
  PREVIEW_LOG_TAIL_MAX_LINES,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  detectPlatform,
  detectSession,
  isPathUnder,
  type DetectPlatform,
  type KnownProcesses,
  type SessionDetection,
} from './port-detect.js';

/** Where a dev server's process lives: the local server's background shell runtime. */
export interface DevServerHost {
  /** Start `command` via `sh -c` in `cwd`; returns the shell id. Throws when it cannot start. */
  start(input: { sessionId: string; projectId: string; command: string; cwd: string }): string;
  /** Stop the shell's whole process group (grace period, then force). */
  stop(shellId: string): Promise<void>;
  /** The shell's status, or null when it is unknown. */
  status(shellId: string): { running: boolean; status: string; exitCode: number | null } | null;
  logTail(shellId: string, limit: number): string[];
  /** Called with the shell id whenever a shell finishes, however it ended. */
  onEnded(listener: (shellId: string) => void): () => void;
}

export interface LocalPreviewManagerDeps {
  platform: DetectPlatform;
  /**
   * Ports and owning process identities. `rootPids` are live processes the
   * session runs; `known` is the previous result's `owned`.
   */
  detect(
    folder: string,
    rootPids: ReadonlySet<number>,
    known: KnownProcesses,
  ): Promise<SessionDetection>;
  devServers: DevServerHost;
  send(hubUrl: string, frame: RunnerPreviewStatusFrame): void;
  /**
   * Processes the session is running right now: its terminal shell, the
   * agent CLI of a running turn, its background shells (the dev server is
   * one). Their descendants count as the session's even when their cwd is
   * elsewhere or unknown (Windows exposes no cwd, and `npm run dev` runs a
   * global node.exe). Sampled on every poll; only live processes belong here.
   */
  sessionRootPids?: (sessionId: string) => Iterable<number>;
  pollMs?: number;
  leaseMs?: number;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  logger?: { warn: (m: string) => void };
}

export interface LocalPreviewSnapshot {
  sessionId: string;
  ports: number[];
  server: LocalPreviewServerStatus;
  message: string | null;
  logTail: string[];
  /** The port the dev server was configured for, when known. */
  configuredPort: number | null;
  hasDevServer: boolean;
}

interface SessionState {
  sessionId: string;
  hubUrl: string;
  folder: string;
  /** Local project the folder belongs to; the background shell is filed under it. */
  projectId: string | null;
  leaseUntil: number;
  holds: number;
  ports: number[];
  server: LocalPreviewServerStatus;
  message: string | null;
  spec: LocalDevServerSpec | null;
  /** The dev server's background shell, from start until it finishes. */
  shellId: string | null;
  /** Kept after the shell finishes so the boot log stays readable. */
  lastShellId: string | null;
  /** Stop was requested for `shellId`; its end reads as stopped, not failed. */
  stopping: boolean;
  /**
   * Listening processes detection attributed to the session, by pid and
   * start token. A server launched from the terminal or by the agent stays
   * the session's after its launcher exits, but a reused pid does not.
   */
  owned: Map<number, string>;
  lastSent: string;
  /** Was being polled at the last timer check; see `ensureTimer`. */
  polled: boolean;
  detectSeq: number;
}

export const LOCAL_PREVIEW_POLL_MS = 3_000;
export const LOCAL_PREVIEW_LEASE_MS = 5 * 60_000;
export const LOCAL_PREVIEW_SHELL_LABEL = 'preview';
export const LOCAL_PREVIEW_WINDOWS_START_UNAVAILABLE =
  'Start preview is not available on Windows yet. Run your dev server in the session terminal; the preview finds it once it listens on a port.';
const MAX_OWNED = 64;

export type LocalPreviewStartResult = { ok: true } | { ok: false; error: string };

/** POSIX single-quote a value for `sh -c`. */
function shQuote(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/** The `sh -c` command for a spec: plain env and PORT exported, then build && start. */
export function devServerShellCommand(spec: LocalDevServerSpec): string {
  const env: Record<string, string> = { ...spec.env };
  if (spec.port !== null) env.PORT = String(spec.port);
  const exports = Object.entries(env).map(([k, v]) => `export ${k}=${shQuote(v)}; `);
  const run = spec.buildCommand?.trim()
    ? `${spec.buildCommand.trim()} && ${spec.startCommand.trim()}`
    : spec.startCommand.trim();
  return `${exports.join('')}${run}`;
}

export function createLocalPreviewManager(deps: LocalPreviewManagerDeps) {
  const pollMs = deps.pollMs ?? LOCAL_PREVIEW_POLL_MS;
  const leaseMs = deps.leaseMs ?? LOCAL_PREVIEW_LEASE_MS;
  const now = deps.now ?? Date.now;
  const setIntervalFn = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = deps.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout));
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  const sessions = new Map<string, SessionState>();
  let timer: unknown = null;
  let polling = false;

  function active(s: SessionState): boolean {
    return s.holds > 0 || s.leaseUntil > now() || s.shellId !== null;
  }

  /**
   * Start or stop the poll timer to match which sessions are in use. Every
   * session that just stopped being polled (dev server finished, last hold
   * released, watch lease expired) gets one final detection, published
   * before it goes idle, so the Hub never keeps ports nobody observes.
   */
  function ensureTimer() {
    let any = false;
    for (const s of sessions.values()) {
      const on = active(s);
      if (s.polled && !on) void refresh(s);
      s.polled = on;
      any ||= on;
    }
    if (any && timer === null) timer = setIntervalFn(() => void poll(), pollMs);
    else if (!any && timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
  }

  function logsOf(s: SessionState): string[] {
    const id = s.shellId ?? s.lastShellId;
    if (!id) return [];
    try {
      return deps.devServers.logTail(id, PREVIEW_LOG_TAIL_MAX_LINES);
    } catch {
      return [];
    }
  }

  function report(s: SessionState) {
    const f: RunnerPreviewStatusFrame = {
      type: 'preview-status',
      sessionId: s.sessionId,
      ports: s.ports,
      server: s.server,
      message: s.message,
      logTail: logsOf(s),
    };
    const key = JSON.stringify(f);
    if (key === s.lastSent) return;
    s.lastSent = key;
    try {
      deps.send(s.hubUrl, f);
    } catch (err) {
      logger.warn(`[local-preview] send failed: ${(err as Error).message}`);
    }
  }

  /**
   * Fold the shell's status into the session. The runtime reports a shell
   * finished only once its process group is gone, so this is the one place
   * a dev server's end is recorded.
   */
  function syncShell(s: SessionState) {
    const id = s.shellId;
    if (!id) return;
    const st = deps.devServers.status(id);
    if (st?.running) return;
    s.shellId = null;
    s.lastShellId = id;
    if (s.stopping || st?.status === 'stopped') {
      s.server = 'stopped';
      s.message = 'Stopped.';
    } else {
      s.server = 'failed';
      s.message =
        st?.exitCode != null
          ? `The dev server exited with code ${st.exitCode}.`
          : 'The dev server is no longer running.';
    }
    s.stopping = false;
  }

  function updateServerFromPorts(s: SessionState) {
    if (s.server !== 'starting' || !s.shellId) return;
    if (localPreviewPort(s.ports, s.spec?.port ?? null) !== null) {
      s.server = 'ready';
      s.message = null;
    }
  }

  function liveRoots(s: SessionState): Set<number> {
    const roots = new Set<number>();
    try {
      for (const pid of deps.sessionRootPids?.(s.sessionId) ?? []) {
        if (Number.isInteger(pid) && pid > 1) roots.add(pid);
      }
    } catch {
      /* no extra roots this poll */
    }
    return roots;
  }

  async function refresh(s: SessionState): Promise<void> {
    syncShell(s);
    const seq = ++s.detectSeq;
    let found: SessionDetection;
    try {
      found = await deps.detect(s.folder, liveRoots(s), s.owned);
    } catch {
      return;
    }
    // Detections can overlap (poll, final check, tool op); only the newest applies.
    if (sessions.get(s.sessionId) !== s || seq !== s.detectSeq) return;
    s.owned = new Map([...found.owned].slice(0, MAX_OWNED));
    s.ports = found.ports;
    syncShell(s);
    updateServerFromPorts(s);
    report(s);
  }

  async function poll() {
    if (polling) return;
    polling = true;
    try {
      for (const s of [...sessions.values()]) {
        if (active(s)) await refresh(s);
      }
    } finally {
      polling = false;
      ensureTimer();
    }
  }

  deps.devServers.onEnded((shellId) => {
    for (const s of sessions.values()) {
      if (s.shellId !== shellId) continue;
      syncShell(s);
      report(s);
      ensureTimer();
      // Still in use for another reason: publish the released ports now.
      if (s.polled) void refresh(s);
    }
  });

  /** The session's state, created or rebound to `hubUrl`/`folder`. */
  function track(
    sessionId: string,
    hubUrl: string,
    folder: string,
    projectId?: string | null,
  ): SessionState {
    const existing = sessions.get(sessionId);
    if (existing) {
      existing.hubUrl = hubUrl;
      existing.folder = folder;
      if (projectId) existing.projectId = projectId;
      return existing;
    }
    const s: SessionState = {
      sessionId,
      hubUrl,
      folder,
      projectId: projectId ?? null,
      leaseUntil: 0,
      holds: 0,
      ports: [],
      server: 'idle',
      message: null,
      spec: null,
      shellId: null,
      lastShellId: null,
      stopping: false,
      owned: new Map(),
      lastSent: '',
      polled: false,
      detectSeq: 0,
    };
    sessions.set(sessionId, s);
    return s;
  }

  function resolveCwd(folder: string, rel: string | null): string | null {
    const p = deps.platform === 'win32' ? path.win32 : path.posix;
    const cwd = p.resolve(folder, rel ?? '.');
    return isPathUnder(cwd, folder, deps.platform) ? cwd : null;
  }

  function startDevServer(s: SessionState): LocalPreviewStartResult {
    const refuse = (error: string): LocalPreviewStartResult => {
      s.server = 'failed';
      s.message = error;
      report(s);
      return { ok: false, error };
    };
    syncShell(s);
    if (s.shellId && !s.stopping) return { ok: true };
    // Not a failure of the app: leave the status alone and let the caller retry.
    if (s.shellId) {
      return { ok: false, error: 'The previous dev server is still stopping. Try again shortly.' };
    }
    const spec = s.spec;
    if (!spec) {
      return refuse('This project has no dev server configured (prEnv.devServer.startCommand).');
    }
    if (!s.projectId) return refuse('No local project is linked for this session.');
    // Background shells run `sh -c` in a POSIX process group; there is no
    // Windows path to hand the command to. Say so instead of a doomed spawn.
    if (deps.platform === 'win32') return refuse(LOCAL_PREVIEW_WINDOWS_START_UNAVAILABLE);
    const cwd = resolveCwd(s.folder, spec.cwd);
    if (!cwd) return refuse('The dev server cwd is outside the linked folder.');
    let shellId: string;
    try {
      shellId = deps.devServers.start({
        sessionId: s.sessionId,
        projectId: s.projectId,
        command: devServerShellCommand(spec),
        cwd,
      });
    } catch (err) {
      return refuse(`Could not start the dev server: ${(err as Error).message}`);
    }
    s.shellId = shellId;
    s.lastShellId = shellId;
    s.stopping = false;
    s.server = 'starting';
    s.message = null;
    report(s);
    ensureTimer();
    void refresh(s);
    return { ok: true };
  }

  return {
    /** Someone is viewing the session's preview: poll for a while. */
    watch(sessionId: string, hubUrl: string, folder: string) {
      const s = track(sessionId, hubUrl, folder);
      s.leaseUntil = now() + leaseMs;
      ensureTimer();
      // The viewer wants the current state now, not after the next tick.
      s.lastSent = '';
      void refresh(s);
    },
    /** Keep polling while a turn runs or a terminal is open. Returns the release. */
    hold(sessionId: string, hubUrl: string, folder: string): () => void {
      const s = track(sessionId, hubUrl, folder);
      s.holds += 1;
      ensureTimer();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        s.holds = Math.max(0, s.holds - 1);
        ensureTimer();
      };
    },
    /** Remember the project's dev server for an agent-initiated start. */
    setSpec(
      sessionId: string,
      hubUrl: string,
      folder: string,
      spec: LocalDevServerSpec | null,
      projectId?: string | null,
    ) {
      const s = track(sessionId, hubUrl, folder, projectId);
      // A project whose dev server was removed must not keep the old command.
      s.spec = spec;
    },
    start(
      sessionId: string,
      place?: { hubUrl: string; folder: string; projectId: string },
      spec?: LocalDevServerSpec,
    ): LocalPreviewStartResult {
      const existing = sessions.get(sessionId);
      if (!existing && !place) {
        return { ok: false, error: 'No linked folder is known for this session yet.' };
      }
      const s = place ? track(sessionId, place.hubUrl, place.folder, place.projectId) : existing!;
      if (spec) s.spec = spec;
      return startDevServer(s);
    },
    /** Human stop from the Hub. The shell runtime ends the process group. */
    stop(sessionId: string) {
      const s = sessions.get(sessionId);
      if (!s) return;
      syncShell(s);
      const id = s.shellId;
      if (id && !s.stopping) {
        s.stopping = true;
        s.server = 'stopped';
        s.message = 'Stopping...';
        deps.devServers
          .stop(id)
          .catch((err: unknown) =>
            logger.warn(`[local-preview] stop failed: ${(err as Error).message}`),
          );
      } else if (!id) {
        s.server = 'stopped';
        s.message = 'Stopped.';
      }
      report(s);
    },
    /** Detect now and return the result (the agent's preview tool). */
    async refresh(sessionId: string): Promise<LocalPreviewSnapshot | null> {
      const s = sessions.get(sessionId);
      if (!s) return null;
      await refresh(s);
      return this.snapshot(sessionId);
    },
    snapshot(sessionId: string): LocalPreviewSnapshot | null {
      const s = sessions.get(sessionId);
      if (!s) return null;
      return {
        sessionId,
        ports: [...s.ports],
        server: s.server,
        message: s.message,
        logTail: logsOf(s),
        configuredPort: s.spec?.port ?? null,
        hasDevServer: s.spec !== null,
      };
    },
    hubUrlOf(sessionId: string): string | null {
      return sessions.get(sessionId)?.hubUrl ?? null;
    },
    /** The linked folder the session's preview watches. */
    folderOf(sessionId: string): string | null {
      return sessions.get(sessionId)?.folder ?? null;
    },
    /** Stop polling, e.g. when the local server exits; the shell runtime owns the processes. */
    stopAll() {
      if (timer !== null) clearIntervalFn(timer);
      timer = null;
    },
    /** Polling is on (tests and diagnostics). */
    isPolling: () => timer !== null,
  };
}

export type LocalPreviewManager = ReturnType<typeof createLocalPreviewManager>;

/** One op for Electron's preview browser, pinned to `origin`. */
export interface LocalPreviewDriveRequest {
  sessionId: string;
  origin: string;
  op: string;
  args: Record<string, unknown>;
}

/** Same shape as the cloud drive browser's results (`BrowserToolResult`). */
export interface LocalPreviewDriveResult {
  ok: boolean;
  op: string;
  data?: unknown;
  error?: string;
  imageBase64?: string;
  /** The page URL after the op. */
  url?: string | null;
}

export type LocalPreviewDriveFn = (
  req: LocalPreviewDriveRequest,
) => Promise<LocalPreviewDriveResult>;

/**
 * Process-wide handles, set at boot by the desktop runner host so chat's
 * `preview` tool can reach them. Null outside the desktop app.
 */
export interface LocalPreviewContext {
  manager: LocalPreviewManager;
  drive: LocalPreviewDriveFn;
  /** Records verify evidence on the session's Hub. */
  verification?: LocalVerifyClient;
}

let current: LocalPreviewContext | null = null;

export function setLocalPreviewContext(ctx: LocalPreviewContext | null): void {
  current = ctx;
}

export function getLocalPreviewContext(): LocalPreviewContext | null {
  return current;
}

/**
 * Real port detection on this machine. Null on platforms detection does not
 * cover. Dev servers run through the server's background shell runtime,
 * wired in index.ts.
 */
export function nodeLocalPreviewDeps(): Pick<
  LocalPreviewManagerDeps,
  'platform' | 'detect'
> | null {
  const platform = detectPlatform();
  if (!platform) return null;
  const exec = (cmd: string, args: string[]) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        cmd,
        args,
        { timeout: 10_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (err, stdout) => (err && !stdout ? reject(err) : resolve(String(stdout))),
      );
    });
  return {
    platform,
    detect: (folder, rootPids, known) =>
      detectSession(
        {
          platform,
          exec,
          readFile: (p) => fs.readFile(p, 'utf8'),
          readdir: (p) => fs.readdir(p),
          readlink: (p) => fs.readlink(p),
          realpath: (p) => fs.realpath(p),
        },
        folder,
        rootPids,
        known,
      ),
  };
}
