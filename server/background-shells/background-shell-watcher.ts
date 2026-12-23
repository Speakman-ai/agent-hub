/**
 * The background-shell watch loop.
 *
 * Subscribes to {@link BackgroundShellRuntime} terminal-status events and,
 * when an armed shell finishes, wakes its session by dispatching a turn
 * through the same `handleChat(null, …)` seam every other Hub automation uses
 * (queue drain, ReAct auto-continuation, restart resume, Finalize fix turns).
 *
 * Why a coordinator rather than a call inside the runtime: waking is a policy
 * decision with several ways to be wrong — the session may be mid-turn, it may
 * have been deleted, several shells may finish at once, and a wake turn can
 * itself start a shell. Keeping that policy in {@link planBackgroundShellWake}
 * and the bookkeeping here leaves the runtime a pure process owner.
 *
 * Only a shell that ends while its session is idle wakes it. One that ends
 * during a turn is held for the next turn instead: the running agent can read
 * the result itself, and a wake afterwards mostly repeats what it just said.
 *
 * Durability: a completion is only "consumed" (`watch` cleared) once its wake
 * has actually been dispatched. A shell that finishes while the Hub is down —
 * or while a wake is deferred and the process restarts — is still armed on the
 * next boot, and {@link BackgroundShellWatcher.resumePendingOnBoot} picks it
 * up. The alternative (clear on completion) silently drops those wakes, which
 * is the exact failure this feature exists to remove.
 */

import {
  MIN_WAKE_INTERVAL_MS,
  WAKE_BUDGET_IDLE_RESET_MS,
  WAKE_LOG_TAIL_LINES,
  buildBackgroundShellWakePrompt,
  buildBackgroundShellCheckinPrompt,
  buildWakeCapNotice,
  planBackgroundShellWake,
  type WakePromptShell,
  type WatchedShellSummary,
} from './background-shell-watch.js';
import type { BackgroundShellRow, BackgroundShellProgress } from './background-shell-runtime.js';
import {
  BACKGROUND_SHELL_CHECKIN_INTERVAL_MS,
  BACKGROUND_SHELL_MAX_QUIET_CHECKIN_INTERVAL_MS,
} from './background-shell-timeout.js';

/**
 * The runtime surface the watcher needs. Narrowed to keep tests free of a real
 * database, log sink, and child processes.
 */
export interface WatchRuntimeLike {
  subscribeFinalize(listener: (row: BackgroundShellRow) => void): () => void;
  listWatched(sessionId: string): BackgroundShellRow[];
  listRunning(): BackgroundShellRow[];
  getProgress(shellId: string): BackgroundShellProgress;
  getById(shellId: string): BackgroundShellRow | null;
  getLogTail(shellId: string, limit?: number): string[];
  clearWatch(shellId: string): void;
  /** Resolve the watch by attaching the result to the session's next turn. */
  holdForNextTurn(shellId: string): void;
}

/** Minimal session shape the wake needs: who to dispatch as, and whether it still exists. */
export interface WatchSessionLike {
  id: string;
  agent_id: string;
  deleted_at?: string | null;
}

export interface WatcherChatMessage {
  type: 'chat';
  agentId: string;
  sessionId: string;
  content: string;
  _backgroundShellWake: true;
}

export interface BackgroundShellWatcherDeps {
  runtime: WatchRuntimeLike;
  /** Resolve a session, or undefined when it is gone. */
  getSession: (sessionId: string) => WatchSessionLike | undefined;
  /** True while a chat turn is in flight for this session. */
  isSessionBusy: (sessionId: string) => boolean;
  /**
   * True while Finalize is in flight for this session. Completions are
   * dropped rather than deferred so they cannot wake a new process the
   * moment the run parks or a fix turn ends.
   */
  isSessionFinalizing?: (sessionId: string) => boolean;
  /**
   * True while the session's last assistant turn asked the user for input
   * (ask picker / credential card) and no reply has arrived. Wakes and
   * check-ins are held, not dropped: a turn now would run without the answer
   * and bury the question. They fire once the user replies.
   */
  isSessionAwaitingUserInput?: (sessionId: string) => boolean;
  /** Dispatch the wake turn. Mirrors `handleChat(null, msg)`. */
  dispatchChat: (msg: WatcherChatMessage) => Promise<unknown> | unknown;
  /** Write a `role: 'system'` transcript line. Used only for the give-up notice. */
  persistSystemMessage?: (
    sessionId: string,
    content: string,
    meta: Record<string, unknown>,
  ) => void;
  now?: () => number;
  logger?: { log: (m: string) => void; warn: (m: string) => void };
  /**
   * Rows whose completion has not been reported yet, read once at boot. Injected
   * so the watcher stays free of SQL; production passes a `background_shells`
   * query for `watch = 1 AND status != 'running'`.
   */
  listUnreportedCompletions?: () => BackgroundShellRow[];
}

/** Per-shell progress check-in bookkeeping. */
interface CheckinState {
  /** Last check-in dispatched (or launch time before the first one). */
  atMs: number;
  /** Output byte count reported at that check-in. */
  outputBytes: number;
  /**
   * How long since {@link atMs} a check-in waits when the output has not
   * changed. Starts at the base interval so the first report always fires,
   * then doubles after every check-in up to the quiet ceiling; a check-in
   * that saw new output drops it back to twice the base interval.
   */
  quietMs: number;
}

/** Per-session wake bookkeeping. Purely in-memory; the DB holds the durable half. */
interface SessionWatchState {
  /** Finished-but-unreported shells, keyed by id so repeats collapse. */
  pending: Map<string, BackgroundShellRow>;
  wakes: number;
  lastWakeAtMs: number | null;
  /**
   * A wake is scheduled or in flight; don't plan another until it settles.
   * Covers both the microtask gap before dispatch and the turn itself.
   */
  dispatching: boolean;
  /** The give-up notice has been written; don't repeat it every completion. */
  cappedNotified: boolean;
}

function toSummary(row: BackgroundShellRow): WatchedShellSummary {
  return {
    id: row.id,
    label: row.label,
    command: row.command,
    status: row.status,
    exit_code: row.exit_code,
    timeout_ms: row.timeout_ms,
  };
}

export class BackgroundShellWatcher {
  private readonly deps: BackgroundShellWatcherDeps;
  private readonly now: () => number;
  private readonly logger: NonNullable<BackgroundShellWatcherDeps['logger']>;
  private readonly states = new Map<string, SessionWatchState>();
  private readonly checkins = new Map<string, CheckinState>();
  private closed = false;
  private unsubscribe: (() => void) | null = null;

  constructor(deps: BackgroundShellWatcherDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.logger = deps.logger ?? {
      log: (m) => console.log(m),
      warn: (m) => console.warn(m),
    };
    this.unsubscribe = deps.runtime.subscribeFinalize((row) => this.onFinalize(row));
  }

  /** Detach from the runtime. Tests and shutdown paths use this. */
  close(): void {
    this.closed = true;
    this.checkins.clear();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * Re-arm wakes for shells that finished while no watcher was listening —
   * either the Hub restarted between completion and wake, or a deferred wake
   * never got its retry. Safe to call once on boot.
   */
  resumePendingOnBoot(): number {
    const rows = this.deps.listUnreportedCompletions?.() ?? [];
    for (const row of rows) {
      if (row.watch !== 1 || row.status === 'running') continue;
      this.enqueue(row);
    }
    if (rows.length > 0) {
      this.logger.log(
        `[bg-watch] boot: ${rows.length} unreported background-shell completion(s) queued for wake`,
      );
    }
    this.tickAll();
    return rows.length;
  }

  /**
   * Re-evaluate every session with pending completions. Called on a timer so a
   * wake deferred for a busy session (or held back by the coalescing window)
   * fires as soon as the session frees up. Mirrors the `drainIdleQueuedSessions`
   * sweep that does the same job for the message queue.
   */
  tickAll(): void {
    if (this.closed) return;
    for (const sessionId of [...this.states.keys()]) {
      this.tick(sessionId);
    }
    this.checkRunningShells();
    this.pruneIdleStates();
  }

  private checkRunningShells(): void {
    const running = this.deps.runtime.listRunning().filter((row) => row.watch === 1);
    const ids = new Set(running.map((row) => row.id));
    for (const id of this.checkins.keys()) {
      if (!ids.has(id)) this.checkins.delete(id);
    }
    const due = new Map<string, BackgroundShellRow[]>();
    for (const row of running) {
      let last = this.checkins.get(row.id);
      if (!last) {
        const startedAt = Date.parse(row.created_at);
        last = {
          atMs: Number.isFinite(startedAt) ? startedAt : this.now(),
          outputBytes: 0,
          quietMs: BACKGROUND_SHELL_CHECKIN_INTERVAL_MS,
        };
        this.checkins.set(row.id, last);
      }
      const elapsed = this.now() - last.atMs;
      if (elapsed < BACKGROUND_SHELL_CHECKIN_INTERVAL_MS) continue;
      if (elapsed < last.quietMs && !this.hasNewCheckinEvidence(row.id, last)) continue;
      const rows = due.get(row.session_id) ?? [];
      rows.push(row);
      due.set(row.session_id, rows);
    }
    for (const [sessionId, rows] of due) {
      const session = this.deps.getSession(sessionId);
      if (!session || session.deleted_at || this.sessionIsFinalizing(sessionId)) {
        for (const row of rows) this.deps.runtime.clearWatch(row.id);
        continue;
      }
      const state = this.stateFor(sessionId);
      if (
        state.dispatching ||
        state.pending.size > 0 ||
        this.deps.isSessionBusy(sessionId) ||
        this.sessionIsAwaitingUserInput(sessionId)
      )
        continue;
      if (state.lastWakeAtMs !== null && this.now() - state.lastWakeAtMs < MIN_WAKE_INTERVAL_MS)
        continue;
      const snapshots = rows.map((row) => {
        const progress = this.deps.runtime.getProgress(row.id);
        const prior = this.checkins.get(row.id)!;
        return {
          ...toSummary(row),
          ...progress,
          pid: row.pid,
          cwd: row.cwd,
          elapsedMs: Math.max(0, this.now() - Date.parse(row.created_at)),
          outputBytesSinceCheckin: Math.max(0, progress.outputBytes - prior.outputBytes),
          logTail: this.safeLogTail(row.id),
        };
      });
      const content = buildBackgroundShellCheckinPrompt(snapshots);
      const previous = new Map(snapshots.map((shell) => [shell.id, this.checkins.get(shell.id)!]));
      for (const shell of snapshots) {
        const prior = previous.get(shell.id)!;
        const changed = shell.outputBytes !== prior.outputBytes;
        this.checkins.set(shell.id, {
          atMs: this.now(),
          outputBytes: shell.outputBytes,
          quietMs: Math.min(
            changed ? BACKGROUND_SHELL_CHECKIN_INTERVAL_MS * 2 : prior.quietMs * 2,
            BACKGROUND_SHELL_MAX_QUIET_CHECKIN_INTERVAL_MS,
          ),
        });
      }
      // An undelivered check-in reported nothing, so the next one compares
      // against the last delivered output again. Its time stays advanced so a
      // failing dispatch is retried on the normal cadence, not every tick.
      const restore = (): void => {
        for (const [id, prior] of previous) {
          const current = this.checkins.get(id);
          if (current) this.checkins.set(id, { ...prior, atMs: current.atMs });
        }
      };
      // Share the dispatch lock with completions, but not their runaway-loop budget.
      if (
        state.lastWakeAtMs !== null &&
        this.now() - state.lastWakeAtMs >= WAKE_BUDGET_IDLE_RESET_MS
      ) {
        state.wakes = 0;
        state.cappedNotified = false;
      }
      state.dispatching = true;
      state.lastWakeAtMs = this.now();
      const settle = (): void => {
        state.dispatching = false;
        this.tick(sessionId);
      };
      try {
        Promise.resolve(
          this.deps.dispatchChat({
            type: 'chat',
            agentId: session.agent_id,
            sessionId,
            content,
            _backgroundShellWake: true,
          }),
        )
          .catch((err: unknown) => {
            restore();
            this.logger.warn(`[bg-watch] check-in failed session=${sessionId}: ${String(err)}`);
          })
          .finally(settle);
      } catch (err) {
        restore();
        this.logger.warn(`[bg-watch] check-in threw session=${sessionId}: ${String(err)}`);
        settle();
      }
    }
  }

  /**
   * Whether a shell inside its quiet backoff still has something worth a turn:
   * new output since the last check-in, or a process group that no longer
   * looks alive. An unknown liveness probe is not evidence either way.
   */
  private hasNewCheckinEvidence(shellId: string, last: CheckinState): boolean {
    try {
      const progress = this.deps.runtime.getProgress(shellId);
      return progress.outputBytes !== last.outputBytes || progress.processGroupAlive === false;
    } catch {
      return true;
    }
  }

  /**
   * Release state for sessions that have gone quiet.
   *
   * State outlives an empty pending set on purpose — it carries the wake budget,
   * and dropping it the moment the last completion is reported would reset the
   * counter between every burst, making the cap unreachable and the runaway
   * loop it guards against possible again. So retention is time-based instead:
   * once a session has not woken for {@link WAKE_BUDGET_IDLE_RESET_MS} it is
   * demonstrably not looping, and both its budget and its memory are released.
   */
  private pruneIdleStates(): void {
    const now = this.now();
    for (const [sessionId, state] of [...this.states.entries()]) {
      if (state.pending.size > 0 || state.dispatching) continue;
      if (state.lastWakeAtMs !== null && now - state.lastWakeAtMs < WAKE_BUDGET_IDLE_RESET_MS) {
        continue;
      }
      this.states.delete(sessionId);
    }
  }

  /** Drop all in-memory state for a session. Used when its watch is cancelled. */
  forgetSession(sessionId: string): void {
    this.states.delete(sessionId);
  }

  /** Test seam: how many completions are waiting to be reported. */
  pendingCount(sessionId: string): number {
    return this.states.get(sessionId)?.pending.size ?? 0;
  }

  private onFinalize(row: BackgroundShellRow): void {
    if (row.watch !== 1) return;
    if (this.endedDuringTurn(row.session_id)) {
      this.deps.runtime.holdForNextTurn(row.id);
      this.logger.log(`[bg-watch] held for next turn session=${row.session_id} shell=${row.id}`);
      return;
    }
    this.enqueue(row);
    this.tick(row.session_id);
  }

  /**
   * Whether a shell ending right now falls between a turn's start and end.
   *
   * The runtime notifies synchronously as it records the exit, so "a turn is in
   * flight now" is the same test as "turn start <= exit <= turn end". It has to
   * be asked here: by the time a queued completion is looked at again, that
   * turn may be over, or another may have started after an idle exit. Finalize
   * and deleted sessions keep their own drop rules in the wake plan.
   */
  private endedDuringTurn(sessionId: string): boolean {
    const session = this.deps.getSession(sessionId);
    if (!session || session.deleted_at || this.sessionIsFinalizing(sessionId)) return false;
    return this.deps.isSessionBusy(sessionId);
  }

  private stateFor(sessionId: string): SessionWatchState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = {
        pending: new Map(),
        wakes: 0,
        lastWakeAtMs: null,
        dispatching: false,
        cappedNotified: false,
      };
      this.states.set(sessionId, state);
    }
    return state;
  }

  private enqueue(row: BackgroundShellRow): void {
    this.stateFor(row.session_id).pending.set(row.id, row);
  }

  private tick(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (!state || state.dispatching) return;

    // A shell whose watch was cancelled (or already reported) between enqueue
    // and now must not produce a wake. Re-reading the row makes cancellation
    // self-healing without the cancel path needing to know about this map.
    for (const shellId of [...state.pending.keys()]) {
      const current = this.deps.runtime.getById(shellId);
      if (!current || current.watch !== 1) state.pending.delete(shellId);
    }
    // Keep the (now empty) state: `pruneIdleStates` releases it on a timer so
    // the wake budget survives the gap between bursts.
    if (state.pending.size === 0) return;

    const session = this.deps.getSession(sessionId);
    const finished = [...state.pending.values()];
    const decision = planBackgroundShellWake({
      finishedShells: finished.map(toSummary),
      sessionGone: !session || Boolean(session.deleted_at),
      sessionBusy: this.deps.isSessionBusy(sessionId),
      sessionFinalizing: this.sessionIsFinalizing(sessionId),
      priorWakes: state.wakes,
      lastWakeAtMs: state.lastWakeAtMs,
      nowMs: this.now(),
    });

    if (decision.action === 'defer') return;
    if (decision.action === 'wake' && this.sessionIsAwaitingUserInput(sessionId)) return;

    if (decision.action === 'drop') {
      this.logger.log(
        `[bg-watch] drop session=${sessionId} reason=${decision.reason} shells=${finished.length}`,
      );
      if (decision.notifyHuman && !state.cappedNotified) {
        state.cappedNotified = true;
        this.safePersistSystemMessage(sessionId, buildWakeCapNotice(finished.map(toSummary)), {
          kind: 'background_shell_watch_cap',
          shellIds: finished.map((row) => row.id),
        });
      }
      for (const row of finished) this.deps.runtime.clearWatch(row.id);
      state.pending.clear();
      // `session_gone` is the one drop where the state is useless: no later
      // completion can ever wake a session that no longer exists.
      if (decision.reason === 'session_gone') this.states.delete(sessionId);
      return;
    }

    if (!session) return;

    // Claim the session before yielding, then dispatch on the next microtask.
    // Several shells routinely finish in the same tick — a matrix of test
    // shards, a build and its watcher — and dispatching the first one
    // synchronously would report it alone and leave its siblings to trigger
    // separate wake turns. Yielding lets the whole batch land in `pending`
    // first, so one wake names all of them.
    state.dispatching = true;
    queueMicrotask(() => this.dispatchWake(sessionId, session, state));
  }

  private dispatchWake(
    sessionId: string,
    session: WatchSessionLike,
    state: SessionWatchState,
  ): void {
    const finished = [...state.pending.values()];
    if (finished.length === 0) {
      state.dispatching = false;
      return;
    }
    const withLogs: WakePromptShell[] = finished.map((row) => ({
      ...toSummary(row),
      logTail: this.safeLogTail(row.id),
    }));
    const stillRunning = this.deps.runtime.listWatched(sessionId).map(toSummary);
    const content = buildBackgroundShellWakePrompt(withLogs, stillRunning);

    // Consume before dispatching: a wake turn can finish a shell of its own,
    // and re-entering `tick` with these still pending would report them twice.
    state.pending.clear();
    for (const row of finished) this.deps.runtime.clearWatch(row.id);
    state.wakes += 1;
    state.lastWakeAtMs = this.now();

    this.logger.log(
      `[bg-watch] wake session=${sessionId} shells=${finished.length} wake=${state.wakes}`,
    );

    const settle = (): void => {
      const current = this.states.get(sessionId);
      if (!current) return;
      current.dispatching = false;
      // Anything that finished during the wake turn is already queued; give it
      // a chance now rather than waiting for the next sweep. The state itself
      // stays put either way — it carries the wake budget that later
      // completions in this session must keep respecting.
      if (current.pending.size > 0) this.tick(sessionId);
    };

    try {
      const result = this.deps.dispatchChat({
        type: 'chat',
        agentId: session.agent_id,
        sessionId,
        content,
        _backgroundShellWake: true,
      });
      Promise.resolve(result)
        .catch((err: unknown) => {
          this.logger.warn(
            `[bg-watch] wake dispatch failed session=${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(settle);
    } catch (err) {
      this.logger.warn(
        `[bg-watch] wake dispatch threw session=${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      settle();
    }
  }

  private sessionIsFinalizing(sessionId: string): boolean {
    try {
      return this.deps.isSessionFinalizing?.(sessionId) ?? false;
    } catch (err) {
      this.logger.warn(
        `[bg-watch] isSessionFinalizing threw session=${sessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      // Fail closed: a throwing probe must not become a wake that collides
      // with an in-flight Finalize run.
      return true;
    }
  }

  private sessionIsAwaitingUserInput(sessionId: string): boolean {
    try {
      return this.deps.isSessionAwaitingUserInput?.(sessionId) ?? false;
    } catch (err) {
      this.logger.warn(
        `[bg-watch] isSessionAwaitingUserInput threw session=${sessionId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      // Fail open: a broken probe must not strand completions forever.
      return false;
    }
  }

  private safeLogTail(shellId: string): string[] {
    try {
      return this.deps.runtime.getLogTail(shellId, WAKE_LOG_TAIL_LINES);
    } catch {
      return [];
    }
  }

  private safePersistSystemMessage(
    sessionId: string,
    content: string,
    meta: Record<string, unknown>,
  ): void {
    try {
      this.deps.persistSystemMessage?.(sessionId, content, meta);
    } catch (err) {
      this.logger.warn(
        `[bg-watch] system message failed session=${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * Sweep interval for deferred wakes. Comfortably shorter than
 * {@link MIN_WAKE_INTERVAL_MS} so the coalescing window is what paces wakes,
 * not the poll.
 */
export const WATCH_SWEEP_INTERVAL_MS = Math.max(1_000, Math.floor(MIN_WAKE_INTERVAL_MS / 3));
