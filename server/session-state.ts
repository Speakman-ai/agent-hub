import type { Stmts } from './types.js';
import {
  lookupFinalizePhaseForSession,
  lookupFinalizeStatusForSession,
} from './session-checkpoint-rewind.js';
import { isColumnDone } from './kanban-blockers.js';
import { computeEpicState } from './epic-state.js';
import type { KanbanCardRow, KanbanColumnRow, KanbanEpicRow } from './types.js';
import { sessionCaseWait } from './session-case-wait.js';
import { computeSessionNeedsInput } from './session-needs-input.js';
import {
  SESSION_STATES,
  DEFAULT_SESSION_STATE,
  isSessionState,
  resolveSessionState,
  type SessionState,
  type SessionStateSignals,
} from '../shared/utils/sessionState.js';
import type { ActivePollerSummary } from '../shared/utils/sessionPoller.js';

// Re-export the shared pure model so server callers have a single import site.
export {
  SESSION_STATES,
  DEFAULT_SESSION_STATE,
  isSessionState,
  resolveSessionState,
  type SessionState,
  type SessionStateSignals,
};

/** Best-effort: is there a `running` active_tasks row for this session? */
function lookupHasActiveTask(stmts: Stmts, sessionId: string): boolean {
  try {
    const row = stmts.getActiveTask.get(sessionId) as { status?: string } | undefined;
    return row?.status === 'running';
  } catch {
    return false;
  }
}

/** Best-effort: does a worker started from this session have a live turn? */
export function lookupHasRunningWorkers(stmts: Stmts, sessionId: string): boolean {
  // The QA agent that drafts the cases of a held turn works for this session.
  if (sessionCaseWait(stmts, sessionId) === 'hub') return true;
  try {
    return !!stmts.hasRunningSpawnedWorker?.get(sessionId);
  } catch {
    return false;
  }
}

/**
 * Best-effort: has the session's work landed? The authoritative "done/merged"
 * signal in Agent Hub is the linked kanban card sitting in a **Done column** —
 * what `card-auto-close.ts` writes when a PR merges. We reuse the shared
 * `isColumnDone` helper (`kanban-blockers.ts`) so the same case-insensitive
 * "name contains done" rule that resolves blockers also drives the merged
 * state. Note `kanban_cards.review_status` never holds `'merged'` (its CHECK
 * constraint allows only awaiting_review|reviewing|approved|changes_requested),
 * so column membership is the only durable local merge signal.
 *
 * Wrapped in try/catch so a unit-test DB lacking `kanban_cards` /
 * `kanban_columns` falls back to `false`.
 */
function lookupMergedForSession(stmts: Stmts, sessionId: string): boolean {
  try {
    const card = stmts.getKanbanCardBySession.get(sessionId) as
      | { column_id?: string | null }
      | undefined;
    if (!card?.column_id) return false;
    const col = stmts.getKanbanColumn.get(card.column_id) as { name?: string | null } | undefined;
    return isColumnDone(col?.name);
  } catch {
    return false;
  }
}

/**
 * Best-effort: does this session manage an epic whose every live card is Done?
 * Cancelled cards are ignored, the same as the epic's own lifecycle state, and
 * an epic with no live cards is not complete.
 */
export function lookupEpicCompleteForSession(stmts: Stmts, sessionId: string): boolean {
  try {
    const epic = stmts.getEpicByManagerSession.get(sessionId) as KanbanEpicRow | undefined;
    if (!epic) return false;
    const cards = stmts.getKanbanCardsByEpic.all(epic.id) as KanbanCardRow[];
    const columns = stmts.getKanbanColumns.all(epic.board_id) as KanbanColumnRow[];
    return computeEpicState(cards, columns) === 'done';
  } catch {
    return false;
  }
}

type RunningShellLookup = (sessionId: string) => boolean;
let runningShellLookup: RunningShellLookup | null = null;

/**
 * Wire the background-shell runtime in. Kept as a setter because the runtime
 * owns its own table and is built after the shared statements.
 */
export function setRunningBackgroundShellLookup(fn: RunningShellLookup | null): void {
  runningShellLookup = fn;
}

function lookupHasRunningBackgroundShell(sessionId: string): boolean {
  try {
    return runningShellLookup?.(sessionId) ?? false;
  } catch {
    return false;
  }
}

type ActivePollerLookup = (sessionId: string) => ActivePollerSummary;
let activePollerLookup: ActivePollerLookup | null = null;

/** Wire the session-poller store in; same setter pattern as the shell runtime. */
export function setActivePollerLookup(fn: ActivePollerLookup | null): void {
  activePollerLookup = fn;
}

const NO_POLLER: ActivePollerSummary = { hasActivePoller: false, nextRunAt: null };

/** Best-effort: the session's live pollers and their soonest next check. */
export function lookupActivePoller(sessionId: string): ActivePollerSummary {
  try {
    return activePollerLookup?.(sessionId) ?? NO_POLLER;
  } catch {
    return NO_POLLER;
  }
}

/** Gather the live signals for a session from the DB. */
export function gatherSessionStateSignals(stmts: Stmts, sessionId: string): SessionStateSignals {
  return {
    needsInput: computeSessionNeedsInput(stmts, sessionId),
    finalizeStatus: lookupFinalizeStatusForSession(stmts, sessionId),
    finalizePhase: lookupFinalizePhaseForSession(stmts, sessionId),
    hasActiveTask: lookupHasActiveTask(stmts, sessionId),
    hasRunningWorkers: lookupHasRunningWorkers(stmts, sessionId),
    hasRunningBackgroundShell: lookupHasRunningBackgroundShell(sessionId),
    hasActivePoller: lookupActivePoller(sessionId).hasActivePoller,
    merged: lookupMergedForSession(stmts, sessionId),
    epicComplete: lookupEpicCompleteForSession(stmts, sessionId),
  };
}

/** Resolve the current state for a session straight from the DB signals. */
export function computeSessionState(stmts: Stmts, sessionId: string): SessionState {
  return resolveSessionState(gatherSessionStateSignals(stmts, sessionId));
}

/** Broadcaster callback shape (matches the WebSocket `broadcast` helper). */
type Broadcast = (msg: Record<string, unknown>) => void;

/**
 * Recompute a session's state, persist it to `sessions.state`, and broadcast a
 * `session_state` event so clients update their single status icon without a
 * full refetch. Returns the resolved state.
 *
 * Wired into the production signal boundaries that change a session's resolved
 * state: chat turn start/end (`chat.ts`, around the `active_tasks` insert/delete
 * + awaiting-input broadcast), the linked-card auto-close path (`card-auto-close
 * .ts`), and the kanban move route (`routes/board.ts`) — the last being the
 * live `merged` trigger when a PR merge or human drag lands the card in Done.
 * Finalize-phase states still reach clients via the existing
 * `finalize_run_phase_changed` event (the orchestrator's `stmts` is a narrow
 * `Pick` without the lookups this resolver needs); `enrichSessionForClient`
 * remains the authoritative read-time resolver in every case.
 *
 * Best-effort and side-effect-tolerant: a missing `updateSessionState`
 * statement (older test DBs) or a throwing broadcast never propagates.
 */
export function recomputeSessionState(
  stmts: Stmts,
  sessionId: string,
  opts: { agentId?: string | null; broadcast?: Broadcast } = {},
): SessionState {
  const state = recomputeOne(stmts, sessionId, opts);
  // A worker's turn starting or ending flips its Orchestrate parent (and any
  // chat above that) between working and idle, so refresh the chain upward.
  // `seen` stops the walk on a corrupt spawned_from cycle.
  const seen = new Set([sessionId]);
  let parentId = spawnedParentId(stmts, sessionId);
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = sessionRow(stmts, parentId);
    if (!parent || parent.deleted_at) break;
    recomputeOne(stmts, parentId, { agentId: parent.agent_id ?? null, broadcast: opts.broadcast });
    parentId = parent.spawned_from_session_id ?? null;
  }
  // The session's card moving can complete its epic, which flips the epic's
  // manager to `epic_complete` even when the worker is not its spawned child.
  try {
    const card = stmts.getKanbanCardBySession.get(sessionId) as
      | { epic_id?: string | null }
      | undefined;
    recomputeEpicManagerState(stmts, card?.epic_id, { broadcast: opts.broadcast, skip: seen });
  } catch {
    // best-effort.
  }
  return state;
}

/**
 * Recompute the state of an epic's manager session, if it has a live one.
 * Call after a card in the epic changes column. `skip` holds sessions the
 * caller already refreshed.
 */
export function recomputeEpicManagerState(
  stmts: Stmts,
  epicId: string | null | undefined,
  opts: { broadcast?: Broadcast; skip?: ReadonlySet<string> } = {},
): void {
  if (!epicId) return;
  try {
    const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
    const managerId = epic?.manager_session_id;
    if (!managerId || opts.skip?.has(managerId)) return;
    const manager = sessionRow(stmts, managerId);
    if (!manager || manager.deleted_at) return;
    recomputeOne(stmts, managerId, {
      agentId: manager.agent_id ?? null,
      broadcast: opts.broadcast,
    });
  } catch {
    // best-effort.
  }
}

type ParentLink = {
  agent_id?: string | null;
  deleted_at?: string | null;
  spawned_from_session_id?: string | null;
};

function sessionRow(stmts: Stmts, sessionId: string): ParentLink | undefined {
  try {
    return stmts.getSession?.get(sessionId) as ParentLink | undefined;
  } catch {
    return undefined;
  }
}

function spawnedParentId(stmts: Stmts, sessionId: string): string | null {
  return sessionRow(stmts, sessionId)?.spawned_from_session_id ?? null;
}

function recomputeOne(
  stmts: Stmts,
  sessionId: string,
  opts: { agentId?: string | null; broadcast?: Broadcast },
): SessionState {
  const signals = gatherSessionStateSignals(stmts, sessionId);
  const state = resolveSessionState(signals);
  try {
    stmts.updateSessionState?.run(state, sessionId);
  } catch {
    // column/statement not present — serialization still resolves on read.
  }
  if (opts.broadcast) {
    try {
      const poller = lookupActivePoller(sessionId);
      opts.broadcast({
        type: 'session_state',
        sessionId,
        agentId: opts.agentId ?? null,
        state,
        has_active_poller: poller.hasActivePoller,
        poller_next_run_at: poller.nextRunAt,
        has_running_workers: signals.hasRunningWorkers === true,
      });
    } catch {
      // best-effort live update.
    }
  }
  return state;
}
