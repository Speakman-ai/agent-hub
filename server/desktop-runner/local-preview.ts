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
  DesktopRunnerPreviewExclusions,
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
  NO_EXCLUSIONS,
  type DetectExclusions,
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
    exclusions: DetectExclusions,
  ): Promise<SessionDetection>;
  /**
   * Whether the server on a loopback port answers like the Code mode editor.
   * A backstop for detection: a port that does is never the preview. Asked
   * once per listening process and port.
   */
  isEditorPort?: (port: number) => Promise<boolean>;
  /** This local server's pid; its descendants stay the session's, it does not. */
  hostPid?: number;
  devServers: DevServerHost;
  /**
   * Asks the person at this computer before a Hub's dev server command runs
   * for the first time on a linked project, or after it changed. Without it,
   * commands run unasked.
   */
  commandApproval?: DevServerCommandApproval;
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

/** Where a dev server command comes from: a Hub, and the local project its folder belongs to. */
export interface DevServerCommandPlace {
  hubUrl: string;
  projectId: string;
}

/**
 * Everything that decides what a dev server start runs, as approved: the
 * shell command (env exports, port, build and start commands) and the folder
 * it runs in, relative to the linked folder.
 */
export interface DevServerRun {
  command: string;
  cwd: string;
}

export interface DevServerCommandApproval {
  /** The person already allowed exactly this run for this Hub and project. */
  isApproved(place: DevServerCommandPlace, run: DevServerRun): boolean;
  /** Ask the person; resolves true when they allowed it, which also records it. */
  request(
    input: DevServerCommandPlace & DevServerRun & { sessionId: string; droppedEnv: string[] },
  ): Promise<boolean>;
}

export const LOCAL_PREVIEW_AWAITING_APPROVAL =
  'Waiting for you to allow the dev server command in the Agent Hub desktop app on this computer.';
export const LOCAL_PREVIEW_COMMAND_DECLINED =
  'The dev server command was not run: it was declined in the desktop app on this computer.';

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
  /** `spec` came from the project (a turn, a start, or the Hub), not the empty default. */
  specKnown: boolean;
  /** The dev server's background shell, from start until it finishes. */
  shellId: string | null;
  /** Kept after the shell finishes so the boot log stays readable. */
  lastShellId: string | null;
  /** Stop was requested for `shellId`; its end reads as stopped, not failed. */
  stopping: boolean;
  /** The person is being asked to allow the dev server command. */
  awaitingApproval: boolean;
  /**
   * A start is waiting on that answer. Stop clears it, so an answer that
   * arrives after Stop records the choice but launches nothing.
   */
  startAfterApproval: boolean;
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
  let exclusions: DetectExclusions = { ...NO_EXCLUSIONS, hostPid: deps.hostPid ?? null };
  /** Editor-probe verdicts by `pid:start:port`, so each listener is asked once. */
  const editorVerdicts = new Map<string, Promise<boolean>>();
  const MAX_VERDICTS = 512;

  function probeEditor(key: string, port: number): Promise<boolean> {
    let verdict = editorVerdicts.get(key);
    if (!verdict) {
      if (editorVerdicts.size >= MAX_VERDICTS) editorVerdicts.clear();
      const probe = deps.isEditorPort!;
      verdict = probe(port).catch(() => false);
      editorVerdicts.set(key, verdict);
    }
    return verdict;
  }

  /** Drop listeners that answer like the editor, whatever detection said. */
  async function withoutEditorPorts(found: SessionDetection): Promise<SessionDetection> {
    if (!deps.isEditorPort || found.listeners.length === 0) return found;
    const verdicts = await Promise.all(
      found.listeners.map((l) => probeEditor(`${l.pid}:${l.start ?? ''}:${l.port}`, l.port)),
    );
    const editor = found.listeners.filter((_, i) => verdicts[i]);
    if (editor.length === 0) return found;
    const ports = new Set(editor.map((l) => l.port));
    const pids = new Set(editor.map((l) => l.pid));
    return {
      ports: found.ports.filter((p) => !ports.has(p)),
      owned: new Map([...found.owned].filter(([pid]) => !pids.has(pid))),
      listeners: found.listeners.filter((l) => !ports.has(l.port)),
    };
  }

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
      found = await withoutEditorPorts(
        await deps.detect(s.folder, liveRoots(s), s.owned, exclusions),
      );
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
      specKnown: false,
      shellId: null,
      lastShellId: null,
      stopping: false,
      awaitingApproval: false,
      startAfterApproval: false,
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
    const command = devServerShellCommand(spec);
    const approval = deps.commandApproval;
    const place = { hubUrl: s.hubUrl, projectId: s.projectId };
    // A different folder runs a different package's scripts, so it is part
    // of what the person approves.
    // Windows was refused above, so the folder is a POSIX path here.
    const run: DevServerRun = { command, cwd: path.posix.relative(s.folder, cwd) || '.' };
    if (approval && !approval.isApproved(place, run)) {
      s.startAfterApproval = true;
      if (!s.awaitingApproval) {
        s.awaitingApproval = true;
        approval
          .request({
            ...place,
            sessionId: s.sessionId,
            ...run,
            droppedEnv: spec.droppedEnv ?? [],
          })
          .catch((err: unknown) => {
            logger.warn(`[local-preview] approval failed: ${(err as Error).message}`);
            return false;
          })
          .then((allowed) => {
            s.awaitingApproval = false;
            const wanted = s.startAfterApproval && sessions.get(s.sessionId) === s;
            s.startAfterApproval = false;
            if (!wanted) return;
            // The spec may have changed while the person was asked; start
            // checks the current one again.
            if (allowed) startDevServer(s);
            else refuse(LOCAL_PREVIEW_COMMAND_DECLINED);
          });
      }
      s.server = 'idle';
      s.message = LOCAL_PREVIEW_AWAITING_APPROVAL;
      report(s);
      return { ok: false, error: LOCAL_PREVIEW_AWAITING_APPROVAL };
    }
    if (spec.droppedEnv?.length) {
      logger.warn(
        `[local-preview] not setting ${spec.droppedEnv.join(', ')} for the dev server of ${s.sessionId}`,
      );
    }
    let shellId: string;
    try {
      shellId = deps.devServers.start({
        sessionId: s.sessionId,
        projectId: s.projectId,
        command,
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
      s.specKnown = true;
    },
    /**
     * Track the session, and set the spec only when nothing set one yet.
     * `undefined` only tracks.
     */
    setSpecIfUnknown(
      sessionId: string,
      hubUrl: string,
      folder: string,
      spec: LocalDevServerSpec | null | undefined,
      projectId?: string | null,
    ) {
      const s = track(sessionId, hubUrl, folder, projectId);
      if (spec === undefined || s.specKnown) return;
      s.spec = spec;
      s.specKnown = true;
    },
    /** Whether the session's dev server spec has been learned. */
    specKnown(sessionId: string): boolean {
      return sessions.get(sessionId)?.specKnown ?? false;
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
      if (spec) {
        s.spec = spec;
        s.specKnown = true;
      }
      return startDevServer(s);
    },
    /** Human stop from the Hub. The shell runtime ends the process group. */
    stop(sessionId: string) {
      const s = sessions.get(sessionId);
      if (!s) return;
      s.startAfterApproval = false;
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
    /**
     * Main's latest exclusions (Code mode editors, the desktop app). Every
     * session that is polled or still reports ports detects again now, so a
     * preview already showing an editor port drops it without anyone acting.
     */
    setExclusions(next: DesktopRunnerPreviewExclusions) {
      exclusions = { ...next, hostPid: deps.hostPid ?? null };
      for (const s of sessions.values()) {
        if (active(s) || s.ports.length > 0) void refresh(s);
      }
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
  /** Start watching a Hub session this machine runs that no turn has tracked yet; true when watched. */
  watchForWindow?: (sessionId: string) => Promise<boolean>;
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
  'platform' | 'detect' | 'isEditorPort' | 'hostPid'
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
    hostPid: process.pid,
    isEditorPort: (port) => probeCodeServer(port),
    detect: (folder, rootPids, known, exclusions) =>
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
        exclusions,
      ),
  };
}

/**
 * Whether a `/healthz` body is code-server's: `{"status":"alive"|"expired",
 * "lastHeartbeat":<ms>}`. That route answers without the login cookie.
 */
export function isCodeServerHealthBody(body: string): boolean {
  try {
    const v = JSON.parse(body) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const r = v as Record<string, unknown>;
    return (r.status === 'alive' || r.status === 'expired') && typeof r.lastHeartbeat === 'number';
  } catch {
    return false;
  }
}

const EDITOR_PROBE_TIMEOUT_MS = 500;

/** Ask a loopback port whether it is code-server. False on any error or timeout. */
export async function probeCodeServer(
  port: number,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = EDITOR_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/healthz`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) return false;
    if (!(res.headers.get('content-type') ?? '').includes('json')) return false;
    return isCodeServerHealthBody((await res.text()).slice(0, 1024));
  } catch {
    return false;
  }
}
