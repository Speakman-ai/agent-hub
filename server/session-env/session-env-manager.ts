/**
 * SessionEnvManager: one environment per session, owned by the session.
 *
 * Preview, terminal, and session startup hooks all ask the manager for the
 * same env, so a test the agent runs and a request the preview serves share
 * one worktree and one set of processes. Teardown is driven by the session
 * lifecycle (archive/delete) and by the idle reaper, not by any single
 * feature stopping.
 */

import type { SessionEnv, SessionEnvDisposeOpts } from './session-env.js';
import { createSessionEnv, type CreateSessionEnvOpts } from './select-session-env.js';
import {
  clearSessionStartupStatus,
  startSessionStartupHooks,
  type SessionStartupRunStatus,
} from './session-startup-hooks.js';

export interface SessionEnvManagerDeps {
  /**
   * Worktree for a session, or null when it has not been provisioned yet.
   * `ensure` fails loudly in that case rather than creating an env rooted
   * at a path that does not exist.
   */
  resolveWorktree: (sessionId: string) => string | null;
  /** Seam for tests. Defaults to the real registry. */
  createEnv?: (opts: CreateSessionEnvOpts) => SessionEnv;
  /** Host-port allocator for preview port mappings. */
  allocateHostPort?: (internalPort: number) => number | Promise<number>;
  /**
   * Project startup commands for this session (empty = skip). Looked up after
   * mountWorktree.
   * `ensure()` does not wait unless `{ waitForStartup: true }` is passed
   * (autonomous dispatch).
   */
  resolveStartupCommands?: (sessionId: string) => string[];
  /**
   * Progress callback for background session startup hooks (Progress panel).
   */
  onStartupProgress?: (update: {
    sessionId: string;
    runStatus: SessionStartupRunStatus;
    stepStatus: 'started' | 'completed' | 'failed';
    startedAt: number;
    finishedAt?: number;
    detail?: string;
  }) => void;
  /** Idle envs with no live processes are reaped after this long. Default 4h. */
  idleTtlMs?: number;
  logger?: { log: (m: string) => void; warn: (m: string) => void };
}

const DEFAULT_IDLE_TTL_MS = 4 * 60 * 60 * 1000;

export type SessionEnvEnsureOpts = {
  /**
   * Wait until project `sessionStartupCommandsAll` finish (ready / failed /
   * skipped) before resolving. Default false — interactive chat and preview
   * can start while npm install / venv setup still run in the background.
   * Autonomous dispatch passes true so the first turn sees a finished env.
   */
  waitForStartup?: boolean;
};

interface Entry {
  /** In-flight or settled creation. One per session, so `ensure` races collapse. */
  promise: Promise<SessionEnv>;
  env: SessionEnv | null;
  /** Cancels in-flight session startup hooks on dispose. */
  startupAbort?: AbortController;
  /** Settles when startup hooks finish (or immediately when none were configured). */
  startupPromise?: Promise<unknown>;
}

export class SessionEnvManager {
  private readonly deps: SessionEnvManagerDeps;
  private readonly idleTtlMs: number;
  private readonly logger: NonNullable<SessionEnvManagerDeps['logger']>;
  private readonly entries = new Map<string, Entry>();
  /**
   * Teardowns still in flight, keyed by session.
   *
   * Creation waits on a pending teardown so a replacement env never races the
   * old one's process and port cleanup.
   */
  private readonly teardowns = new Map<string, Promise<void>>();
  constructor(deps: SessionEnvManagerDeps) {
    this.deps = deps;
    this.idleTtlMs = deps.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.logger = deps.logger ?? {
      log: (m) => console.log(m),
      warn: (m) => console.warn(m),
    };
  }

  /**
   * The session's environment, creating it on first use. Idempotent and
   * safe under concurrent callers — the preview and the terminal starting
   * at the same moment must not produce two envs for one session.
   *
   * Resolves after the worktree is mounted. Pass
   * `{ waitForStartup: true }` to also wait for project session-startup
   * hooks (npm install, venv, …) before returning.
   */
  ensure(sessionId: string, opts: SessionEnvEnsureOpts = {}): Promise<SessionEnv> {
    // A dispose in flight owns the session name — wait for it before deciding
    // whether to reuse (failed stop) or replace (successful stop).
    const pendingTeardown = this.teardowns.get(sessionId);
    if (pendingTeardown) {
      return pendingTeardown.then(
        () => this.ensure(sessionId, opts),
        () => this.ensure(sessionId, opts),
      );
    }
    const existing = this.entries.get(sessionId);
    // A disposed env is not reusable; drop it and build a fresh one.
    // A live env whose prior dispose failed stays here (disposed === false)
    // so we never allocate a second environment against the same resources.
    if (existing && !(existing.env?.disposed ?? false)) {
      return this.#awaitEnsure(sessionId, existing.promise, opts);
    }
    if (existing) this.entries.delete(sessionId);

    const entry: Entry = {
      promise: Promise.resolve() as unknown as Promise<SessionEnv>,
      env: null,
    };
    this.entries.set(sessionId, entry);
    entry.promise = this.#create(sessionId, entry);
    entry.promise.catch(() => {
      // A failed creation must not wedge the session.
      if (this.entries.get(sessionId) !== entry) return;
      this.entries.delete(sessionId);
    });
    return this.#awaitEnsure(sessionId, entry.promise, opts);
  }

  /**
   * Wait until this session's startup hooks have settled. No-op when none
   * were configured or the env is not live.
   */
  async whenStartupSettled(sessionId: string): Promise<void> {
    const startup = this.entries.get(sessionId)?.startupPromise;
    if (startup) await startup;
  }

  #awaitEnsure(
    sessionId: string,
    envPromise: Promise<SessionEnv>,
    opts: SessionEnvEnsureOpts,
  ): Promise<SessionEnv> {
    return envPromise.then(async (env) => {
      if (opts.waitForStartup) await this.whenStartupSettled(sessionId);
      return env;
    });
  }

  async #create(sessionId: string, entry: Entry): Promise<SessionEnv> {
    // Only wait on a teardown that was already registered when we entered
    // create; awaiting a later one would deadlock with #teardown waiting on
    // this same entry.promise.
    const priorTeardown = this.teardowns.get(sessionId);
    if (priorTeardown) await priorTeardown.catch(() => undefined);
    if (this.entries.get(sessionId) !== entry) {
      throw new Error(`Session ${sessionId} environment creation was superseded during boot`);
    }
    const worktreePath = this.deps.resolveWorktree(sessionId);
    if (!worktreePath) {
      throw new Error(
        `Session ${sessionId} has no workspace yet. Wait for workspace provisioning to finish.`,
      );
    }
    const create =
      this.deps.createEnv ??
      ((opts: CreateSessionEnvOpts) => createSessionEnv({ ...opts, privateTmp: true }));
    const hostDeps = this.deps.allocateHostPort
      ? { allocateHostPort: this.deps.allocateHostPort }
      : undefined;

    try {
      const env = create({
        sessionId,
        worktreePath,
        ...(hostDeps ? { hostDeps } : {}),
      });
      entry.env = env;
      // Self-eviction: an env disposed directly (reaper, teardown, crash
      // cleanup) must not linger in the map as a live-looking entry.
      env.onDispose(() => {
        if (this.entries.get(sessionId) === entry) this.entries.delete(sessionId);
      });
      await env.mountWorktree();
      this.logger.log(`[session-env] ${sessionId}: ready`);

      // Project startup hooks. `ensure()` does not
      // await these unless the caller passed `{ waitForStartup: true }`
      // (autonomous dispatch). Abort on dispose.
      const commands = this.deps.resolveStartupCommands?.(sessionId) ?? [];
      if (commands.length > 0) {
        const abort = new AbortController();
        entry.startupAbort = abort;
        entry.startupPromise = startSessionStartupHooks({
          sessionId,
          env,
          commands,
          signal: abort.signal,
          onProgress: (update) => {
            this.deps.onStartupProgress?.({ sessionId, ...update });
          },
        }).then((status) => {
          this.logger.log(
            `[session-env] ${sessionId}: startup hooks ${status.status} (${commands.length} command(s))`,
          );
          return status;
        });
      }

      return env;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[session-env] ${sessionId}: environment failed: ${detail}`);
      throw err;
    }
  }

  /** The session's env if one is live, without creating it. */
  get(sessionId: string): SessionEnv | null {
    const env = this.entries.get(sessionId)?.env ?? null;
    return env && !env.disposed ? env : null;
  }

  /** Sessions with a live (or in-flight) env. */
  listSessions(): string[] {
    return [...this.entries.keys()];
  }

  /** Tear down one session's env. Idempotent. */
  async dispose(sessionId: string, opts: SessionEnvDisposeOpts = {}): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      // Already being torn down by another caller. Reporting "done" while the
      // env is still there would let the caller act on resources it does
      // not own yet.
      await this.teardowns.get(sessionId)?.catch(() => undefined);
      return;
    }
    // Keep the map entry until dispose succeeds so ensure() cannot create a
    // second env against resources a failing stop still owns.
    let teardown = this.teardowns.get(sessionId);
    if (!teardown) {
      teardown = this.#teardown(sessionId, entry, opts).finally(() => {
        if (this.teardowns.get(sessionId) === teardown) this.teardowns.delete(sessionId);
      });
      this.teardowns.set(sessionId, teardown);
    }
    await teardown;
    if (this.entries.get(sessionId) === entry) this.entries.delete(sessionId);
  }

  async #teardown(sessionId: string, entry: Entry, opts: SessionEnvDisposeOpts): Promise<void> {
    entry.startupAbort?.abort();
    clearSessionStartupStatus(sessionId);
    let env = entry.env;
    if (!env) {
      // Creation still in flight — wait for it so we dispose a real env
      // rather than leaking the processes it is about to start.
      env = await entry.promise.catch(() => null);
    }
    if (!env) return;
    try {
      await env.dispose(opts);
    } catch (err) {
      this.logger.warn(
        `[session-env] ${sessionId}: dispose failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }
  }

  /** Tear down every env (Hub shutdown). */
  async disposeAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.dispose(id)));
  }

  /**
   * Dispose envs idle past the TTL with nothing running inside them.
   */
  async reap(nowMs: number): Promise<{ scanned: number; reaped: number }> {
    let reaped = 0;
    const ids = [...this.entries.keys()];
    for (const sessionId of ids) {
      const env = this.entries.get(sessionId)?.env;
      if (!env || env.disposed) continue;
      if (env.liveProcessCount() > 0) continue;
      if (nowMs - env.lastActivityAtMs < this.idleTtlMs) continue;
      this.logger.log(`[session-env] ${sessionId}: reaping idle environment`);
      await this.dispose(sessionId);
      reaped++;
    }
    return { scanned: ids.length, reaped };
  }
}
