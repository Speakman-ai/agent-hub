/**
 * Platform seam for background shell process trees.
 *
 * The runtime needs four things from the OS: how to launch a command line,
 * whether the launched tree still has a live member, how to terminate that
 * tree, and how to reap a tree a prior Hub process left behind. POSIX gets all
 * of that from process groups; Windows has no group that outlives the
 * launcher, so it puts the shell in a named Job Object instead.
 *
 * Methods may return synchronously or as a promise. The POSIX strategy stays
 * synchronous so its exit/stop ordering is exactly what it has always been;
 * the Windows strategy has to query its job asynchronously.
 */

import type { ChildProcess, SpawnOptions } from 'child_process';

export type MaybePromise<T> = T | Promise<T>;

export type OrphanReapResult = 'reaped' | 'already-gone' | 'unverified';

export type TreeSignal = 'SIGTERM' | 'SIGKILL';

export interface ShellSpawnSpec {
  file: string;
  args: string[];
  options: Pick<SpawnOptions, 'detached' | 'windowsHide' | 'windowsVerbatimArguments'>;
  /** Extra environment for the launcher, merged over the session environment. */
  env?: Record<string, string>;
}

/** The persisted identity of a shell started by a prior Hub process. */
export interface OrphanShell {
  id: string;
  /** Null when the Hub stopped between spawning and recording the pid. */
  pid: number | null;
  command: string;
  startTime: string | null;
}

/** One launched shell's process tree, owned by this Hub process. */
export interface ShellTreeHandle {
  /** Process-instance token for the root, persisted to guard pid reuse after a restart. */
  readonly startTime: MaybePromise<string | null>;
  /** Fresh check: does any verified member of the tree remain? May throw. */
  isAlive(): MaybePromise<boolean>;
  /** Last answer without touching the OS, for cheap progress reads. Null when unknown. */
  aliveHint(): boolean | null;
  /** Terminate the tree. Best effort; never throws. */
  signal(signal: TreeSignal): MaybePromise<void>;
  /** Stop tracking once the shell is finalized. */
  dispose(): void;
}

export interface ShellProcessTree {
  readonly platform: 'posix' | 'win32';
  /** Delay between natural-exit liveness checks after the launcher exits. */
  readonly exitPollMs: number;
  /**
   * Stop may only mark a shell terminal once `isAlive()` confirms the tree is
   * gone; until then the row stays `running` and termination is retried.
   * False keeps the bounded give-up of process-group stops.
   */
  readonly confirmsStop: boolean;
  spawnSpec(command: string, shellId: string): ShellSpawnSpec;
  track(child: ChildProcess, shellId: string): ShellTreeHandle;
  /** Reap a tree recorded by a prior Hub process; acts only on verified identities. */
  reapOrphan(shell: OrphanShell): Promise<OrphanReapResult>;
}

/** Run `fn` on a value that may or may not be a promise, staying synchronous when it is not. */
export function whenResolved<T>(
  value: MaybePromise<T>,
  fn: (resolved: T) => void,
  onError: (err: unknown) => void,
): void {
  if (value instanceof Promise) {
    value.then(fn, onError).catch(onError);
    return;
  }
  fn(value);
}
