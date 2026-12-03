/**
 * Keeps the bundled local server alive after boot.
 *
 * The server can exit long after startup (a signal, an exit call in a
 * dependency) and nothing used to bring it back, so local features failed with
 * "fetch failed" until the app was relaunched. The supervisor decides when to
 * restart and tracks the port the server actually bound; main.ts owns the
 * process itself.
 */

/** Delays between restart attempts; the last one repeats. */
export const RESTART_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
/** A run at least this long counts as healthy and resets the backoff. */
export const HEALTHY_UPTIME_MS = 60_000;
/** Consecutive short-lived runs before the supervisor stops restarting. */
export const MAX_QUICK_RESTARTS = 8;

const LISTEN_LINE = /Agent Hub server running on https?:\/\/[^\s:/]+:(\d+)/;

/** Port from the server's "Agent Hub server running on http://host:port" line. */
export function parseServerListenPort(text: string): number | null {
  const m = LISTEN_LINE.exec(text);
  if (!m) return null;
  const port = Number(m[1]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

export function describeServerExit(code: number | null, signal: string | null): string {
  if (signal) return `killed by signal ${signal}${code !== null ? ` (code ${code})` : ''}`;
  if (code !== null) return `exited with code ${code}`;
  return 'exited (no code or signal reported)';
}

export type ServerState = 'starting' | 'running' | 'restarting' | 'stopped' | 'failed';

export type ExitDecision =
  | { action: 'restart'; delayMs: number; attempt: number }
  | { action: 'give-up'; attempts: number }
  | { action: 'none' };

export interface SupervisorDeps {
  /** Spawns a new server process. */
  start: () => void;
  /** Port to use before the server reports the one it bound. */
  defaultPort: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  onStateChange?: (state: ServerState) => void;
}

export interface ServerSupervisor {
  /** First launch. */
  launch(): void;
  /** Call when the server's stdout reports it is listening. */
  markReady(port: number | null): void;
  /**
   * Call from the child's exit handler. Any exit while not quitting is
   * unexpected, including a clean code 0, since the server never exits on its own.
   */
  handleExit(): ExitDecision;
  /** App is quitting: never restart again. */
  stop(): void;
  state(): ServerState;
  port(): number;
}

export function createServerSupervisor(deps: SupervisorDeps): ServerSupervisor {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let current: ServerState = 'stopped';
  let boundPort: number | null = null;
  let startedAt = 0;
  let quickRestarts = 0;
  let stopping = false;
  let timer: unknown = null;

  const setState = (next: ServerState) => {
    if (next === current) return;
    current = next;
    deps.onStateChange?.(next);
  };

  const spawnNow = () => {
    timer = null;
    if (stopping) return;
    setState(current === 'restarting' ? 'restarting' : 'starting');
    startedAt = now();
    deps.start();
  };

  return {
    launch() {
      stopping = false;
      spawnNow();
    },
    markReady(port) {
      if (port) boundPort = port;
      setState('running');
    },
    handleExit() {
      if (stopping) {
        setState('stopped');
        return { action: 'none' };
      }
      const uptime = now() - startedAt;
      if (uptime >= HEALTHY_UPTIME_MS) quickRestarts = 0;
      if (quickRestarts >= MAX_QUICK_RESTARTS) {
        setState('failed');
        return { action: 'give-up', attempts: quickRestarts };
      }
      const delayMs = RESTART_BACKOFF_MS[Math.min(quickRestarts, RESTART_BACKOFF_MS.length - 1)]!;
      quickRestarts += 1;
      setState('restarting');
      timer = setTimer(spawnNow, delayMs);
      return { action: 'restart', delayMs, attempt: quickRestarts };
    },
    stop() {
      stopping = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
      setState('stopped');
    },
    state: () => current,
    port: () => boundPort ?? deps.defaultPort,
  };
}

/**
 * Feeds raw stdout chunks and reports the bound port once a complete startup
 * line arrives. Chunks split anywhere, including inside the port number, so
 * only whole lines are matched.
 */
export function createStartupLineReader(): (chunk: string) => number | null {
  let pending = '';
  let latched = false;
  return (chunk) => {
    if (latched) return null;
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      const port = parseServerListenPort(line);
      if (port) {
        latched = true;
        pending = '';
        return port;
      }
    }
    return null;
  };
}

export interface ServerProcessLike {
  pid?: number | undefined;
  stdout?: { on(event: 'data', fn: (data: Buffer | string) => void): unknown } | null;
  on(event: 'exit', fn: (code: number | null, signal: string | null) => void): unknown;
  on(event: 'error', fn: (err: Error) => void): unknown;
}

export interface ServerProcessHooks {
  onReady(port: number): void;
  /** Called exactly once, for an exit or a spawn that never produced a process. */
  onGone(how: string): void;
  onError?(err: Error): void;
}

/**
 * Wires a server child process to the supervisor's lifecycle. Node emits
 * `error` without `exit` when the spawn itself fails, so both lead to onGone.
 * An `error` on a live process (a failed send or kill) is only reported.
 */
export function watchServerProcess(proc: ServerProcessLike, hooks: ServerProcessHooks): void {
  const read = createStartupLineReader();
  let gone = false;
  const finish = (how: string) => {
    if (gone) return;
    gone = true;
    hooks.onGone(how);
  };
  proc.stdout?.on('data', (data) => {
    // stdout can still flush after exit; a dead process is never ready.
    if (gone) return;
    const port = read(data.toString());
    if (port) hooks.onReady(port);
  });
  proc.on('error', (err) => {
    hooks.onError?.(err);
    if (proc.pid === undefined) finish(`failed to start: ${err.message}`);
  });
  proc.on('exit', (code, signal) => finish(describeServerExit(code, signal)));
}

/** Banner copy for a window while the local server is down, or null when none is needed. */
export function localServerBannerText(state: ServerState): string | null {
  switch (state) {
    case 'starting':
      return 'The local Agent Hub server is starting. Local sessions are unavailable until it is up.';
    case 'restarting':
      return 'The local Agent Hub server stopped and is restarting. Local sessions are unavailable until it is back.';
    case 'failed':
      return 'The local Agent Hub server keeps stopping. Quit and reopen Agent Hub; server.log has the details.';
    default:
      return null;
  }
}
