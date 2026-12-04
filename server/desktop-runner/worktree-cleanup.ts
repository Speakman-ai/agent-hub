/**
 * Removing a desktop-run session's worktree from the owner's machine.
 *
 * Each desktop-run session works in a git worktree on the laptop. When the Hub
 * archives or deletes the session, or adopts it in a Finalize hand-off, the
 * worktree is no longer needed. The Hub records a cleanup per session, keyed
 * by owner and machine, and sends it as a `worktree-cleanup` frame whenever
 * that machine is connected with the `session-cleanup` capability. Entries
 * hold everything delivery needs (machine, project, folder name), because a
 * deleted session's row is gone by the time an offline machine reconnects.
 *
 * The machine decides what is safe: it never removes a folder with
 * uncommitted work and keeps a branch with commits not on origin. Anything
 * kept is posted in the session when it still exists, else logged.
 *
 * Lifecycle of an entry. It ends in exactly two ways: a final answer from the
 * machine (see `CLEANUP_OUTCOME_KIND`), or a restore deleting it. Nothing else deletes it: no age limit
 * and no attempt limit. Every other state is bounded and leads back to a send:
 * - pending: sent when the machine is connected with the capability, now or
 *   on its next connect;
 * - in flight: answered within `ackTimeoutMs`, else treated as a failure (the
 *   local server may have died with the Hub socket still open);
 * - `busy`, or `cancelled` while the entry still stands (the machine got no
 *   confirm answer in time): a deferral, sent again after `retryDelayMs`
 *   with no cost to the backoff;
 * - `failed`, `not_linked` or no answer: sent again with exponential
 *   backoff capped at `maxRetryDelayMs`, with one note in the session after
 *   `noticeAfter` failures.
 * A disconnect drops in-flight and retry state; the next connect resends.
 * Resends keep the entry id, so a late answer to an earlier send still counts.
 *
 * Restore safety does not depend on any of that. Whether a sent cleanup will
 * still run is unknowable from here (the request may sit in a dead local
 * server or a dropped socket), so the machine asks once more right before it
 * removes anything (`worktree-cleanup-confirm`) and removes only on
 * `proceed: true`, which the Hub gives only while the entry exists and
 * records in `confirmed_at`. A restore deletes an entry that has no recent
 * confirmation, after which every confirm is answered no; it is refused only
 * during `removalWindowMs` after a confirmation, the time the machine's own
 * timeouts allow the removal to take.
 */
import { dropDesktopHeldTurns } from './held-turns.js';
import { dropDesktopQueuedMessages } from './queued-messages.js';
import { randomUUID } from 'node:crypto';
import { getDb } from '../db.js';
import type { SessionRow } from '../types.js';
import {
  isRunnerWorktreeName,
  type RunnerWorktreeCleanupResultFrame,
  type WorktreeCleanupOutcome,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { DesktopRunnerRegistry } from './registry.js';
import { desktopRunnerTarget } from './session-runner.js';

/**
 * What each answer means for the entry. Only `final` answers end it: each is
 * a fact about the folder on the machine. Anything else leaves the removal
 * owed and is sent again; a genuinely cancelled cleanup (restore) has no
 * entry left, so its answer is ignored. `deferred` waits `retryDelayMs`
 * without using the failure backoff; `failed` backs off.
 */
export const CLEANUP_OUTCOME_KIND: Record<WorktreeCleanupOutcome, 'final' | 'deferred' | 'failed'> =
  {
    removed: 'final',
    missing: 'final',
    'kept-dirty': 'final',
    'kept-detached': 'final',
    /** The name or folder is not a runner worktree: retrying cannot change that. */
    refused: 'final',
    busy: 'deferred',
    /** Not confirmed: no answer in time, or the connection ended. The entry still stands. */
    cancelled: 'deferred',
    failed: 'failed',
    /** The folder may be linked again later; keep the obligation. */
    not_linked: 'failed',
  };

export type WorktreeCleanupReason = 'archived' | 'deleted' | 'handoff';

export interface WorktreeCleanupEntry {
  id: string;
  owner_user_id: string;
  machine_id: string;
  machine_name: string | null;
  session_id: string;
  remote_project_id: string;
  worktree_name: string;
  reason: WorktreeCleanupReason;
  pushed_sha: string | null;
  attempts: number;
  created_at: string;
  /** Epoch ms of the machine's last confirmation that it is removing the folder. */
  confirmed_at: number | null;
  /** Epoch ms before which the entry is not sent again (busy deferral or failure backoff). */
  next_attempt_at: number | null;
}

type CleanupSessionRow = Pick<
  SessionRow,
  'id' | 'agent_id' | 'runner_kind' | 'runner_machine_id' | 'runner_machine_name'
> &
  Partial<Pick<SessionRow, 'runner_worktree_name'>>;

export interface DesktopWorktreeCleanupDeps {
  registry: Pick<DesktopRunnerRegistry, 'on' | 'off' | 'sendWorktreeCleanup'>;
  ownerOf(sessionId: string): string | null;
  /** The Hub project a session belongs to (the id runners link folders to). */
  projectIdOf(row: CleanupSessionRow): string | null;
  /** Desktop-run sessions of an agent, read before the agent's sessions are deleted. */
  desktopSessionsOfAgent?(agentId: string): CleanupSessionRow[];
  sessionExists(sessionId: string): boolean;
  postNote(sessionId: string, note: string): void;
  logger?: { info: (m: string) => void; warn: (m: string) => void };
  /** Defer delivery on connect so the welcome frame goes first. */
  defer?: (fn: () => void) => void;
  /** How long a sent cleanup may go unanswered before it counts as failed. */
  ackTimeoutMs?: number;
  /** Delay before resending after `busy`, and the first failure backoff step. */
  retryDelayMs?: number;
  /** Cap on the failure backoff. */
  maxRetryDelayMs?: number;
  /** Failures before the session gets a note that removal keeps failing. */
  noticeAfter?: number;
  /**
   * How long after a confirmation a removal may still be running on the
   * machine: the confirm answer's delivery window plus its git timeouts.
   */
  removalWindowMs?: number;
  now?: () => number;
}

const db = () => getDb();

function listFor(userId: string, machineId: string): WorktreeCleanupEntry[] {
  return db()
    .prepare(
      'SELECT * FROM desktop_runner_cleanups WHERE owner_user_id = ? AND machine_id = ? ORDER BY created_at, id',
    )
    .all(userId, machineId) as WorktreeCleanupEntry[];
}

export function getWorktreeCleanup(id: string): WorktreeCleanupEntry | undefined {
  return db().prepare('SELECT * FROM desktop_runner_cleanups WHERE id = ?').get(id) as
    | WorktreeCleanupEntry
    | undefined;
}

export function pendingWorktreeCleanupForSession(
  sessionId: string,
): WorktreeCleanupEntry | undefined {
  return db()
    .prepare('SELECT * FROM desktop_runner_cleanups WHERE session_id = ?')
    .get(sessionId) as WorktreeCleanupEntry | undefined;
}

function removeEntry(id: string): void {
  db().prepare('DELETE FROM desktop_runner_cleanups WHERE id = ?').run(id);
}

export function createDesktopWorktreeCleanup(deps: DesktopWorktreeCleanupDeps) {
  const logger = deps.logger ?? {
    info: (m: string) => console.info(m),
    warn: (m: string) => console.warn(m),
  };
  const defer = deps.defer ?? ((fn) => setImmediate(fn));
  const ackTimeoutMs = deps.ackTimeoutMs ?? 5 * 60_000;
  const retryDelayMs = deps.retryDelayMs ?? 60_000;
  const maxRetryDelayMs = deps.maxRetryDelayMs ?? 30 * 60_000;
  const noticeAfter = deps.noticeAfter ?? 5;
  const removalWindowMs = deps.removalWindowMs ?? 5 * 60_000;
  const now = deps.now ?? (() => Date.now());
  const machineKey = (userId: string, machineId: string) => `${userId}\n${machineId}`;
  // Cleanups sent on the machine's current connection and not answered yet,
  // each with its answer deadline.
  const inFlight = new Map<string, { key: string; timer: ReturnType<typeof setTimeout> }>();
  // At most one scheduled resend per machine: the earliest one wins.
  const retries = new Map<string, { due: number; timer: ReturnType<typeof setTimeout> }>();

  function clearInFlight(id: string): void {
    const sent = inFlight.get(id);
    if (!sent) return;
    clearTimeout(sent.timer);
    inFlight.delete(id);
  }

  /** Wake the machine's delivery at `due` (epoch ms), unless a wake-up is already due sooner. */
  function wakeAt(userId: string, machineId: string, due: number): void {
    const key = machineKey(userId, machineId);
    const delayMs = Math.max(0, due - now());
    const existing = retries.get(key);
    if (existing && existing.due <= due) return;
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      if (retries.get(key)?.timer === timer) retries.delete(key);
      try {
        deliver(userId, machineId);
      } catch (err) {
        logger.warn(`[desktop-runner] cleanup retry failed: ${(err as Error).message}`);
      }
    }, delayMs);
    timer.unref?.();
    retries.set(key, { due, timer });
  }

  function backoffFor(failures: number): number {
    return Math.min(retryDelayMs * 2 ** Math.max(0, failures - 1), maxRetryDelayMs);
  }

  function machineOf(entry: WorktreeCleanupEntry): string {
    return entry.machine_name?.trim() || entry.machine_id;
  }

  /**
   * The entry may not be sent again before `due`. Each entry keeps its own
   * deadline, so one entry's short busy deferral never resends another that
   * is backing off.
   */
  function deferUntil(entry: WorktreeCleanupEntry, due: number): void {
    db()
      .prepare('UPDATE desktop_runner_cleanups SET next_attempt_at = ? WHERE id = ?')
      .run(due, entry.id);
    wakeAt(entry.owner_user_id, entry.machine_id, due);
  }

  /** Count a failure (an error answer or no answer) and schedule the resend. */
  function failed(entry: WorktreeCleanupEntry, why: string): void {
    const failures = entry.attempts + 1;
    db()
      .prepare('UPDATE desktop_runner_cleanups SET attempts = ? WHERE id = ?')
      .run(failures, entry.id);
    const delay = backoffFor(failures);
    logger.info(
      `[desktop-runner] cleanup of ${entry.worktree_name} on ${machineOf(entry)} failed (${why}); retrying in ${Math.round(delay / 1000)} s`,
    );
    if (failures === noticeAfter) {
      report(
        entry,
        `${entry.worktree_name} could not be removed yet (${why}). The Hub keeps trying while the desktop app is connected.`,
      );
    }
    deferUntil(entry, now() + delay);
  }

  /**
   * Send every pending cleanup for one machine that is due and not already
   * waiting for an answer, then schedule a wake-up for the next one due.
   * Stops when the machine is offline or too old to understand them.
   */
  function deliver(userId: string, machineId: string): number {
    let sent = 0;
    const key = machineKey(userId, machineId);
    const t = now();
    let nextDue: number | null = null;
    for (const entry of listFor(userId, machineId)) {
      if (inFlight.has(entry.id)) continue;
      if (entry.next_attempt_at !== null && entry.next_attempt_at > t) {
        nextDue = Math.min(nextDue ?? Infinity, entry.next_attempt_at);
        continue;
      }
      const result = deps.registry.sendWorktreeCleanup(userId, machineId, {
        type: 'worktree-cleanup',
        cleanupId: entry.id,
        sessionId: entry.session_id,
        remoteProjectId: entry.remote_project_id,
        worktreeName: entry.worktree_name,
        pushedSha: entry.pushed_sha,
      });
      if (result !== 'sent') break;
      const timer = setTimeout(() => {
        if (inFlight.get(entry.id)?.timer !== timer) return;
        inFlight.delete(entry.id);
        const current = getWorktreeCleanup(entry.id);
        if (current) failed(current, `no answer within ${Math.round(ackTimeoutMs / 1000)} s`);
      }, ackTimeoutMs);
      timer.unref?.();
      inFlight.set(entry.id, { key, timer });
      sent += 1;
    }
    if (nextDue !== null) wakeAt(userId, machineId, nextDue);
    return sent;
  }

  /**
   * Record that the session's worktree should go, and send it now when the
   * machine is connected. Call before the row changes: the runner target and
   * folder name are read from it. Returns the entry id, or null when the
   * session has no machine worktree to remove.
   */
  function queue(
    row: CleanupSessionRow,
    reason: WorktreeCleanupReason,
    opts: { pushedSha?: string | null; remoteProjectId?: string | null } = {},
  ): string | null {
    const target = desktopRunnerTarget(row);
    const name = row.runner_worktree_name ?? null;
    if (!target || !name || !isRunnerWorktreeName(name, row.id)) return null;
    const owner = deps.ownerOf(row.id);
    const projectId = opts.remoteProjectId ?? deps.projectIdOf(row);
    if (!owner || !projectId) return null;
    // A cleanup the machine is already working on stays as it is: replacing
    // it would orphan the answer and send the machine a second request.
    const pending = pendingWorktreeCleanupForSession(row.id);
    if (
      pending &&
      (inFlight.has(pending.id) ||
        (pending.confirmed_at !== null && now() - pending.confirmed_at < removalWindowMs))
    ) {
      return pending.id;
    }
    const id = randomUUID();
    db()
      .prepare(
        `INSERT INTO desktop_runner_cleanups
           (id, owner_user_id, machine_id, machine_name, session_id, remote_project_id, worktree_name, reason, pushed_sha)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           id = excluded.id, owner_user_id = excluded.owner_user_id, machine_id = excluded.machine_id,
           machine_name = excluded.machine_name, remote_project_id = excluded.remote_project_id,
           worktree_name = excluded.worktree_name, reason = excluded.reason,
           pushed_sha = excluded.pushed_sha, attempts = 0, next_attempt_at = NULL,
           created_at = datetime('now')`,
      )
      .run(
        id,
        owner,
        target.machineId,
        target.machineName,
        row.id,
        projectId,
        name,
        reason,
        opts.pushedSha ?? null,
      );
    deliver(owner, target.machineId);
    return id;
  }

  /** Queue cleanups for every desktop-run session of an agent about to be deleted. */
  function queueForAgent(agentId: string): number {
    let n = 0;
    for (const row of deps.desktopSessionsOfAgent?.(agentId) ?? []) {
      if (queue(row, 'deleted')) n += 1;
    }
    return n;
  }

  /**
   * A session is being restored. The entry is deleted unless the machine
   * confirmed a removal recently (`in-flight`, at most `removalWindowMs`).
   * Sent or not, a deleted entry can no longer run: the machine's confirm
   * for it is answered no.
   */
  function cancelForRestore(sessionId: string): RestoreCleanupState {
    const entry = pendingWorktreeCleanupForSession(sessionId);
    if (!entry || entry.reason !== 'archived') return 'none';
    if (entry.confirmed_at !== null && now() - entry.confirmed_at < removalWindowMs) {
      return 'in-flight';
    }
    clearInFlight(entry.id);
    removeEntry(entry.id);
    return 'cancelled';
  }

  /** The machine is about to remove the folder: allow it only while the entry stands. */
  function handleConfirm(
    userId: string,
    machineId: string,
    frame: { cleanupId: string; sessionId: string },
  ): boolean {
    const entry = getWorktreeCleanup(frame.cleanupId);
    const proceed =
      !!entry &&
      entry.owner_user_id === userId &&
      entry.machine_id === machineId &&
      entry.session_id === frame.sessionId;
    if (proceed) {
      db()
        .prepare('UPDATE desktop_runner_cleanups SET confirmed_at = ? WHERE id = ?')
        .run(now(), entry.id);
    }
    deps.registry.sendWorktreeCleanup(userId, machineId, {
      type: 'worktree-cleanup-confirmed',
      cleanupId: frame.cleanupId,
      sessionId: frame.sessionId,
      proceed,
    });
    return proceed;
  }

  function report(entry: WorktreeCleanupEntry, text: string): void {
    const machine = machineOf(entry);
    if (deps.sessionExists(entry.session_id)) {
      deps.postNote(entry.session_id, `**${machine}:** ${text}`);
    } else {
      logger.warn(
        `[desktop-runner] cleanup of ${entry.worktree_name} on ${machine} (session ${entry.session_id}): ${text}`,
      );
    }
  }

  /** Apply a machine's answer. Returns false when it was refused. */
  function handleResult(
    userId: string,
    machineId: string,
    frame: RunnerWorktreeCleanupResultFrame,
  ): boolean {
    const entry = getWorktreeCleanup(frame.cleanupId);
    if (
      !entry ||
      entry.owner_user_id !== userId ||
      entry.machine_id !== machineId ||
      entry.session_id !== frame.sessionId
    ) {
      return false;
    }
    clearInFlight(entry.id);
    const machine = machineOf(entry);
    switch (CLEANUP_OUTCOME_KIND[frame.outcome]) {
      case 'deferred':
        logger.info(
          `[desktop-runner] cleanup of ${entry.worktree_name} on ${machine} deferred: ${frame.message}`,
        );
        deferUntil(entry, now() + retryDelayMs);
        return true;
      case 'failed':
        failed(entry, frame.message);
        return true;
      case 'final':
        break;
    }
    removeEntry(entry.id);
    switch (frame.outcome) {
      case 'removed':
        if (frame.branchKept) report(entry, frame.message);
        else logger.info(`[desktop-runner] ${machine}: ${frame.message}`);
        return true;
      case 'missing':
        logger.info(`[desktop-runner] ${machine}: ${frame.message}`);
        return true;
      case 'kept-dirty':
      case 'kept-detached':
        report(entry, frame.message);
        return true;
      default:
        report(entry, `${entry.worktree_name} was not removed: ${frame.message}`);
        return true;
    }
  }

  const onConnect = (info: { userId: string; machineId: string }) =>
    defer(() => {
      try {
        deliver(info.userId, info.machineId);
      } catch (err) {
        logger.warn(`[desktop-runner] cleanup delivery failed: ${(err as Error).message}`);
      }
    });
  // The answer to anything in flight can no longer arrive; the next connect resends.
  const onDisconnect = (info: { userId: string; machineId: string }) => {
    const key = machineKey(info.userId, info.machineId);
    for (const [id, sent] of inFlight) if (sent.key === key) clearInFlight(id);
    const retry = retries.get(key);
    if (retry) {
      clearTimeout(retry.timer);
      retries.delete(key);
    }
  };
  const onCleanup = ({
    userId,
    machineId,
    frame,
  }: {
    userId: string;
    machineId: string;
    frame: RunnerWorktreeCleanupResultFrame;
  }) => {
    try {
      if (!handleResult(userId, machineId, frame)) {
        logger.warn(`[desktop-runner] refused cleanup result for ${frame.sessionId}`);
      }
    } catch (err) {
      logger.warn(`[desktop-runner] cleanup result failed: ${(err as Error).message}`);
    }
  };
  const onConfirm = ({
    userId,
    machineId,
    frame,
  }: {
    userId: string;
    machineId: string;
    frame: { cleanupId: string; sessionId: string };
  }) => {
    try {
      handleConfirm(userId, machineId, frame);
    } catch (err) {
      logger.warn(`[desktop-runner] cleanup confirm failed: ${(err as Error).message}`);
    }
  };
  deps.registry.on('connect', onConnect);
  deps.registry.on('disconnect', onDisconnect);
  deps.registry.on('cleanup', onCleanup);
  deps.registry.on('cleanup-confirm', onConfirm);

  return {
    queue,
    queueForAgent,
    cancelForRestore,
    handleConfirm,
    deliver,
    handleResult,
    dispose() {
      for (const id of [...inFlight.keys()]) clearInFlight(id);
      for (const retry of retries.values()) clearTimeout(retry.timer);
      retries.clear();
      deps.registry.off('connect', onConnect);
      deps.registry.off('disconnect', onDisconnect);
      deps.registry.off('cleanup', onCleanup);
      deps.registry.off('cleanup-confirm', onConfirm);
    },
  };
}

export type DesktopWorktreeCleanup = ReturnType<typeof createDesktopWorktreeCleanup>;

export type RestoreCleanupState = 'none' | 'cancelled' | 'in-flight';

export const DESKTOP_CLEANUP_IN_FLIGHT_MESSAGE =
  "The desktop app is removing this session's worktree. Try again in a moment.";

// Set at boot (index.ts). Archive, delete and hand-off paths call through
// these, and do nothing on a server that never wired desktop runners.
let active: DesktopWorktreeCleanup | null = null;

export function setDesktopWorktreeCleanup(instance: DesktopWorktreeCleanup | null): void {
  active = instance;
}

/** Queue a cleanup for a desktop-run session being archived, deleted or handed off. */
export function queueDesktopWorktreeCleanup(
  row: CleanupSessionRow | null | undefined,
  reason: WorktreeCleanupReason,
  opts: { pushedSha?: string | null; remoteProjectId?: string | null } = {},
): string | null {
  // Turns waiting for the machine go with the session. A hand-off keeps
  // queued messages: the Hub runs them once the session is its own.
  if (row) dropDesktopHeldTurns(row.id);
  if (row && reason !== 'handoff') dropDesktopQueuedMessages(row.id);
  if (!active || !row) return null;
  try {
    return active.queue(row, reason, opts);
  } catch (err) {
    console.warn(
      `[desktop-runner] could not queue worktree cleanup for ${row.id}: ${(err as Error).message}`,
    );
    return null;
  }
}

/** Queue cleanups for an agent's desktop-run sessions before they are deleted. */
export function queueDesktopWorktreeCleanupsForAgent(agentId: string): void {
  if (!active) return;
  try {
    active.queueForAgent(agentId);
  } catch (err) {
    console.warn(
      `[desktop-runner] could not queue worktree cleanups for agent ${agentId}: ${(err as Error).message}`,
    );
  }
}

/**
 * Call before restoring an archived session. Drops a cleanup not sent yet;
 * `in-flight` means the machine is removing the worktree now and the restore
 * must be refused until it answers.
 */
export function cancelDesktopWorktreeCleanupForRestore(sessionId: string): RestoreCleanupState {
  if (!active) return 'none';
  try {
    return active.cancelForRestore(sessionId);
  } catch (err) {
    console.warn(
      `[desktop-runner] could not cancel worktree cleanup for ${sessionId}: ${(err as Error).message}`,
    );
    return 'none';
  }
}
