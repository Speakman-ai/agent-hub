/**
 * When an agent's interaction with a session is over, for the debug
 * browser's debugger: it resumes a page the agent paused and removes
 * breakpoints the agent did not keep only then.
 *
 * One CLI exit is not the end. The ReAct actions the CLI emitted run after
 * it exits (a `wait_for_pause` after a `set_breakpoint`), and the chain may
 * spawn the next CLI. So a session counts as busy while one of its CLIs runs
 * or while the code handling a CLI's exit runs, and for a short hold after
 * `handleChat` is entered (a continuation or retry that has not spawned yet).
 * It is idle once nothing is busy for `graceMs`; then `onIdle` fires once.
 * Cancellation and failures end the same way: the CLI exits, its exit
 * handler finishes, and nothing spawns.
 */

import { getDevtoolsContext } from './devtools-react.js';

/** Quiet time before a session counts as idle: covers the gap between a CLI exit and the next spawn. */
export const AGENT_IDLE_GRACE_MS = 5_000;
/** How long an entered `handleChat` keeps the session busy before its CLI spawns. */
export const AGENT_PENDING_HOLD_MS = 30_000;

export interface AgentActivityOptions {
  onIdle(sessionId: string): void;
  /** The session went from idle (or never seen) to busy. */
  onActive?(sessionId: string): void;
  graceMs?: number;
  holdMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export function createAgentActivity(opts: AgentActivityOptions) {
  const graceMs = opts.graceMs ?? AGENT_IDLE_GRACE_MS;
  const holdMs = opts.holdMs ?? AGENT_PENDING_HOLD_MS;
  const setTimer =
    opts.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout));
  const running = new Map<string, number>();
  const holds = new Map<string, unknown>();
  const idleTimers = new Map<string, unknown>();
  /** Sessions whose interaction started and has not been reported idle, with when it started. */
  const active = new Map<string, number>();

  function markActive(sessionId: string) {
    if (active.has(sessionId)) return;
    active.set(sessionId, Date.now());
    try {
      opts.onActive?.(sessionId);
    } catch (err) {
      console.warn(`[agent-activity] active handler failed: ${(err as Error)?.message ?? err}`);
    }
  }

  function cancelIdle(sessionId: string) {
    const t = idleTimers.get(sessionId);
    if (t !== undefined) clearTimer(t);
    idleTimers.delete(sessionId);
  }

  function busy(sessionId: string): boolean {
    return (running.get(sessionId) ?? 0) > 0 || holds.has(sessionId);
  }

  function check(sessionId: string) {
    if (busy(sessionId)) return;
    cancelIdle(sessionId);
    idleTimers.set(
      sessionId,
      setTimer(() => {
        idleTimers.delete(sessionId);
        if (busy(sessionId)) return;
        active.delete(sessionId);
        try {
          opts.onIdle(sessionId);
        } catch (err) {
          console.warn(`[agent-activity] idle handler failed: ${(err as Error)?.message ?? err}`);
        }
      }, graceMs),
    );
  }

  function dropHold(sessionId: string) {
    const h = holds.get(sessionId);
    if (h !== undefined) clearTimer(h);
    holds.delete(sessionId);
  }

  return {
    /** Something of the session's interaction runs; call the returned function once it is over. */
    begin(sessionId: string): () => void {
      markActive(sessionId);
      cancelIdle(sessionId);
      dropHold(sessionId);
      running.set(sessionId, (running.get(sessionId) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const n = (running.get(sessionId) ?? 1) - 1;
        if (n > 0) running.set(sessionId, n);
        else running.delete(sessionId);
        check(sessionId);
      };
    },
    /** A turn is on its way (handleChat entered); busy until it spawns or the hold runs out. */
    hold(sessionId: string): void {
      markActive(sessionId);
      cancelIdle(sessionId);
      dropHold(sessionId);
      holds.set(
        sessionId,
        setTimer(() => {
          holds.delete(sessionId);
          check(sessionId);
        }, holdMs),
      );
    },
    /** Sessions busy now (tests). */
    busySessions: () => [...new Set([...running.keys(), ...holds.keys()])],
    /**
     * True from the interaction's start until it is reported idle: covers the
     * exit handler, a scheduled continuation and the grace after them.
     */
    isActive: (sessionId: string): boolean => active.has(sessionId),
    /** When the session's current interaction started (epoch ms), or null when idle. */
    activeSince: (sessionId: string): number | null => active.get(sessionId) ?? null,
  };
}

export type AgentActivity = ReturnType<typeof createAgentActivity>;

/**
 * Run `start` (a turn re-entering handleChat) after `delayMs`, keeping the
 * session busy for the whole delay: a turn scheduled for later (a transient
 * error retry waits up to tens of seconds) is still part of the interaction,
 * so it must not go idle in between. handleChat takes its own hold
 * synchronously on entry, before this one is released.
 */
export function scheduleAgentTurn(
  activity: Pick<AgentActivity, 'begin'>,
  sessionId: string,
  delayMs: number,
  start: () => void,
  setTimer: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms),
): void {
  const release = activity.begin(sessionId);
  setTimer(() => {
    try {
      start();
    } finally {
      release();
    }
  }, delayMs);
}

/** Run `fn`, then `release` however it ends. */
export function releasingAfter<A extends unknown[]>(
  release: () => void,
  fn: (...args: A) => Promise<void>,
): (...args: A) => Promise<void> {
  return async (...args: A) => {
    try {
      await fn(...args);
    } finally {
      release();
    }
  };
}

/** The process-wide tracker; idle sessions are reported to the desktop app's debug browser. */
export const agentActivity = createAgentActivity({
  onIdle: (sessionId) => getDevtoolsContext()?.agentIdle?.(sessionId),
  onActive: (sessionId) => getDevtoolsContext()?.agentActive?.(sessionId),
});
