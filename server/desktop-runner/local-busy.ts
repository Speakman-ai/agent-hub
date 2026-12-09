/**
 * Is a session busy on this machine, for the desktop runner?
 *
 * The runner keeps a Hub turn open until this is false, and refuses a new Hub
 * turn while it is true. A CLI being registered is not enough: after a CLI
 * exits, its exit handler runs the ReAct actions and the turn tail
 * (auto-commit, rebase) and may then spawn the next CLI of the same
 * interaction. Ending the Hub turn in that gap leaves the next CLI running
 * with nothing on the Hub tracking it: no relayed output, no Stop, and every
 * message the person sends is refused as busy.
 *
 * A registered host CLI that has already exited, and whose exit handling is
 * over, no longer holds the session: its entry is released instead of
 * refusing the turn.
 */
import type { ActiveChatProcess } from '../active-chat-process.js';

export interface LocalSessionBusyDeps {
  activeProcesses: Map<string, ActiveChatProcess>;
  /** A message waits in the session's local queue. */
  hasQueuedMessage(sessionId: string): boolean;
  /** The agent's interaction (CLI, exit handler, scheduled continuation) is not over. */
  interactionActive(sessionId: string): boolean;
  /** The previous turn's tail is still running. */
  turnTailPending(sessionId: string): boolean;
  /** Whether `pid` is a live process. */
  isPidAlive(pid: number): boolean;
  logger?: { warn(message: string): void };
}

/** True when the entry is a host CLI that is known to have exited. */
export function isStaleHostProcess(
  handle: ActiveChatProcess,
  isPidAlive: (pid: number) => boolean,
): boolean {
  if (handle.kind !== 'host' || !handle.hostChild) return false;
  const child = handle.hostChild;
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return typeof child.pid === 'number' && !isPidAlive(child.pid);
}

export function isLocalSessionBusy(deps: LocalSessionBusyDeps, sessionId: string): boolean {
  const handle = deps.activeProcesses.get(sessionId);
  if (handle) {
    if (!isStaleHostProcess(handle, deps.isPidAlive)) return true;
    // A child reports its exit code before `close`, and the close handler
    // (which keeps the interaction active until it returns) checks that its
    // handle is still registered to run the continuation and turn tail.
    // Only an exited CLI nobody is still handling is a stale lock.
    if (deps.interactionActive(sessionId)) return true;
    deps.activeProcesses.delete(sessionId);
    (deps.logger ?? console).warn(
      `[desktop-runner] released a stale turn lock for ${sessionId}: its CLI already exited`,
    );
  }
  return (
    deps.hasQueuedMessage(sessionId) ||
    deps.turnTailPending(sessionId) ||
    deps.interactionActive(sessionId)
  );
}

/** `4 min`, `1 h 20 min`, `less than a minute`: how long a turn has run. */
export function formatBusyFor(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** The refusal a Hub turn gets while the session is busy on this machine. */
export function busyRefusalMessage(since: number | null, now = Date.now()): string {
  const base = 'A turn is already running for this session on this computer';
  return since == null ? `${base}.` : `${base} (running for ${formatBusyFor(now - since)}).`;
}
