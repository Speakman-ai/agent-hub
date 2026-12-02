/**
 * POSIX process-tree strategy: `sh -c` in its own process group.
 *
 * The child is spawned `detached: true` so it leads a process group, and
 * `kill(-pid)` reaches the whole shell → grandchild tree. Liveness is a
 * signal-0 group probe. A prior Hub's orphans are reaped only after the stored
 * kernel start time (or, for rows without one, the exact `sh -c` argv) proves
 * the pid still belongs to our shell.
 */

import type { ChildProcess } from 'child_process';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import type {
  OrphanReapResult,
  OrphanShell,
  ShellProcessTree,
  ShellSpawnSpec,
  ShellTreeHandle,
  TreeSignal,
} from './shell-process-tree.js';

/**
 * Default `/proc/<pid>/cmdline` reader for the boot-orphan reaper. argv is
 * NUL-separated in procfs, so preserve each argument as a separate value for
 * the PID-reuse identity check. Returns `null` when the process is gone /
 * unreadable or the platform has no `/proc` (e.g. macOS).
 */
export function defaultReadProcArgv(pid: number): string[] | null {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    if (argv.at(-1) === '') argv.pop();
    return argv;
  } catch {
    return null;
  }
}

/**
 * Read a process-instance token that remains stable across exec. Linux uses
 * the kernel start-time field; macOS falls back to ps(1)'s full start time.
 */
export function defaultReadProcStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    // Field 3 starts immediately after the comm field; field 22 is index 19.
    return (
      stat
        .slice(close + 2)
        .trim()
        .split(/\s+/)[19] ?? null
    );
  } catch {
    // Continue to the portable fallback below when /proc is unavailable.
  }
  if (existsSync('/proc')) return null;
  try {
    const start = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return start || null;
  } catch {
    return null;
  }
}

/**
 * Probe whether the process group led by `pid` is still alive via the
 * signal-0 `kill(-pid, 0)` trick: it delivers no signal but performs the
 * existence/permission check. ESRCH ⇒ gone; EPERM ⇒ alive but not ours.
 */
export function defaultProbeGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface PosixShellProcessTreeDeps {
  kill: (target: number, signal: NodeJS.Signals) => void;
  readProcArgv: (pid: number) => string[] | null;
  readProcStartTime: (pid: number) => string | null;
  probeGroupAlive: (pid: number) => boolean;
  killGraceMs: number;
  sleep: (ms: number) => Promise<void>;
  logger: { warn: (m: string) => void };
}

export class PosixShellProcessTree implements ShellProcessTree {
  readonly platform = 'posix' as const;
  readonly exitPollMs = 100;
  readonly confirmsStop = false;

  constructor(private readonly deps: PosixShellProcessTreeDeps) {}

  spawnSpec(command: string): ShellSpawnSpec {
    // Own process-group leader so `kill(-pid)` reaches the whole tree.
    return { file: 'sh', args: ['-c', command], options: { detached: true } };
  }

  track(child: ChildProcess): ShellTreeHandle {
    const pid = child.pid as number;
    const deps = this.deps;
    return {
      startTime: deps.readProcStartTime(pid),
      isAlive: () => deps.probeGroupAlive(pid),
      aliveHint: () => {
        try {
          return deps.probeGroupAlive(pid);
        } catch {
          // A failed probe is unknown, not evidence that the command died.
          return null;
        }
      },
      signal: (signal: TreeSignal) => this.killGroup(child, signal),
      dispose: () => {},
    };
  }

  /**
   * Reap a prior-process orphan's process group, escalating SIGTERM→SIGKILL
   * with a settle window so a child that ignores SIGTERM is still killed.
   *
   * Guarded against PID reuse: after a restart the recorded pid may have been
   * recycled to an unrelated process, and signalling `-pid` would hit that
   * innocent group. So when we *can* read the live process's argv
   * (`/proc/<pid>/cmdline` on Linux), require the stored process start time;
   * this remains stable when sh execs a simple command. Rows without a
   * start time require exact structured `sh -c <command>` argv and are not
   * signalled when argv is unreadable, avoiding a reused-pid kill.
   */
  async reapOrphan(shell: OrphanShell): Promise<OrphanReapResult> {
    const { pid, command, startTime: pidStartTime } = shell;
    // Without a pid there is no group to find or signal.
    if (pid === null) return 'already-gone';
    const { probeGroupAlive, readProcStartTime, killGraceMs, sleep } = this.deps;
    // A dead group needs no identity check: nothing can be signalled, and the
    // row must still go terminal or it pins `running` forever (blocking
    // Finalize, which waits for the session's shells to settle). This is the
    // common case after a container restart, where every prior pid is gone.
    if (!probeGroupAlive(pid)) return 'already-gone';
    if (pidStartTime !== null) {
      const liveStartTime = readProcStartTime(pid);
      // A different start time means the pid now belongs to another process.
      // The kernel never reuses a pid still held as a pgid, so our group is gone.
      if (liveStartTime !== null && liveStartTime !== pidStartTime) return 'already-gone';
    }
    if (!this.matchesProcessIdentity(pid, command, pidStartTime)) {
      this.deps.logger.warn(
        `[bg-shell] boot reconcile: pid ${pid} identity is unverified or reused; not signalling`,
      );
      return 'unverified';
    }
    this.trySignalGroup(pid, 'SIGTERM');
    await sleep(killGraceMs);
    if (probeGroupAlive(pid)) {
      // Trapped/ignored SIGTERM — escalate. SIGKILL can't be caught.
      this.trySignalGroup(pid, 'SIGKILL');
      await sleep(killGraceMs);
      if (probeGroupAlive(pid)) return 'unverified';
    }
    return 'reaped';
  }

  private matchesProcessIdentity(
    pid: number,
    command: string,
    pidStartTime: string | null,
  ): boolean {
    if (pidStartTime !== null) {
      // The kernel start time is stable across exec, including sh's optimized
      // exec of simple commands, but changes when the numeric pid is reused.
      return this.deps.readProcStartTime(pid) === pidStartTime;
    }
    // Rows without a process-instance token: signal only when the shell argv
    // is exact; if /proc is unavailable, skipping is safer than risking a
    // kill against an unrelated reused pid.
    const argv = this.deps.readProcArgv(pid);
    return argv !== null && matchesShellArgv(argv, command);
  }

  /** Best-effort group signal; swallows ESRCH/EPERM (gone or not ours). */
  private trySignalGroup(pid: number, signal: NodeJS.Signals): void {
    try {
      this.deps.kill(-pid, signal);
    } catch {
      // ESRCH / EPERM — nothing to do.
    }
  }

  /**
   * Send `signal` to the entire process group headed by `proc`. Spawned
   * `detached`, so `kill(-pid)` reaches every grandchild.
   */
  private killGroup(proc: ChildProcess, signal: TreeSignal): void {
    if (typeof proc.pid === 'number') {
      try {
        this.deps.kill(-proc.pid, signal);
        return;
      } catch {
        // ESRCH: group already gone — fall through to direct kill.
      }
    }
    try {
      proc.kill(signal);
    } catch {
      // ignore — process may have already exited
    }
  }
}

function matchesShellArgv(argv: string[], command: string): boolean {
  const executable = argv[0] ?? '';
  return (
    argv.length === 3 &&
    (executable === 'sh' || executable.endsWith('/sh')) &&
    argv[1] === '-c' &&
    argv[2] === command
  );
}
