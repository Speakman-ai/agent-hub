import { v4 as uuidv4 } from 'uuid';
import { stripAssistantControlBlocks } from '../shared/utils/stripAssistantControlBlocks.js';
import type { BroadcastFn, MessageRow, SessionRow, Stmts, StreamEvent } from './types.js';

/**
 * Why the Hub sent SIGTERM/SIGKILL to a session-scoped CLI child.
 * Set immediately before `killProcessGroup` / `proc.kill`, consumed on `close`.
 */
export type ProcessTerminationReason =
  | 'user_cancel'
  | 'mode_change'
  | 'chat_interrupt'
  | 'chat_interrupt_queued'
  | 'chat_wall_timeout'
  | 'heartbeat_wall_timeout'
  | 'session_deleted'
  | 'task_stopped'
  | 'server_shutdown'
  | 'reviewer_cleanup'
  | 'unknown_signal';

const pendingBySession = new Map<string, ProcessTerminationReason>();

export function markSessionTermination(sessionId: string, reason: ProcessTerminationReason): void {
  pendingBySession.set(sessionId, reason);
}

/** The recorded reason without consuming it (a guest turn forwards it to the machine). */
export function peekSessionTermination(sessionId: string): ProcessTerminationReason | null {
  return pendingBySession.get(sessionId) ?? null;
}

/**
 * Record a shutdown against a running turn. A reason already pending (a Stop,
 * an interrupt, a mode change) wins: that turn was ended on purpose and must
 * not come back on the next boot as a resumable shutdown.
 */
export function markServerShutdownTermination(sessionId: string): boolean {
  if (pendingBySession.has(sessionId)) return false;
  pendingBySession.set(sessionId, 'server_shutdown');
  return true;
}

export function consumeSessionTermination(sessionId: string): ProcessTerminationReason | null {
  const reason = pendingBySession.get(sessionId) ?? null;
  pendingBySession.delete(sessionId);
  return reason;
}

/** Node `close` with signal set, or shell-style 128+signal exit codes. */
export function isSignalTermination(code: number | null, signal: NodeJS.Signals | null): boolean {
  if (signal === 'SIGTERM' || signal === 'SIGKILL' || signal === 'SIGINT' || signal === 'SIGHUP') {
    return true;
  }
  if (code === 143 || code === 137 || code === 130 || code === 129) return true;
  if (code != null && code > 128) {
    const sigNum = code - 128;
    return sigNum === 15 || sigNum === 9 || sigNum === 2 || sigNum === 1;
  }
  return false;
}

export function formatChildExitInfo(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal) {
    return code != null && code !== 0 ? `signal=${signal} code=${code}` : `signal=${signal}`;
  }
  if (code === null) return 'code=null';
  return `code=${code}`;
}

export function terminationReasonLabel(reason: ProcessTerminationReason): string {
  switch (reason) {
    case 'user_cancel':
      return 'you cancelled the run (Stop / Cancel)';
    case 'mode_change':
      return 'the session mode changed, so the run stopped; send a new message to continue in the new mode';
    case 'chat_interrupt':
      return 'a new message interrupted the current run';
    case 'chat_interrupt_queued':
      return 'interrupt-now on a queued message stopped the current run';
    case 'chat_wall_timeout':
      return 'chat wall timeout (run exceeded the configured time limit)';
    case 'heartbeat_wall_timeout':
      return 'heartbeat wall timeout (scheduled check-in exceeded the time limit)';
    case 'session_deleted':
      return 'the session was archived or deleted';
    case 'task_stopped':
      return 'the background task was stopped';
    case 'server_shutdown':
      return 'the Agent Hub server is shutting down';
    case 'reviewer_cleanup':
      return 'reviewer session cleanup reclaimed this run';
    case 'unknown_signal':
      return 'the CLI process was terminated (cause not recorded)';
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

export function buildRunCancelledSystemMessage(reason: ProcessTerminationReason): string {
  return `Run cancelled — reason: ${terminationReasonLabel(reason)}`;
}

export function formatChatExitLog(opts: {
  engine: string;
  sessionId: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  reason: ProcessTerminationReason | null;
}): string {
  const exitInfo = formatChildExitInfo(opts.code, opts.signal);
  const source =
    opts.reason ??
    (isSignalTermination(opts.code, opts.signal) ? ('unknown_signal' as const) : null);
  const sourcePart = source ? ` source=${source}` : '';
  return `[chat] ${opts.engine} exited ${exitInfo} session=${opts.sessionId}${sourcePart}`;
}

export interface RunCancelledNotifyDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
}

/**
 * Insert a user-visible `role=system` line and broadcast it (best-effort).
 */
export function appendRunCancelledSystemMessage(
  deps: RunCancelledNotifyDeps,
  sessionId: string,
  reason: ProcessTerminationReason,
): void {
  const { stmts, broadcast } = deps;
  const body = buildRunCancelledSystemMessage(reason);
  try {
    const msgId = uuidv4();
    stmts.addMessage.run(
      msgId,
      sessionId,
      'system',
      body,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    try {
      stmts.touchSession.run(sessionId);
    } catch {
      /* best-effort */
    }
    const inserted = stmts.getMessageById.get(msgId) as MessageRow | undefined;
    if (inserted) {
      try {
        broadcast({ type: 'message', sessionId, message: inserted });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[chat] run-cancelled message broadcast failed for ${sessionId}: ${message}`);
      }
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `[chat] run-cancelled system message insert failed session=${sessionId} reason=${reason}: ${message}`,
    );
  }
}

export interface ResolvedChatTermination {
  terminated: boolean;
  reason: ProcessTerminationReason;
}

export interface FinalizeTerminatedChatTurnParams {
  stmts: Stmts;
  broadcast: BroadcastFn;
  sessionId: string;
  assistantMsgId: string;
  engine: string;
  model: string | null;
  agentId: string;
  agentName: string;
  /** Hex color (e.g. `#fff`) for per-agent message attribution in multi-agent sessions. */
  agentColor?: string | null;
  /** Streamed assistant text accumulated before SIGTERM (may be empty). */
  assembled: string;
}

/**
 * Tell every connected client the run is over.
 *
 * `interrupted` is the only terminal frame that clears the chat's streaming
 * state without appending a message, which is what a hub-initiated kill needs:
 * the transcript already carries the `role=system` cancel line, and there may
 * be no assistant text to show. Clients gate their streaming indicator purely
 * on this (plus `done` / `error`), so skipping it strands the green
 * "streaming" dot and the Interrupt badge until the user switches sessions.
 */
export function broadcastRunTerminated(broadcast: BroadcastFn, sessionId: string): void {
  try {
    broadcast({ type: 'interrupted', sessionId });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[chat] run-terminated broadcast failed session=${sessionId}: ${message}`);
  }
}

/**
 * Persist partial assistant output after a hub-initiated kill, without running
 * ReAct / auto-continuation. Called from the chat `close` handler once the
 * cancel system message has been written.
 *
 * The terminal `interrupted` frame is emitted unconditionally — including when
 * the child died before producing any assistant text (the "0 turns / 0.1s"
 * case) and including when persisting the partial throws. A kill that emits no
 * terminal frame leaves every client except the one that pressed Stop waiting
 * on a process the Hub already reaped.
 */
export function finalizeChatRunAfterTermination(params: FinalizeTerminatedChatTurnParams): void {
  try {
    saveTerminatedTurnPartial(params);
  } finally {
    broadcastRunTerminated(params.broadcast, params.sessionId);
  }
}

function saveTerminatedTurnPartial(params: FinalizeTerminatedChatTurnParams): void {
  const partialContent = (stripAssistantControlBlocks(params.assembled) ?? '').trim();
  if (!partialContent) return;

  const {
    stmts,
    broadcast,
    sessionId,
    assistantMsgId,
    engine,
    model,
    agentId,
    agentName,
    agentColor,
  } = params;
  try {
    stmts.addMessage.run(
      assistantMsgId,
      sessionId,
      'assistant',
      partialContent,
      engine,
      model,
      null,
      null,
      agentId,
      agentName,
      agentColor ?? null,
    );
    stmts.touchSession.run(sessionId);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `[chat] partial assistant save failed after termination session=${sessionId}: ${message}`,
    );
    return;
  }

  const sess = stmts.getSession.get(sessionId) as SessionRow | undefined;
  try {
    broadcast({
      type: 'done',
      messageId: assistantMsgId,
      sessionId,
      agentId,
      agentName,
      sessionName: sess?.name,
      message: {
        id: assistantMsgId,
        session_id: sessionId,
        role: 'assistant',
        content: partialContent,
        engine,
        model,
        created_at: new Date().toISOString(),
      },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[chat] partial assistant done broadcast failed session=${sessionId}: ${message}`);
  }
}

/**
 * The engine's final `result` for the turn itself. A subagent's `result`
 * (tagged with `parentToolUseId`) ends only that subagent; the parent turn is
 * still running.
 */
export function isTurnCompletingEvent(event: StreamEvent): boolean {
  return event.type === 'result' && !event.parentToolUseId;
}

/**
 * True when a CLI close belongs to a turn the Hub stopped to shut down before
 * it finished, so boot must resume it. Completion wins: once the engine sent
 * its final `result` the work is done, even if the shutdown signal reached the
 * CLI before it exited. Without a `result`, any exit shape counts, because a
 * CLI may trap SIGTERM and exit with a plain code (0 or 1, no signal).
 */
export function isShutdownInterruptedClose(
  reason: ProcessTerminationReason | null,
  turnCompleted: boolean,
): boolean {
  return reason === 'server_shutdown' && !turnCompleted;
}

/**
 * If the child exited from a signal, consume the pending reason (or unknown).
 * Pass `turnCompleted` from the chat close handler so a shutdown-stopped CLI
 * that exited with a plain code still resolves as `server_shutdown`. A finished
 * turn the shutdown signal still reached resolves as `server_shutdown` too, so
 * its text is saved without starting follow-up work, but it is not resumed.
 */
export function resolveChatTerminationOnClose(
  sessionId: string,
  code: number | null,
  signal: NodeJS.Signals | null,
  opts: { turnCompleted?: boolean } = {},
): ResolvedChatTermination | null {
  // Consumed on every close: a reason recorded for a process that then exited
  // on its own must not label a later turn's termination.
  const recorded = consumeSessionTermination(sessionId);
  if (
    opts.turnCompleted !== undefined &&
    isShutdownInterruptedClose(recorded, opts.turnCompleted)
  ) {
    return { terminated: true, reason: 'server_shutdown' };
  }
  if (!isSignalTermination(code, signal)) return null;
  return { terminated: true, reason: recorded ?? 'unknown_signal' };
}

/**
 * Clear or keep the turn's `active_tasks` row when its CLI closes. Call before
 * `resolveChatTerminationOnClose`, which consumes the reason.
 *
 * A turn the shutdown drain stopped before it finished (see
 * `isShutdownInterruptedClose`) keeps its row, so boot reconcile
 * (`reconcileOrphanedTasks`) resumes it under the resume-attempt cap like a
 * crash-orphaned turn. Its streamed output is cleared because the close
 * handler saves the partial as a message, and the resume notice would repeat
 * it. Every other close, including a user Stop, deletes the row.
 */
export function settleActiveTaskOnClose(
  stmts: Pick<Stmts, 'deleteActiveTask' | 'appendActiveTaskOutput'>,
  sessionId: string,
  turnCompleted: boolean,
): 'kept_for_boot_resume' | 'deleted' {
  if (isShutdownInterruptedClose(peekSessionTermination(sessionId), turnCompleted)) {
    try {
      stmts.appendActiveTaskOutput.run('', sessionId);
      return 'kept_for_boot_resume';
    } catch {}
  }
  try {
    stmts.deleteActiveTask.run(sessionId);
  } catch {}
  return 'deleted';
}
