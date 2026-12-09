/**
 * Messages the owner sends to a desktop-run session while its machine is
 * offline.
 *
 * They go into the session's normal message queue (`message_queue`), so every
 * device shows them as queued with Cancel, and a Hub restart keeps them. This
 * module holds the rules that differ for desktop-run sessions:
 *
 * - the queue does not drain while the session's machine is offline;
 * - when the machine connects, its sessions' queues drain, in queue order;
 * - a typed message still waiting after the time limit is removed, with a
 *   note in the session that quotes it, so nothing is dropped silently;
 * - archiving or deleting the session drops what is waiting.
 *
 * Each queued row also records the device it was sent from and the user the
 * turn policy checked when it was queued (`desktop_sent_from`). The device
 * goes to the machine with the turn; on drain the message runs only when that
 * user is still the session's owner.
 */
import type Database from 'better-sqlite3';
import type { Stmts } from '../types.js';
import type { DesktopRunnerInfo, DesktopRunnerRegistry } from './registry.js';

/** The device a typed message came from: a desktop machine id, or null for web and mobile. */
export interface DesktopSentFrom {
  machineId: string | null;
  /** Who sent it, as checked when it was queued; null on rows that never recorded one. */
  userId?: string | null;
}

export function encodeDesktopSentFrom(sentFrom: DesktopSentFrom): string {
  return JSON.stringify({ machineId: sentFrom.machineId, userId: sentFrom.userId ?? null });
}

/** Read `message_queue.desktop_sent_from`; null when the row has none or it is unreadable. */
export function parseDesktopSentFrom(raw: string | null | undefined): DesktopSentFrom | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { machineId?: unknown; userId?: unknown };
    if (!v || typeof v !== 'object') return null;
    return {
      machineId: typeof v.machineId === 'string' && v.machineId ? v.machineId : null,
      userId: typeof v.userId === 'string' && v.userId ? v.userId : null,
    };
  } catch {
    return null;
  }
}

/**
 * Cancel a queued message from any device: drop it from the queue and the
 * transcript, and tell every client. A message the queue already handed to a
 * turn is left alone. Returns whether anything was cancelled.
 */
export function cancelQueuedMessage(
  deps: {
    stmts: Pick<Stmts, 'dequeueMessage' | 'deleteQueuedUserMessage' | 'getQueuedMessages'>;
    broadcast: (data: Record<string, unknown>) => void;
  },
  sessionId: string,
  messageId: string,
): boolean {
  const cancelled = deps.stmts.dequeueMessage.run(messageId).changes > 0;
  if (cancelled) {
    deps.stmts.deleteQueuedUserMessage.run(messageId, sessionId);
    deps.broadcast({ type: 'queue_item_cancelled', sessionId, messageId });
  }
  deps.broadcast({
    type: 'queue_updated',
    sessionId,
    queue: deps.stmts.getQueuedMessages.all(sessionId),
  });
  return cancelled;
}

/** SQLite `datetime('now')` format, which `message_queue.created_at` uses. */
function sqliteDatetime(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** Desktop-run sessions on a machine that have queued messages, by queue age. */
export function desktopQueuedSessionsForMachine(
  db: Database.Database,
  ownerUserId: string,
  machineId: string,
): string[] {
  const rows = db
    .prepare(
      `SELECT mq.session_id AS session_id, MIN(mq.created_at) AS first
         FROM message_queue mq JOIN sessions s ON s.id = mq.session_id
        WHERE s.runner_kind = 'desktop' AND s.runner_machine_id = ? AND s.owner_user_id = ?
        GROUP BY mq.session_id ORDER BY first`,
    )
    .all(machineId, ownerUserId) as Array<{ session_id: string }>;
  return rows.map((r) => r.session_id);
}

export interface ExpiredDesktopQueuedMessage {
  id: string;
  sessionId: string;
  content: string;
  queuedAt: string;
}

/**
 * Remove and return typed messages queued on desktop-run sessions longer than
 * `ttlMs` whose machine is offline now. Automated rows (`desktop_turn_source`)
 * and internal ones are left alone: the turn policy re-checks those on drain.
 */
export function takeExpiredDesktopQueuedMessages(
  db: Database.Database,
  opts: { ttlMs: number; now?: Date; isOffline: (sessionId: string) => boolean },
): ExpiredDesktopQueuedMessage[] {
  const now = opts.now ?? new Date();
  const cutoff = sqliteDatetime(new Date(now.getTime() - opts.ttlMs));
  return db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT mq.id AS id, mq.session_id AS session_id, mq.content AS content,
                mq.created_at AS created_at
           FROM message_queue mq JOIN sessions s ON s.id = mq.session_id
          WHERE s.runner_kind = 'desktop' AND mq.internal = 0
            AND mq.desktop_turn_source IS NULL AND mq.created_at <= ?
          ORDER BY mq.session_id, mq.position`,
      )
      .all(cutoff) as Array<{
      id: string;
      session_id: string;
      content: string;
      created_at: string;
    }>;
    const offline = new Map<string, boolean>();
    const expired: ExpiredDesktopQueuedMessage[] = [];
    const del = db.prepare('DELETE FROM message_queue WHERE id = ?');
    for (const row of rows) {
      if (!offline.has(row.session_id)) offline.set(row.session_id, opts.isOffline(row.session_id));
      if (!offline.get(row.session_id)) continue;
      del.run(row.id);
      expired.push({
        id: row.id,
        sessionId: row.session_id,
        content: row.content,
        queuedAt: row.created_at,
      });
    }
    return expired;
  })();
}

/** The session note for a typed message that expired in the queue. It quotes the message. */
export function desktopQueuedMessageExpiredNote(
  machine: string,
  minutes: number,
  content: string,
): string {
  return `Not sent: ${machine} stayed offline for ${minutes} minutes. Your message was:\n\n${content}`;
}

export interface DesktopQueueDeliveryDeps {
  registry: Pick<DesktopRunnerRegistry, 'on' | 'off'>;
  /** Sessions on that machine with queued messages, oldest queue first. */
  queuedSessions(ownerUserId: string, machineId: string): string[];
  drainQueue(sessionId: string): void;
  /** Remove expired messages and tell their sessions. */
  sweep(): void;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  sweepMs?: number;
}

/**
 * Drain a machine's queued messages when it connects, and sweep expired ones
 * on a timer. Each session's queue drains one turn at a time as before; the
 * next starts when the previous turn ends.
 */
export function attachDesktopQueueDelivery(deps: DesktopQueueDeliveryDeps): () => void {
  const onConnect = (info: DesktopRunnerInfo) => {
    for (const sessionId of deps.queuedSessions(info.userId, info.machineId)) {
      deps.drainQueue(sessionId);
    }
  };
  deps.registry.on('connect', onConnect);
  const setI = deps.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms).unref());
  const clearI =
    deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const handle = setI(deps.sweep, deps.sweepMs ?? 60_000);
  return () => {
    deps.registry.off('connect', onConnect);
    clearI(handle);
  };
}

// Set at boot (index.ts) so archive and delete can drop queued messages
// without importing the database here.
let dropper: ((sessionId: string) => void) | null = null;

export function setDesktopQueuedMessageDropper(fn: ((sessionId: string) => void) | null): void {
  dropper = fn;
}

/** Drop a desktop-run session's queued messages (archive, delete). */
export function dropDesktopQueuedMessages(sessionId: string): void {
  if (!dropper) return;
  try {
    dropper(sessionId);
  } catch (err) {
    console.warn(
      `[desktop-runner] could not drop queued messages for ${sessionId}: ${String(err)}`,
    );
  }
}

/**
 * How long a desktop-run session's queue waits after its machine refused a
 * turn as busy (a turn the Hub is not tracking still runs there) before the
 * queue tries again.
 */
export const DESKTOP_BUSY_RETRY_MS = 20_000;

const busyHolds = new Map<string, { until: number; timer: ReturnType<typeof setTimeout> }>();

/**
 * The machine refused the session's turn as busy: hold its queue for
 * `retryMs`, then call `drain`. A later refusal pushes the retry out.
 */
export function holdQueueWhileMachineBusy(
  sessionId: string,
  drain: (sessionId: string) => void,
  retryMs = DESKTOP_BUSY_RETRY_MS,
  now = Date.now(),
): void {
  const previous = busyHolds.get(sessionId);
  if (previous) clearTimeout(previous.timer);
  const timer = setTimeout(() => {
    if (busyHolds.get(sessionId)?.timer !== timer) return;
    busyHolds.delete(sessionId);
    drain(sessionId);
  }, retryMs);
  timer.unref?.();
  busyHolds.set(sessionId, { until: now + retryMs, timer });
}

/** True while the session's queue waits out a busy refusal from its machine. */
export function isQueueHeldForBusyMachine(sessionId: string, now = Date.now()): boolean {
  const hold = busyHolds.get(sessionId);
  if (!hold) return false;
  if (now < hold.until) return true;
  clearTimeout(hold.timer);
  busyHolds.delete(sessionId);
  return false;
}

/** Drop the hold, e.g. when the session's queue was cleared or a Stop landed. */
export function releaseBusyMachineHold(sessionId: string): void {
  const hold = busyHolds.get(sessionId);
  if (hold) clearTimeout(hold.timer);
  busyHolds.delete(sessionId);
}

/** The session line shown when a message waits because the machine is still busy. */
export function machineBusyQueuedNote(machine: string, machineMessage: string): string {
  const running = /\(running for ([^)]+)\)/.exec(machineMessage)?.[1];
  const forHow = running ? ` It has been running for ${running}.` : '';
  return (
    `${machine} is still running a turn for this session.${forHow} ` +
    'Your message is queued and will send when that turn finishes. ' +
    `Cancel it from the queue, or stop the run in the Agent Hub desktop app on ${machine}.`
  );
}
