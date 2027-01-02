/**
 * Epic manager threads.
 *
 * An epic is managed by one Orchestrate session a person started and linked
 * (`kanban_epics.manager_session_id`). The server never creates it: an epic
 * with no live manager gets no ready cards offered. The autonomous tick still decides which cards are
 * ready (phase order, blockers, routing, open spec decisions). Instead of
 * spawning workers itself, it hands the ready set to the manager, which writes
 * each worker's brief and starts it from an `agenthub:forward` card carrying
 * the card id. Orchestrate Auto start launches those cards; the dispatch path
 * routes them back to `spawnEpicWorkerForCard`, which claims the card and
 * links the worker to it and to the manager's rail.
 *
 * Worker outcomes wake the manager: a card reaching Done, Cancelled or
 * back in To Do, a Finalize failure or disputed review, an error, or a
 * worker that needs a person. A worker's turn ending is not an outcome:
 * it fires on every turn and buried the real signals. The exception is a
 * turn that ends with nothing to merge (no commits ahead of base, no
 * Finalize): that card can never close by merging, so the manager hears it.
 * Wakes are batched per epic and never sent while the manager's own turn is
 * running; they wait for it to end. The autonomous tick only
 * nudges an otherwise quiet manager after 30 minutes without output,
 * outcomes, or card changes, and not while everything open waits on a person.
 *
 * A manager session that runs on its owner's machine gets its wakes there.
 * While that machine is offline the queue is kept, not delivered: the wake
 * is built from the board when the machine reconnects, so the manager acts
 * on the current state instead of a pile of stale turns. The offer clock
 * stands still meanwhile, so a closed laptop does not stall cards.
 *
 * While the manager waits on a person's decision (its ask picker is
 * unanswered, or it recorded a hold), the cards that decision is about are not
 * offered. For a picker those are the cards it was offered and did not
 * forward. Only a person's message ends the wait: a server wake in between
 * does not answer the question.
 */
import { epicManagerActingFor } from './desktop-runner/turn-policy.js';
import type { Database } from 'better-sqlite3';
import type {
  FinalizeRunRow,
  BroadcastFn,
  KanbanCardRow,
  KanbanColumnRow,
  KanbanEpicRow,
  KanbanPhaseRow,
  MessageRow,
  Project,
  SessionRow,
  Stmts,
} from './types.js';
import type {
  EpicManagerPort,
  EpicWorkerEvent,
  EpicWorkerEventKind,
  ReadyCardOffer,
} from './autonomous.js';
import { sessionHostsSpawnedWorkers } from './session-mode.js';
import { epicIsRunning, liveEpicManager } from './epic-worker-manager.js';
import {
  FINALIZE_INFRA_RETRY_NOT_OPENED_EVENT,
  infraRetryDecision,
} from './finalize/infra-retry.js';
import { pendingStuckReview } from './finalize/stuck-review.js';
import { readDisputedFindings, summarizeDisputesForManager } from './finalize/dispute-ruling.js';
import { listEpicWorkers } from './epic-session-close.js';
import {
  EPIC_MANAGER_HOLD_LABEL,
  EPIC_MANAGER_ENGINE_OUT_EVENT,
  EPIC_MANAGER_STALLED_EVENT,
  hasHoldLabel,
} from './epic-manager-events.js';
import {
  EpicManagerHoldStore,
  type EpicManagerHoldRow,
  type HoldTarget,
} from './epic-manager-holds.js';
import { isAwaitingUserReply } from '../shared/utils/userInputRequest.js';
import { SESSION_NEEDS_INPUT_EVENT, computeSessionNeedsInput } from './session-needs-input.js';
import type { NeedsInputKind } from '../shared/utils/sessionState.js';
import { formatEpicSpecDecisionsForContext, loadChosenSpecItemsForEpic } from './epic-spec.js';
import {
  describeFinalizePhaseDetail,
  finalizeReviewEngineOffer,
} from '../shared/utils/finalizePhaseDetail.js';
import { engineLabel } from '../shared/utils/engineStartFailure.js';
import { isColumnCancelled, isColumnDone } from './kanban-blockers.js';
import { formatHubChatRefToken } from '../shared/utils/hubChatRefTokens.js';
import { sessionForwardDispatchKey } from '../shared/utils/sessionForwardDispatchKey.js';
import { ORCHESTRATE_AUTO_START_MS } from './orchestrate-auto-start.js';
import { buildEpicCompleteManualTestingSection } from './epic-manual-testing.js';
import { buildEpicCompleteSpecAuditSection } from './epic-spec-coverage.js';
import {
  automaticWorkOwner,
  automaticWorkRefusal,
  automaticWorkRefusalDetail,
} from './project-autonomy.js';
import { epicRunTarget, runTargetMachineLabel } from './desktop-runner/epic-run-target.js';

/** Events collected for this long before one wake message goes out. */
export const EPIC_MANAGER_WAKE_DEBOUNCE_MS = 3_000;
/** Kickoff waits this long so the first tick's ready cards join the brief. */
export const EPIC_MANAGER_KICKOFF_DELAY_MS = 3_000;
/** Safety net, checked by the autonomous tick, after this long without activity. */
export const EPIC_MANAGER_IDLE_MS = 30 * 60_000;

/** How often a wake held back by its project or a dead engine checks whether it may go out. */
export const EPIC_MANAGER_HELD_RECHECK_MS = 60_000;
/**
 * An offer the manager neither forwarded nor withdrew lapses this long after
 * the wake carrying it was delivered. Offers still waiting to be delivered
 * (manager mid-turn, its machine offline) never lapse.
 */
export const EPIC_MANAGER_OFFER_TTL_MS = EPIC_MANAGER_IDLE_MS;
/** Workers the manager may start for one card before it needs a human. */
export const EPIC_MANAGER_MAX_WORKER_ATTEMPTS = 3;
/** Offers that lapse unused this many times mean the manager is stuck on the card. */
export const EPIC_MANAGER_MAX_UNUSED_OFFERS = 3;

export { EPIC_MANAGER_HOLD_LABEL, EPIC_MANAGER_STALLED_EVENT };

const FINALIZE_FAILED_STATUSES = new Set(['failed', 'timed_out', 'infra_error']);

const DISPUTE_GUIDE = [
  'The worker disputed these review findings and the reviewer upheld them, so Finalize stopped. You decide first; the person is only notified if you ask them.',
  '',
  '- If you can tell who is right from the code, the card and the spec, rule with `ah-api.sh POST /api/sessions/<worker session id>/finalize/dispute-ruling -d \'{"runId":"<run id>","ruling":"reviewer"|"agent","note":"<why>"}\'`. `reviewer` sends the worker back to make the change. `agent` re-runs Finalize and the reviewer treats those findings as settled.',
  '- If it turns on a product or scope call only the person can make, ask them in this chat with one `agenthub:ask` picker (options: side with the worker, side with the reviewer). Then rule with their answer.',
].join('\n');
/**
 * Worker prompt rule: a card only reaches Done when its work merges, so a
 * ticket whose result is not a code change has to close itself.
 */
export const EPIC_WORKER_NO_CODE_CLOSE_NOTE = [
  '## Tickets with no code change',
  '',
  'This card moves to Done when its change merges. If the deliverable is not a code change (a report, a download, research, a plan) there is nothing to merge, so the card would stay In Progress. When that work is complete, end your closing message with this block, its note summarising the result (where the report or file is, what you found):',
  '',
  '<agenthub:close-card>{"reason":"already-done","note":"<one-line summary of the result>"}</agenthub:close-card>',
  '',
  'Emit it as a naked tag, not in a code fence. Do not use it when you changed code: commit instead and let Finalize ship it.',
].join('\n');

const IDLE_NO_COMMITS_GUIDE =
  'A worker below ended its turn with no commits ahead of its base branch and no Finalize run, so nothing will merge and close its card. Read its transcript. If the ticket\'s result was not a code change and the work is complete, close the card (move it to Done with a comment summarising the result). If the worker stopped early or forgot to commit, tell it what to do with `sessions.sh send <worker session id> "<message>"`. It may also just be waiting on its next turn; then leave it.';
const MAX_DESCRIPTION_CHARS = 4_000;
const MAX_DETAIL_CHARS = 300;

export interface EpicManagerDeps {
  stmts: Stmts;
  db: Database;
  setSessionOwner: (sessionId: string, ownerUserId: string) => void;
  /** The epic's project, to ask whether automatic work may start on it. */
  findProject?: (projectId: string) => Project | null | undefined;
  /** Cancel the manager's running Auto start countdowns (pause). */
  cancelAutoStarts: (sessionId: string) => void;
  dispatchChat: (msg: Record<string, unknown>) => Promise<void> | void;
  isSessionBusy: (sessionId: string) => boolean;
  persistSystemMessage: (sessionId: string, content: string, meta: Record<string, unknown>) => void;
  broadcast: BroadcastFn;
  /** Re-run readiness for a project (after a board change the manager made). */
  requestReevaluation?: (projectId: string) => void;
  /** Present the session to clients (sidebar row). */
  enrichSession?: (row: SessionRow) => unknown;
  /**
   * The machine a manager session runs on, when that machine is offline;
   * null for Hub sessions and connected machines.
   */
  managerMachineWait?: (manager: SessionRow) => string | null;
  /** The manager's engine gave out and no other can take over, so a wake would only fail. */
  managerEngineOut?: (manager: SessionRow) => boolean;
  /** What a session waits on a person for, or null. Defaults to the live needs-input state. */
  sessionNeedsInput?: (sessionId: string) => NeedsInputKind | null;
  /**
   * Commits the worker's branch has on top of its base, or null when unknown.
   * Without it the idle-worker check is off.
   */
  workerCommitsAhead?: (worker: SessionRow) => Promise<number | null>;
  debounceMs?: number;
  kickoffDelayMs?: number;
  offerTtlMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface OfferRow {
  card_id: string;
  epic_id: string;
  agent_id: string | null;
  offered_at: number | null;
  /** When the wake carrying the current offer was delivered; null while queued. */
  delivered_at: number | null;
  /** Bumped by every new offer; a delivery stamps only the generation it carried. */
  offer_generation: number;
  offer_count: number;
  attempts: number;
  stalled_at: number | null;
}

/** One queued item in the manager's outbox (`epic_manager_wake_queue`). */
interface WakeRow {
  id: number;
  epic_id: string;
  kind: EpicWorkerEventKind | 'ready' | 'kickoff' | 'inactivity';
  card_id: string | null;
  session_id: string | null;
  agent_id: string | null;
  phase_id: string | null;
  detail: string | null;
}

/** Delivery state per epic. The queued items themselves live in the database. */
interface WakeTimer {
  timer: unknown;
  /** The debounce fired while the manager was busy; send when its turn ends. */
  waitingForTurn: boolean;
  /** A wake is being delivered; its rows are deleted only once it lands. */
  inFlight: boolean;
  /** Cards listed as ready in the wake being delivered. */
  carrying: Set<string>;
  /** Consecutive failed deliveries, for the bounded retry. */
  failures: number;
}

/** Retries after a failed wake delivery: 30s doubling to 10 minutes, then wait for news. */
export const EPIC_MANAGER_WAKE_MAX_RETRIES = 5;
const WAKE_RETRY_BASE_MS = 30_000;
const WAKE_RETRY_MAX_MS = 10 * 60_000;
const COMPLETION_KINDS = new Set(['epic_complete', 'phase_complete']);
// Output/progress counts as activity; read-side refreshes and heartbeat counters do not.
const ACTIVITY_BROADCASTS = new Set([
  'thinking',
  'stream',
  'session-event',
  'message',
  'message_added',
  'awaiting_input',
  'error',
  SESSION_NEEDS_INPUT_EVENT,
  'finalize_run_created',
  'finalize_run_phase_changed',
  'finalize_run_step_state',
  'finalize_run_completed',
  FINALIZE_INFRA_RETRY_NOT_OPENED_EVENT,
]);

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

const EVENT_LABEL: Record<EpicWorkerEventKind, string> = {
  done: 'Done',
  cancelled: 'Cancelled',
  requeued: 'back in To Do',
  needs_input: 'waiting on input',
  finalize_failed: 'Finalize failed',
  review_disputed: 'review disputed',
  error: 'error',
  phase_complete: 'phase complete',
  epic_complete: 'epic complete',
  machine_wait: 'waiting for the machine',
  finalize_wait: 'waiting for Finalize',
  finalize_parked: 'Finalize parked at ready to push',
  merge_blocked: 'pushed, auto-merge refused',
  idle_no_commits: 'idle with no commits and no Finalize',
};

// Lower sorts first in the wake message; also decides which of a worker's
// events survives when one turn produced several.
const EVENT_RANK: Record<EpicWorkerEventKind, number> = {
  epic_complete: 0,
  phase_complete: 1,
  review_disputed: 2,
  finalize_failed: 3,
  finalize_parked: 4,
  merge_blocked: 4,
  error: 5,
  needs_input: 6,
  done: 7,
  cancelled: 8,
  requeued: 9,
  finalize_wait: 10,
  machine_wait: 11,
  idle_no_commits: 12,
};

/**
 * The card stopped being startable (blocked, held, moved): its offer is
 * withdrawn, which does not count as the manager leaving it unused.
 */
export function withdrawEpicManagerOffer(db: Database, cardId: string): void {
  db.prepare(
    'UPDATE epic_manager_offers SET offered_at = NULL, delivered_at = NULL WHERE card_id = ?',
  ).run(cardId);
}

const KICKED_OFF_BY_ANOTHER =
  'This epic was kicked off again by another person, so this manager now runs as them. New workers start under their account; workers already running keep theirs.';
const RUNS_AS_PROJECT_OWNER =
  'Automatic work on this project runs as the person named in its Autonomy settings, so this manager now runs as them, and so do the workers it starts.';

export class EpicManager implements EpicManagerPort {
  private readonly wakes = new Map<string, WakeTimer>();
  /** Worker session -> the turn whose end was last checked for idle-with-nothing-to-merge. */
  private readonly idleChecked = new Map<string, string>();
  /** Epics whose manager waits for its offline machine, with the machine's name. */
  private readonly machineWaits = new Map<string, string>();
  /** Whose machine each wait is for, so other viewers are not told its name. */
  private readonly machineWaitOwners = new Map<string, string | null>();
  /** A restart begins a fresh quiet period; persisted outcome wakes still resume immediately. */
  private readonly lastActivity = new Map<string, number>();
  /** Epics with queued items their project does not let out yet; each re-checks on a timer. */
  private readonly heldWakes = new Set<string>();
  /** Why offers were held since the last wake, for the next one. Each tick on hold sets it again. */
  private readonly offerHolds = new Map<string, { since: number; detail: string }>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly debounceMs: number;
  private readonly kickoffDelayMs: number;
  private readonly offerTtlMs: number;
  private readonly holds: EpicManagerHoldStore;

  constructor(private readonly deps: EpicManagerDeps) {
    this.now = deps.now ?? Date.now;
    this.holds = new EpicManagerHoldStore(deps.db);
    this.debounceMs = deps.debounceMs ?? EPIC_MANAGER_WAKE_DEBOUNCE_MS;
    this.kickoffDelayMs = deps.kickoffDelayMs ?? EPIC_MANAGER_KICKOFF_DELAY_MS;
    this.offerTtlMs = deps.offerTtlMs ?? EPIC_MANAGER_OFFER_TTL_MS;
    this.setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return handle;
      });
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  // Offers

  private offer(cardId: string): OfferRow | undefined {
    return this.deps.db
      .prepare('SELECT * FROM epic_manager_offers WHERE card_id = ?')
      .get(cardId) as OfferRow | undefined;
  }

  /**
   * The clock runs from delivery, not from the epic's last activity: other
   * workers' events must not keep an offer the manager declined alive forever.
   */
  private offerLapsed(row: OfferRow | undefined): boolean {
    return (
      row?.offered_at != null &&
      row.delivered_at != null &&
      this.now() - row.delivered_at >= this.offerTtlMs
    );
  }

  private offerIsLive(row: OfferRow | undefined): boolean {
    return row?.offered_at != null && !this.offerLapsed(row);
  }

  isOffered(cardId: string): boolean {
    return this.offerIsLive(this.offer(cardId));
  }

  isAtRetryCap(cardId: string): boolean {
    return (this.offer(cardId)?.attempts ?? 0) >= EPIC_MANAGER_MAX_WORKER_ATTEMPTS;
  }

  isHeld(cardId: string): boolean {
    const row = this.offer(cardId);
    if (row?.stalled_at != null) return true;
    if ((row?.attempts ?? 0) >= EPIC_MANAGER_MAX_WORKER_ATTEMPTS) return true;
    const card = this.deps.stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
    return hasHoldLabel(card?.labels);
  }

  /**
   * Cards with an unexpired offer. The tick re-checks each against the same
   * readiness rules a worker start uses before letting it hold a slot.
   */
  liveOffers(epicId: string): string[] {
    return this.offersMade(epicId)
      .filter((row) => this.offerIsLive(row))
      .map((row) => row.card_id);
  }

  /** Offers neither used nor withdrawn, lapsed ones included. */
  private offersMade(epicId: string): OfferRow[] {
    return this.deps.db
      .prepare('SELECT * FROM epic_manager_offers WHERE epic_id = ? AND offered_at IS NOT NULL')
      .all(epicId) as OfferRow[];
  }

  /**
   * A worker started for the card. Upserts, so a card the manager forwarded
   * without a live offer still counts toward the retry cap.
   */
  noteWorkerStarted(cardId: string, epicId: string): void {
    this.noteActivity(epicId);
    this.holds.deleteForCard(cardId);
    this.deps.db
      .prepare(
        `INSERT INTO epic_manager_offers (card_id, epic_id, offered_at, offer_count, attempts)
         VALUES (?, ?, NULL, 0, 1)
         ON CONFLICT(card_id) DO UPDATE SET
           epic_id = excluded.epic_id,
           offered_at = NULL,
           delivered_at = NULL,
           offer_count = 0,
           attempts = epic_manager_offers.attempts + 1`,
      )
      .run(cardId, epicId);
  }

  withdrawOffer(cardId: string): void {
    withdrawEpicManagerOffer(this.deps.db, cardId);
  }

  // Decisions the manager waits on a person for

  isAwaitingDecision(cardId: string): boolean {
    return this.holds.covers(cardId);
  }

  /** The epic's open holds; empty without a live manager. */
  openHolds(epicId: string): EpicManagerHoldRow[] {
    const manager = this.currentManager(epicId);
    return manager ? this.holds.open(epicId, manager.id) : [];
  }

  /** The manager holds a card or a phase until a person decides. Null without a live manager. */
  hold(epicId: string, target: HoldTarget, question: string): EpicManagerHoldRow | null {
    const manager = this.currentManager(epicId);
    if (!manager) return null;
    const row = this.holds.put({
      epicId,
      sessionId: manager.id,
      ...target,
      question,
      now: this.now(),
    });
    this.withdrawHeldOffers(epicId);
    this.reevaluate(epicId);
    return row;
  }

  releaseHold(epicId: string, holdId: string): boolean {
    const released = this.holds.delete(holdId, epicId);
    if (released) this.reevaluate(epicId);
    return released;
  }

  /** A person's message starts a turn in this session. */
  notePersonMessage(sessionId: string): void {
    this.holds.markAnswered(sessionId, this.now());
  }

  /** Withdrawn, so a held card's offer neither counts as unused nor keeps a slot. */
  private withdrawHeldOffers(epicId: string): void {
    for (const { card_id } of this.offersMade(epicId)) {
      if (this.isAwaitingDecision(card_id)) this.withdrawOffer(card_id);
    }
  }

  private reevaluate(epicId: string): void {
    const epic = this.deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
    const projectId = epic ? this.projectIdForEpic(epic) : null;
    if (projectId) this.deps.requestReevaluation?.(projectId);
  }

  /**
   * The manager's turn ended. If it asked, what it waited on before is still
   * open, except cards it forwarded in this turn. While its question is open,
   * the cards it was offered and did not forward wait for the answer.
   */
  private settleHolds(epic: KanbanEpicRow, managerId: string): void {
    const manager = this.managerFor(epic);
    if (!manager || manager.id !== managerId) return;
    const answered = this.holds.answered(epic.id, manager.id);
    const latest = this.deps.stmts.getMessagesPageLatest.all(manager.id, 25) as MessageRow[];
    const asked = isAwaitingUserReply(latest.slice().reverse(), {
      ignoreKinds: ['forward', 'credential'],
    });
    if (!asked) {
      // The person answered: offer the cards again now, not at the next tick.
      if (answered.length) this.reevaluate(epic.id);
      if (!this.holds.open(epic.id, manager.id).some((h) => !h.card_id && !h.phase_id)) return;
    } else {
      for (const row of answered) {
        if (this.forwardedUnderHold(manager.id, row)) this.holds.delete(row.id, epic.id);
        else this.holds.reopen(row.id);
      }
      this.holds.put({ epicId: epic.id, sessionId: manager.id, now: this.now() });
    }
    const awaitingStart = this.cardsAwaitingAutoStart(manager);
    const carrying = this.wakes.get(epic.id)?.carrying;
    for (const offer of this.offersMade(epic.id)) {
      const cardId = offer.card_id;
      // A queued offer is not one the manager passed over: it has not seen it.
      if (offer.delivered_at == null && !carrying?.has(cardId)) continue;
      if (awaitingStart.has(cardId)) continue;
      if (this.cardsForwardedSince(manager.id, offer.offered_at!).has(cardId)) continue;
      this.holds.put({ epicId: epic.id, sessionId: manager.id, cardId, now: this.now() });
    }
    this.withdrawHeldOffers(epic.id);
  }

  /** Whether the manager forwarded a card the hold covers after the person spoke. */
  private forwardedUnderHold(managerId: string, row: EpicManagerHoldRow): boolean {
    if (!row.card_id && !row.phase_id) return false;
    for (const cardId of this.cardsForwardedSince(managerId, row.answered_at!)) {
      if (cardId === row.card_id) return true;
      const card = this.deps.stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
      if (row.phase_id && card?.phase_id === row.phase_id) return true;
    }
    return false;
  }

  /** Cards named by the session's forward blocks since `sinceMs`, started or not. */
  private cardsForwardedSince(sessionId: string, sinceMs: number): Set<string> {
    // Message times have whole seconds, so round down to include the same second.
    const rows = this.deps.db
      .prepare(
        `SELECT se.payload AS payload
           FROM session_events se
           JOIN messages m ON m.id = se.parent_id
          WHERE se.parent_kind = 'message'
            AND se.event_type = 'session_forward'
            AND m.session_id = ?
            AND m.role = 'assistant'
            AND m.created_at >= datetime(?, 'unixepoch')`,
      )
      .all(sessionId, Math.floor(sinceMs / 1000)) as Array<{ payload: string }>;
    const cardIds = new Set<string>();
    for (const row of rows) {
      try {
        const { cardId, refusedReason } = JSON.parse(row.payload) as {
          cardId?: unknown;
          refusedReason?: unknown;
        };
        if (typeof cardId === 'string' && cardId && !refusedReason) cardIds.add(cardId);
      } catch {
        // A clamped payload names no card.
      }
    }
    return cardIds;
  }

  // Manager session

  /** The epic's live manager session, if it has one. */
  managerFor(epic: Pick<KanbanEpicRow, 'manager_session_id' | 'board_id'>): SessionRow | null {
    return this.linkedSession(epic);
  }

  /**
   * The live manager session linked to the epic.
   * Orchestrate chats and Epic mode chats with planning off both qualify.
   */
  private linkedSession(epic: Pick<KanbanEpicRow, 'manager_session_id'>): SessionRow | null {
    return liveEpicManager(this.deps.stmts, epic);
  }

  /** The epic a manager session runs, if it is one. */
  epicForManager(sessionId: string): KanbanEpicRow | null {
    const epic = this.deps.stmts.getEpicByManagerSession.get(sessionId) as
      | KanbanEpicRow
      | undefined;
    return epic ?? null;
  }

  /**
   * The epic's manager, read fresh: the caller's epic row can be stale
   * (overlapping epic and phase ticks hold their own copies). Nothing here
   * creates a session; a person starts the manager.
   */
  private currentManager(epicId: string): SessionRow | null {
    const current = this.deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
    return current ? this.managerFor(current) : null;
  }

  hasLiveManager(epicId: string): boolean {
    return this.currentManager(epicId) !== null;
  }

  /** Live sessions linked to the epic's In Progress / Review cards. */
  private runningWorkers(epic: KanbanEpicRow): SessionRow[] {
    return listEpicWorkers(this.deps.stmts, epic).map((w) => w.session);
  }

  // Kickoff, offers, events

  /**
   * A different person explicitly kicked the epic (or one of its phases) off:
   * the manager becomes theirs, so its forwards start workers under their
   * credentials and they can open it. Workers already running keep their
   * owner. Only explicit kickoffs call this; boot restores and settings saves
   * reuse the manager as it is.
   */
  handOver(epicId: string, ownerUserId: string, notice = KICKED_OFF_BY_ANOTHER): boolean {
    const epic = this.deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
    const manager = epic ? this.managerFor(epic) : null;
    if (!epic || !manager) return false;
    const previous = manager.owner_user_id ?? null;
    if (previous === ownerUserId) return false;
    this.deps.setSessionOwner(manager.id, ownerUserId);
    try {
      this.deps.persistSystemMessage(manager.id, notice, {
        kind: 'epic_manager_handover',
        epicId,
        previousOwnerUserId: previous,
        ownerUserId,
      });
    } catch (err) {
      console.error('[epic-manager] handover notice failed:', (err as Error).message);
    }
    const row = this.deps.stmts.getSession.get(manager.id) as SessionRow | undefined;
    if (row) {
      this.deps.broadcast({
        type: 'session-updated',
        session: this.deps.enrichSession ? this.deps.enrichSession(row) : row,
      });
    }
    return true;
  }

  /**
   * Kicking off targets the epic's live manager; one that has not been
   * briefed yet gets its brief. Without a live manager this does nothing.
   */
  kickoff(_projectId: string, epic: KanbanEpicRow, _ownerUserId: string): SessionRow | null {
    const manager = this.currentManager(epic.id);
    if (!manager) return null;
    if (!this.lastActivity.has(epic.id)) this.noteActivity(epic.id);
    if (!this.hasMessages(manager.id) && !this.queued(epic.id).some((r) => r.kind === 'kickoff')) {
      this.enqueue(epic.id, { kind: 'kickoff' });
      this.schedule(epic.id, this.kickoffDelayMs);
    }
    return manager;
  }

  offerReady(args: {
    projectId: string;
    epic: KanbanEpicRow;
    phase: KanbanPhaseRow | null;
    ready: ReadyCardOffer[];
    ownerUserId: string;
  }): void {
    const { epic, ready } = args;
    const manager = this.currentManager(epic.id);
    if (!manager) return;
    // It cannot use an offer now, and one that lapses would count against the card.
    if (this.engineOut(manager)) return;
    let queuedAny = false;
    // offer_count counts offers that lapsed unanswered, the only sign the
    // manager is stuck on a card. An offer that was withdrawn (pause, hold,
    // the card moving) has offered_at cleared and does not count.
    const upsert = this.deps.db.prepare(
      `INSERT INTO epic_manager_offers (card_id, epic_id, agent_id, offered_at, offer_count)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(card_id) DO UPDATE SET
         epic_id = excluded.epic_id,
         agent_id = excluded.agent_id,
         offered_at = excluded.offered_at,
         delivered_at = NULL,
         offer_generation = epic_manager_offers.offer_generation + 1,
         offer_count = excluded.offer_count`,
    );
    for (const offer of ready) {
      // The tick filters these; one held while it was working is caught here.
      if (this.isAwaitingDecision(offer.card.id)) continue;
      const prior = this.offer(offer.card.id);
      const unused = (prior?.offer_count ?? 0) + (this.offerLapsed(prior) ? 1 : 0);
      if (unused >= EPIC_MANAGER_MAX_UNUSED_OFFERS) {
        this.reportStall(
          epic,
          manager,
          offer.card,
          'it was offered several times and never started',
        );
        continue;
      }
      upsert.run(offer.card.id, epic.id, offer.agentId, this.now(), unused);
      this.enqueue(epic.id, {
        kind: 'ready',
        cardId: offer.card.id,
        agentId: offer.agentId,
        phaseId: offer.phaseId,
      });
      queuedAny = true;
    }
    if (!queuedAny) return;
    // The first wake carries the brief; send it without batching.
    if (!this.hasMessages(manager.id)) {
      this.schedule(epic.id, 0);
    } else {
      this.schedule(epic.id, this.debounceMs);
    }
  }

  noteWorkerEvent(epicId: string, event: EpicWorkerEvent): void {
    const epic = this.deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
    if (!epic || !this.managerFor(epic)) return;
    this.enqueue(epicId, {
      kind: event.kind,
      cardId: event.cardId ?? null,
      sessionId: event.sessionId ?? null,
      phaseId: event.phaseId ?? null,
      detail: event.detail ? clip(event.detail, MAX_DETAIL_CHARS) : null,
    });
    const completion = event.kind === 'epic_complete' || event.kind === 'phase_complete';
    this.schedule(epicId, completion ? 0 : this.debounceMs);
  }

  observeCards(
    epic: KanbanEpicRow,
    cards: KanbanCardRow[],
    columnNameById: Record<string, string>,
  ): void {
    this.releaseHeldWake(epic.id, this.debounceMs);
    // The last look is persisted, so moves made while the server was down
    // still reach the manager after a restart.
    const seen = this.deps.db
      .prepare('SELECT card_id, column_name FROM epic_manager_card_columns WHERE epic_id = ?')
      .all(epic.id) as Array<{ card_id: string; column_name: string }>;
    const previous = new Map(seen.map((r) => [r.card_id, r.column_name]));
    const record = this.deps.db.prepare(
      `INSERT INTO epic_manager_card_columns (card_id, epic_id, column_name) VALUES (?, ?, ?)
       ON CONFLICT(card_id) DO UPDATE SET epic_id = excluded.epic_id, column_name = excluded.column_name`,
    );
    for (const card of cards) {
      const column = columnNameById[card.column_id] ?? '';
      const before = previous.get(card.id);
      if (before !== column) {
        record.run(card.id, epic.id, column);
        this.noteActivity(epic.id);
      }
      // A card seen for the first time only records; there is nothing to compare.
      if (before === undefined || before === column) continue;
      // Stall release is not decided here: a person's change releases a held
      // card in the write itself (trg_epic_manager_release_stall).
      if (column.trim().toLowerCase() !== 'to do') this.withdrawOffer(card.id);
      if (isColumnDone(column) && !isColumnDone(before)) {
        this.noteWorkerEvent(epic.id, { kind: 'done', cardId: card.id });
      } else if (isColumnCancelled(column) && !isColumnCancelled(before)) {
        this.noteWorkerEvent(epic.id, { kind: 'cancelled', cardId: card.id });
      } else if (column.trim().toLowerCase() === 'to do') {
        this.noteWorkerEvent(epic.id, { kind: 'requeued', cardId: card.id });
      }
    }
    this.checkInactivity(epic);
  }

  private noteActivity(epicId: string): void {
    this.lastActivity.set(epicId, this.now());
  }

  /** Periodic readiness checks are a safety net, not themselves activity. */
  private checkInactivity(epic: KanbanEpicRow): void {
    const manager = this.managerFor(epic);
    if (!manager || !epicIsRunning(this.deps.stmts, epic)) {
      this.lastActivity.delete(epic.id);
      return;
    }
    // The quiet period is not reset, so the first check after the engine works
    // again wakes the manager, which may have died on news nobody will repeat.
    if (this.engineOut(manager)) return;
    // Waiting for the manager's machine is not the manager being stuck.
    if (this.machineWaits.has(epic.id)) {
      this.noteActivity(epic.id);
      return;
    }
    // Nudging the manager cannot move work that waits on a person. Answering
    // broadcasts session_needs_input, so the quiet period restarts from there.
    if (this.waitsOnlyOnPeople(epic)) {
      this.noteActivity(epic.id);
      return;
    }
    const last = this.lastActivity.get(epic.id);
    if (last === undefined) {
      this.noteActivity(epic.id);
      return;
    }
    if (this.now() - last < EPIC_MANAGER_IDLE_MS || this.queued(epic.id).length > 0) return;
    this.enqueue(epic.id, { kind: 'inactivity' });
    this.schedule(epic.id, this.debounceMs);
  }

  private needsInput(sessionId: string): NeedsInputKind | null {
    try {
      return this.deps.sessionNeedsInput
        ? this.deps.sessionNeedsInput(sessionId)
        : computeSessionNeedsInput(this.deps.stmts, sessionId);
    } catch {
      return null;
    }
  }

  /**
   * The card was handed to a person: `reportStall` posted the notice (unused
   * offers or the retry cap), or someone put the hold label on it. The retry
   * cap alone is not this: it is reached when the last allowed worker starts.
   */
  private reportedToPerson(card: KanbanCardRow): boolean {
    return this.offer(card.id)?.stalled_at != null || hasHoldLabel(card.labels);
  }

  /**
   * True when at least one thing waits on a person and nothing else is open.
   * A live worker is judged by its own state, whatever its card's attempts or
   * labels: it waits only while it has a request open for a person, or while
   * its Finalize run is disputed and the manager has taken that to the person
   * (the manager itself waits; until then the ruling is the manager's). A card
   * with no live worker waits when it was reported to a person; otherwise an
   * In Progress or Review card is a stall. To Do cards that are not reported
   * are not runnable unless offered, and a live offer means work is open.
   */
  private waitsOnlyOnPeople(epic: KanbanEpicRow): boolean {
    const manager = this.managerFor(epic);
    if (!manager) return false;
    if (this.liveOffers(epic.id).length > 0) return false;
    const managerWaits = this.needsInput(manager.id) !== null;
    // A hold outlives a server wake, which ends the picker's own needs-input.
    let anyWaits = managerWaits || this.holds.open(epic.id, manager.id).length > 0;
    const columns = this.deps.stmts.getKanbanColumns.all(epic.board_id) as KanbanColumnRow[];
    const columnName = new Map(columns.map((c) => [c.id, c.name.trim().toLowerCase()]));
    const cards = this.deps.stmts.getKanbanCardsByEpic.all(epic.id) as KanbanCardRow[];
    for (const card of cards) {
      const column = columnName.get(card.column_id) ?? '';
      if (isColumnDone(column) || isColumnCancelled(column)) continue;
      const workerColumn = column === 'in progress' || column === 'review';
      const session =
        workerColumn && card.session_id
          ? (this.deps.stmts.getSession.get(card.session_id) as SessionRow | undefined)
          : undefined;
      if (session && !session.deleted_at && session.id !== manager.id) {
        if (this.needsInput(session.id) !== null) {
          anyWaits = true;
          continue;
        }
        const run = this.deps.stmts.getLatestFinalizeRunForSession.get(session.id) as
          | { status?: string }
          | undefined;
        if (managerWaits && run?.status === 'disputed') continue;
        return false;
      }
      if (this.reportedToPerson(card)) {
        anyWaits = true;
        continue;
      }
      if (workerColumn) return false;
    }
    return anyWaits;
  }

  /**
   * The epic stopped (paused, or the last running phase stopped). No more
   * wakes for work events, offers lapse, and the manager's pending Auto start
   * countdowns are cancelled so a paused epic starts nothing. A completion
   * notice still goes out.
   */
  pause(epicId: string): void {
    this.lastActivity.delete(epicId);
    const epic = this.deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
    const manager = epic ? this.linkedSession(epic) : null;
    if (manager) this.deps.cancelAutoStarts(manager.id);
    // Running the epic again is a person's go-ahead, so nothing stays held.
    this.holds.deleteForEpic(epicId);
    this.deps.db
      .prepare(
        'UPDATE epic_manager_offers SET offered_at = NULL, delivered_at = NULL WHERE epic_id = ?',
      )
      .run(epicId);
    // Only a completion notice outlives a pause.
    this.deps.db
      .prepare(
        `DELETE FROM epic_manager_wake_queue
          WHERE epic_id = ? AND kind NOT IN ('epic_complete', 'phase_complete')`,
      )
      .run(epicId);
    if (this.queued(epicId).length === 0) {
      this.clearWakeTimer(epicId);
      return;
    }
    this.schedule(epicId, 0);
  }

  /** A start refused for a card at the retry cap: tell the thread and the owner once. */
  noteRetryCapRefusal(epicId: string, cardId: string): void {
    const epic = this.deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
    const manager = epic ? this.managerFor(epic) : null;
    const card = this.deps.stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
    if (!epic || !manager || !card) return;
    this.reportStall(
      epic,
      manager,
      card,
      `${EPIC_MANAGER_MAX_WORKER_ATTEMPTS} workers have already tried it`,
    );
  }

  /**
   * The manager cannot move a card forward on its own. Say so in its thread
   * and notify the epic owner, once per card until the card moves.
   */
  private reportStall(
    epic: KanbanEpicRow,
    manager: SessionRow,
    card: KanbanCardRow,
    why: string,
  ): void {
    const row = this.offer(card.id);
    if (row?.stalled_at != null) return;
    const content =
      `**Epic manager needs a person.** Card \`${card.id}\` "${card.title}" is held: ${why}. ` +
      'Decide what to do with it, then move or edit the card (its column, phase, labels, title, description or priority) to hand it back. That resets its worker attempts.';
    try {
      this.deps.persistSystemMessage(manager.id, content, {
        kind: 'epic_manager_stalled',
        epicId: epic.id,
        cardId: card.id,
      });
    } catch (err) {
      // Not marked stalled, so the next tick reports it again.
      console.error('[epic-manager] stall notice failed:', (err as Error).message);
      return;
    }
    // Marked only once the thread has the notice.
    this.deps.db
      .prepare(
        `INSERT INTO epic_manager_offers (card_id, epic_id, offered_at, offer_count, stalled_at)
         VALUES (?, ?, NULL, 0, ?)
         ON CONFLICT(card_id) DO UPDATE SET offered_at = NULL, stalled_at = excluded.stalled_at`,
      )
      .run(card.id, epic.id, this.now());
    this.deps.broadcast({
      type: EPIC_MANAGER_STALLED_EVENT,
      sessionId: manager.id,
      ownerUserId: manager.owner_user_id ?? null,
      projectId: this.projectIdForEpic(epic),
      epicId: epic.id,
      epicName: epic.name,
      cardId: card.id,
      cardTitle: card.title,
      reason: why,
    });
  }

  // Broadcast tap

  /** Feed every server broadcast through here. */
  noteBroadcast(data: Record<string, unknown>): void {
    const type = data?.type;
    if (typeof type !== 'string') return;
    if (type === 'kanban_update') {
      const projectId = typeof data.projectId === 'string' ? data.projectId : '';
      if (projectId) this.deps.requestReevaluation?.(projectId);
      return;
    }
    const sessionId =
      typeof data.sessionId === 'string'
        ? data.sessionId
        : typeof data.session_id === 'string'
          ? data.session_id
          : '';
    if (!sessionId) return;
    if (!ACTIVITY_BROADCASTS.has(type) || data.snapshot === true) return;
    const managedEpic = this.epicForManager(sessionId);
    if (managedEpic) {
      if (epicIsRunning(this.deps.stmts, managedEpic)) this.noteActivity(managedEpic.id);
      if (type === 'awaiting_input') this.onManagerTurnEnded(sessionId);
      return;
    }
    const card = this.deps.stmts.getKanbanCardBySession.get(sessionId) as KanbanCardRow | undefined;
    if (!card?.epic_id) return;
    const epic = this.deps.stmts.getKanbanEpic.get(card.epic_id) as KanbanEpicRow | undefined;
    if (!epic || !this.managerFor(epic)) return;
    if (epicIsRunning(this.deps.stmts, epic)) this.noteActivity(epic.id);
    if (type === 'awaiting_input') {
      void this.checkIdleWorker(epic.id, card.id, sessionId);
      return;
    }
    let event: EpicWorkerEvent | null = null;
    if (type === 'error') {
      const detail = typeof data.error === 'string' ? data.error : null;
      event = { kind: 'error', sessionId, detail };
    } else if (type === 'finalize_run_completed') {
      const status = typeof data.status === 'string' ? data.status : '';
      const runId = typeof data.run_id === 'string' ? data.run_id : '';
      if (status === 'disputed' && data.failure_reason === 'qa_disputed') {
        const detail =
          'the worker and QA disagree on a finding, and the person was asked to decide in the worker session. There is nothing for you to rule on.';
        this.noteWorkerEvent(card.epic_id, {
          kind: 'finalize_failed',
          sessionId,
          detail,
          cardId: card.id,
        });
        return;
      }
      if (status === 'disputed' && runId) {
        event = { kind: 'review_disputed', sessionId, detail: runId };
        this.noteWorkerEvent(card.epic_id, { ...event, cardId: card.id });
        return;
      }
      if (!FINALIZE_FAILED_STATUSES.has(status)) return;
      const failureReason = typeof data.failure_reason === 'string' ? data.failure_reason : null;
      // Infra failures under the retry cap are rerun by Finalize itself; the
      // worker has nothing to do until that run ends.
      const retry = runId
        ? infraRetryDecision(this.deps.stmts, { runId, status, failureReason })
        : null;
      if (retry?.kind === 'will_retry') return;
      let reason = failureReason ?? status;
      if (retry?.kind === 'exhausted') {
        reason = `${reason} (automatic retries used up: ${retry.retriesUsed} of ${retry.cap})`;
      }
      // A review whose engine could not start on the worker's machine: the
      // fix is picking an engine there, so say that rather than a code.
      const run = runId
        ? (this.deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow | undefined)
        : undefined;
      const offer = run ? finalizeReviewEngineOffer(run.phase_detail, run.status) : null;
      if (offer) {
        reason = `${reason}: ${offer.message}${
          offer.engineChoices.length
            ? ` Engines that can start there: ${offer.engineChoices.map(engineLabel).join(', ')}. Review with another engine is offered on the failed run.`
            : ''
        }`;
      } else if (run?.phase_detail) {
        // Say why when the run recorded it, e.g. the reviewer's model was
        // unavailable (infrastructure, not the change).
        const why = describeFinalizePhaseDetail(run.phase_detail, run.status);
        if (why) reason = `${reason}: ${why}`;
      }
      if (pendingStuckReview(this.deps.stmts, sessionId)) {
        reason =
          'review kept blocking on the same file after a sweep round, and the person was asked in the worker session to ship with follow-up cards or keep fixing. Finalize waits for that choice; there is nothing for you to decide.';
      }
      event = { kind: 'finalize_failed', sessionId, detail: reason };
    } else if (type === FINALIZE_INFRA_RETRY_NOT_OPENED_EVENT) {
      const reason = typeof data.failure_reason === 'string' ? data.failure_reason : 'infra_error';
      event = {
        kind: 'finalize_failed',
        sessionId,
        detail: `${reason} (the automatic retry could not start)`,
      };
    } else if (type === SESSION_NEEDS_INPUT_EVENT) {
      if (!data.needsInput) return;
      event = { kind: 'needs_input', sessionId, detail: String(data.needsInput) };
    }
    if (!event) return;
    this.noteWorkerEvent(card.epic_id, { ...event, cardId: card.id });
  }

  /**
   * A worker's turn ended. If its branch has nothing to merge and no Finalize
   * is open, the card will never close on its own: tell the manager, once per
   * turn end. The manager decides; a worker may only be between turns.
   */
  private async checkIdleWorker(epicId: string, cardId: string, sessionId: string): Promise<void> {
    const commitsAhead = this.deps.workerCommitsAhead;
    if (!commitsAhead) return;
    // The latest message marks the turn; a repeated turn-end broadcast for
    // the same turn finds the same mark.
    const latest = this.deps.stmts.getMessagesPageLatest.all(sessionId, 1) as MessageRow[];
    const turnMark = latest[0]?.id ?? '';
    if (this.idleChecked.get(sessionId) === turnMark) return;
    this.idleChecked.set(sessionId, turnMark);
    if (this.deps.stmts.getUnfinishedFinalizeRunForSession.get(sessionId)) return;
    const worker = this.deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!worker || worker.deleted_at) return;
    let ahead: number | null;
    try {
      ahead = await commitsAhead(worker);
    } catch (err) {
      console.warn('[epic-manager] commit count failed:', (err as Error).message);
      return;
    }
    if (ahead !== 0) return;
    // Re-read after the git call: the worker may have started Finalize, a new
    // turn, or closed its card meanwhile.
    if (this.deps.isSessionBusy(sessionId)) return;
    if (this.deps.stmts.getUnfinishedFinalizeRunForSession.get(sessionId)) return;
    // Waiting on a person is not finished; the manager hears that as needs_input.
    if (this.needsInput(sessionId)) return;
    const card = this.deps.stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
    if (!card || card.session_id !== sessionId || card.epic_id !== epicId) return;
    const column = this.deps.stmts.getKanbanColumn.get(card.column_id) as
      | KanbanColumnRow
      | undefined;
    if (isColumnDone(column?.name) || isColumnCancelled(column?.name)) return;
    this.noteWorkerEvent(epicId, { kind: 'idle_no_commits', cardId, sessionId });
  }

  private onManagerTurnEnded(sessionId: string): void {
    const epic = this.epicForManager(sessionId);
    if (!epic) return;
    // Before the flush, so a wake that waited for this turn leaves held cards out.
    this.settleHolds(epic, sessionId);
    if (this.wakes.get(epic.id)?.waitingForTurn) this.schedule(epic.id, 0);
  }

  // Wakes

  private enqueue(
    epicId: string,
    item: {
      kind: WakeRow['kind'];
      cardId?: string | null;
      sessionId?: string | null;
      agentId?: string | null;
      phaseId?: string | null;
      detail?: string | null;
    },
  ): void {
    if (item.kind !== 'inactivity') this.noteActivity(epicId);
    this.deps.db
      .prepare(
        `INSERT INTO epic_manager_wake_queue
           (epic_id, kind, card_id, session_id, agent_id, phase_id, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        epicId,
        item.kind,
        item.cardId ?? null,
        item.sessionId ?? null,
        item.agentId ?? null,
        item.phaseId ?? null,
        item.detail ?? null,
        this.now(),
      );
  }

  /** The epic's queued wake items, oldest first. */
  private queued(epicId: string): WakeRow[] {
    return this.deps.db
      .prepare('SELECT * FROM epic_manager_wake_queue WHERE epic_id = ? ORDER BY id')
      .all(epicId) as WakeRow[];
  }

  private deleteQueuedThrough(epicId: string, maxId: number): void {
    this.deps.db
      .prepare('DELETE FROM epic_manager_wake_queue WHERE epic_id = ? AND id <= ?')
      .run(epicId, maxId);
  }

  private wakeFor(epicId: string): WakeTimer {
    let wake = this.wakes.get(epicId);
    if (!wake) {
      wake = {
        timer: null,
        waitingForTurn: false,
        inFlight: false,
        carrying: new Set(),
        failures: 0,
      };
      this.wakes.set(epicId, wake);
    }
    return wake;
  }

  /** Arm the flush, keeping an earlier deadline when one is already set. */
  private schedule(epicId: string, delayMs: number): void {
    const wake = this.wakeFor(epicId);
    if (wake.timer !== null) {
      if (delayMs > 0) return;
      this.clearTimer(wake.timer);
    }
    wake.timer = this.setTimer(() => {
      wake.timer = null;
      this.flush(epicId);
    }, delayMs);
  }

  private clearWakeTimer(epicId: string): void {
    const wake = this.wakes.get(epicId);
    if (wake?.timer != null) this.clearTimer(wake.timer);
    if (wake && !wake.inFlight) this.wakes.delete(epicId);
  }

  noteOffersHeld(epicId: string, detail: string | null): void {
    if (!detail) return;
    const since = this.offerHolds.get(epicId)?.since ?? this.now();
    this.offerHolds.set(epicId, { since, detail });
  }

  /** Forget everything queued for the epic (it is gone, or its manager is). */
  private discardQueued(epicId: string): void {
    this.offerHolds.delete(epicId);
    this.heldWakes.delete(epicId);
    this.lastActivity.delete(epicId);
    this.machineWaits.delete(epicId);
    this.machineWaitOwners.delete(epicId);
    this.deps.db.prepare('DELETE FROM epic_manager_wake_queue WHERE epic_id = ?').run(epicId);
    // Offers that will now never reach the manager would otherwise stay live.
    this.deps.db
      .prepare(
        'UPDATE epic_manager_offers SET offered_at = NULL WHERE epic_id = ? AND delivered_at IS NULL',
      )
      .run(epicId);
    this.clearWakeTimer(epicId);
  }

  /** After a restart: re-arm every epic that still has undelivered wake items. */
  resume(): void {
    const epics = this.deps.db
      .prepare('SELECT DISTINCT epic_id FROM epic_manager_wake_queue')
      .all() as Array<{ epic_id: string }>;
    for (const { epic_id } of epics) this.schedule(epic_id, 0);
  }

  /**
   * Send the queued wake now, or hold it until the manager's turn ends. The
   * rows sent are deleted only after delivery succeeds; a failed delivery
   * keeps them and retries with backoff, and items queued meanwhile wait for
   * the next wake.
   */
  flush(epicId: string): void {
    const wake = this.wakeFor(epicId);
    if (wake.inFlight) return;
    const epic = this.deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
    let manager = epic ? this.managerFor(epic) : null;
    if (!epic || !manager) {
      this.discardQueued(epicId);
      return;
    }
    const rows = this.queued(epicId);
    if (rows.length === 0) {
      this.clearWakeTimer(epicId);
      return;
    }
    const maxId = rows[rows.length - 1].id;
    const completion = rows.some((r) => COMPLETION_KINDS.has(r.kind));
    if (!completion && !epicIsRunning(this.deps.stmts, epic)) {
      this.discardQueued(epicId);
      return;
    }
    // Kept until the project lets work out again. A completed epic has no tick
    // left to notice that, so the wake looks again by itself.
    if (this.wakeHeld(epic)) {
      this.heldWakes.add(epicId);
      wake.waitingForTurn = false;
      this.schedule(epicId, EPIC_MANAGER_HELD_RECHECK_MS);
      return;
    }
    this.heldWakes.delete(epicId);
    if (this.deps.isSessionBusy(manager.id)) {
      wake.waitingForTurn = true;
      return;
    }
    wake.waitingForTurn = false;
    if (this.engineOut(manager)) {
      this.schedule(epicId, EPIC_MANAGER_HELD_RECHECK_MS);
      return;
    }
    // Read before a handover, whose notice would count as a message.
    const unbriefed = !this.hasMessages(manager.id);
    // The turn uses the sign-ins of the chat's owner, so the chat changes hands
    // before it, whoever started the epic.
    const runsAs = this.automaticOwner(epic);
    if (runsAs && this.handOver(epicId, runsAs, RUNS_AS_PROJECT_OWNER)) {
      manager = this.managerFor(epic) ?? manager;
    }
    const offlineMachine = this.deps.managerMachineWait?.(manager) ?? null;
    if (offlineMachine) {
      this.startMachineWait(epic, manager, offlineMachine);
      return;
    }
    this.endMachineWait(epic);
    const kickoff = rows.some((r) => r.kind === 'kickoff');
    const inactivity =
      rows.some((r) => r.kind === 'inactivity') &&
      this.now() - (this.lastActivity.get(epicId) ?? this.now()) >= EPIC_MANAGER_IDLE_MS;
    // Ready cards come from the board as they are now; ones that moved on
    // since they were offered are not news.
    const ready = new Map<string, ReadyCardOffer>();
    for (const row of rows) {
      if (row.kind !== 'ready' || !row.card_id || !this.isOffered(row.card_id)) continue;
      const card = this.deps.stmts.getKanbanCard.get(row.card_id) as KanbanCardRow | undefined;
      // A card taken off the epic after it was queued would be refused at
      // Session forward, so the manager must not be told to start it.
      if (!card || card.epic_id !== epicId) continue;
      ready.set(card.id, { card, agentId: row.agent_id ?? '', phaseId: row.phase_id });
    }
    // Every live offer this wake consumes starts its clock on delivery,
    // including ones left out because their forward is already posted.
    const consumed: Array<{ cardId: string; generation: number }> = [];
    for (const row of rows) {
      if (row.kind !== 'ready' || !row.card_id) continue;
      const offer = this.offer(row.card_id);
      if (this.offerIsLive(offer)) {
        consumed.push({ cardId: row.card_id, generation: offer!.offer_generation });
      }
    }
    // A forward already posted is still in its Auto start countdown. Listing
    // it again makes the manager emit a second card before the first starts.
    for (const cardId of this.cardsAwaitingAutoStart(manager)) ready.delete(cardId);
    const events = this.collapseEvents(
      rows
        // Worker events only; also drops queued kinds this server no longer sends.
        .filter((r) => r.kind in EVENT_RANK)
        .map((r) => ({
          kind: r.kind as EpicWorkerEventKind,
          cardId: r.card_id,
          sessionId: r.session_id,
          phaseId: r.phase_id,
          detail: r.detail,
        })),
    );
    if (!kickoff && !inactivity && ready.size === 0 && events.length === 0) {
      this.markDelivered(consumed);
      this.deleteQueuedThrough(epicId, maxId);
      this.clearWakeTimer(epicId);
      return;
    }
    const offerHold = this.offerHolds.get(epicId);
    const content = this.composeWake(epic, [...ready.values()], events, unbriefed, inactivity);
    // These cards are being put to the manager afresh; an earlier answer is spent.
    if (ready.size) this.holds.deleteAnswered(epicId);
    wake.inFlight = true;
    wake.carrying = new Set(ready.keys());
    const delivered = () => {
      this.noteActivity(epicId);
      if (this.offerHolds.get(epicId) === offerHold) this.offerHolds.delete(epicId);
      this.markDelivered(consumed);
      wake.inFlight = false;
      wake.carrying.clear();
      wake.failures = 0;
      this.deleteQueuedThrough(epicId, maxId);
      // Items queued while this wake was out go in the next one.
      if (this.queued(epicId).length > 0) this.schedule(epicId, 0);
      else this.clearWakeTimer(epicId);
    };
    const failed = (err: unknown) => {
      wake.inFlight = false;
      wake.carrying.clear();
      wake.failures += 1;
      console.error(
        `[epic-manager] wake for epic "${epic.name}" failed (attempt ${wake.failures}):`,
        err instanceof Error ? err.message : err,
      );
      if (wake.failures > EPIC_MANAGER_WAKE_MAX_RETRIES) {
        // Stay queued; the next event or manager turn end tries again.
        wake.failures = 0;
        return;
      }
      const delay = Math.min(WAKE_RETRY_BASE_MS * 2 ** (wake.failures - 1), WAKE_RETRY_MAX_MS);
      this.schedule(epicId, delay);
    };
    try {
      void Promise.resolve(
        this.deps.dispatchChat({
          type: 'chat',
          agentId: manager.agent_id,
          sessionId: manager.id,
          content,
          _epicManagerWake: true,
          _desktopTurnSource: {
            kind: 'epic-manager',
            actingForUserId: epicManagerActingFor(this.deps.stmts, epicId),
            ref: epicId,
          },
        }),
      ).then(delivered, failed);
    } catch (err) {
      failed(err);
    }
  }

  private engineOut(manager: SessionRow): boolean {
    return this.deps.managerEngineOut?.(manager) === true;
  }

  /**
   * A turn of this session found no engine to run on. When the session manages
   * an epic, its owner is notified: the epic stands still and nobody is at the
   * chat. Returns whether it does.
   */
  noteEngineOut(sessionId: string, engine: string): boolean {
    const epic = this.epicForManager(sessionId);
    const manager = epic ? this.managerFor(epic) : null;
    if (!epic || manager?.id !== sessionId) return false;
    this.deps.broadcast({
      type: EPIC_MANAGER_ENGINE_OUT_EVENT,
      sessionId,
      ownerUserId: manager.owner_user_id ?? null,
      projectId: this.projectIdForEpic(epic),
      epicId: epic.id,
      epicName: epic.name,
      engine: engineLabel(engine),
      at: this.now(),
    });
    return true;
  }

  /** The project may start automatic work again: deliver what its managers missed. */
  releaseHeldWakes(projectId: string): void {
    for (const epicId of [...this.heldWakes]) {
      const epic = this.deps.stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
      if (epic && this.projectIdForEpic(epic) === projectId) this.releaseHeldWake(epicId, 0);
    }
  }

  private releaseHeldWake(epicId: string, delayMs: number): void {
    if (!this.heldWakes.delete(epicId)) return;
    this.clearWakeTimer(epicId);
    this.schedule(epicId, delayMs);
  }

  /**
   * A wake is a turn no person asked for, so the project may refuse it. The
   * epic is not named to the checks: a wake dispatches no card, so an epic
   * whose plan nobody approved still hears from its manager.
   */
  private wakeHeld(epic: KanbanEpicRow): boolean {
    const project = this.projectForEpic(epic);
    const held = project && automaticWorkRefusal(project, 'epic', `${epic.name}: manager`);
    if (!held) return false;
    this.noteOffersHeld(epic.id, automaticWorkRefusalDetail(project, held));
    return true;
  }

  private automaticOwner(epic: KanbanEpicRow): string | null {
    const project = this.projectForEpic(epic);
    return project ? automaticWorkOwner(project) : null;
  }

  private projectForEpic(epic: KanbanEpicRow): Project | null {
    const projectId = this.projectIdForEpic(epic);
    return (projectId && this.deps.findProject?.(projectId)) || null;
  }

  /**
   * Stamp only the offers this wake carried: one withdrawn and made again
   * while the wake was in flight has a new generation and waits for its own.
   */
  private markDelivered(consumed: Array<{ cardId: string; generation: number }>): void {
    const stamp = this.deps.db.prepare(
      `UPDATE epic_manager_offers SET delivered_at = ?
        WHERE card_id = ? AND offer_generation = ?
          AND offered_at IS NOT NULL AND delivered_at IS NULL`,
    );
    for (const { cardId, generation } of consumed) stamp.run(this.now(), cardId, generation);
  }

  /** The machine the epic's manager is waiting for, or null. */
  machineWaitFor(epicId: string): string | null {
    return this.machineWaits.get(epicId) ?? null;
  }

  /** The owner of the machine `machineWaitFor` names. */
  machineWaitOwner(epicId: string): string | null {
    return this.machineWaitOwners.get(epicId) ?? null;
  }

  /** A desktop machine connected: deliver what its managers were waiting on. */
  machineConnected(): void {
    for (const epicId of this.machineWaits.keys()) this.schedule(epicId, 0);
  }

  private startMachineWait(epic: KanbanEpicRow, manager: SessionRow, machine: string): void {
    this.clearWakeTimer(epic.id);
    this.noteActivity(epic.id);
    if (this.machineWaits.get(epic.id) === machine) return;
    this.machineWaits.set(epic.id, machine);
    this.machineWaitOwners.set(epic.id, manager.owner_user_id ?? null);
    try {
      this.deps.persistSystemMessage(
        manager.id,
        `Waiting for ${machine}: this epic's manager runs there and is offline. Updates from the epic are kept and delivered together when it reconnects.`,
        { kind: 'epic_manager_waiting_for_machine', epicId: epic.id, machine },
      );
    } catch (err) {
      console.error('[epic-manager] machine wait notice failed:', (err as Error).message);
    }
    this.broadcastEpicChange(epic);
  }

  private endMachineWait(epic: KanbanEpicRow): void {
    this.machineWaitOwners.delete(epic.id);
    if (!this.machineWaits.delete(epic.id)) return;
    this.broadcastEpicChange(epic);
  }

  private broadcastEpicChange(epic: KanbanEpicRow): void {
    const projectId = this.projectIdForEpic(epic);
    if (projectId) this.deps.broadcast({ type: 'kanban_update', projectId });
  }

  /** One line per card (or phase) and kind. */
  private collapseEvents(events: EpicWorkerEvent[]): EpicWorkerEvent[] {
    const byKey = new Map<string, EpicWorkerEvent>();
    for (const event of events) {
      // Keyed by what the event is about, so two phases (or two cards)
      // finishing in one batch stay two lines.
      const subject = event.cardId
        ? `card:${event.cardId}`
        : event.sessionId
          ? `session:${event.sessionId}`
          : event.phaseId
            ? `phase:${event.phaseId}`
            : 'epic';
      byKey.set(`${subject}:${event.kind}`, event);
    }
    return [...byKey.values()].sort((a, b) => EVENT_RANK[a.kind] - EVENT_RANK[b.kind]);
  }

  private hasMessages(sessionId: string): boolean {
    const rows = this.deps.stmts.getMessagesPageLatest.all(sessionId, 1) as MessageRow[];
    return rows.length > 0;
  }

  private projectIdForEpic(epic: Pick<KanbanEpicRow, 'board_id'>): string | null {
    const board = this.deps.stmts.getKanbanBoardById?.get(epic.board_id) as
      | { project_id?: string }
      | undefined;
    return board?.project_id ?? null;
  }

  private cardLine(card: KanbanCardRow, columnName: string): string {
    const pr = card.pr_url ? ` · PR ${card.pr_url}` : '';
    return `- \`${card.id}\` [${columnName || '?'}] ${card.title}${pr}`;
  }

  /**
   * Cards whose forward is posted and not yet a worker. An epic run starts
   * the worker as soon as the turn ends; any other chat waits out Auto start.
   * The Done wake from that same turn arrives first either way. Those cards
   * stay off the ready list until that wait (plus one wake debounce) has
   * passed, so a missed start can be offered again. A card Auto start is
   * still retrying (waiting for a worker slot) stays off too; once it gives
   * up, the card is offered again.
   */
  private cardsAwaitingAutoStart(session: SessionRow): Set<string> {
    const pending = this.cardsRecentlyForwarded(session);
    for (const cardId of this.cardsWithPendingAutoStart(session.id)) pending.add(cardId);
    return pending;
  }

  /** Cards named by the chat's scheduled or retrying Auto start countdowns. */
  private cardsWithPendingAutoStart(sessionId: string): string[] {
    let rows: Array<{ card_json: string }>;
    try {
      rows = this.deps.db
        .prepare('SELECT card_json FROM orchestrate_auto_start_pending WHERE session_id = ?')
        .all(sessionId) as Array<{ card_json: string }>;
    } catch {
      // The table belongs to the Auto start store; without it nothing is pending.
      return [];
    }
    const cardIds: string[] = [];
    for (const row of rows) {
      try {
        const cardId = (JSON.parse(row.card_json) as { forward?: { cardId?: unknown } }).forward
          ?.cardId;
        if (typeof cardId === 'string' && cardId) cardIds.push(cardId);
      } catch {
        // An unreadable saved countdown names no card.
      }
    }
    return cardIds;
  }

  private cardsRecentlyForwarded(session: SessionRow): Set<string> {
    const waitMs = sessionHostsSpawnedWorkers(session) ? 0 : ORCHESTRATE_AUTO_START_MS;
    const slackSec = Math.ceil((waitMs + this.debounceMs) / 1000) + 15;
    const rows = this.deps.db
      .prepare(
        `SELECT m.id AS message_id, se.payload AS payload
         FROM session_events se
         JOIN messages m ON m.id = se.parent_id
         WHERE se.parent_kind = 'message'
           AND se.event_type = 'session_forward'
           AND m.session_id = ?
           AND m.role = 'assistant'
           AND m.created_at >= datetime('now', ?)
         ORDER BY m.rowid ASC, se.seq ASC`,
      )
      .all(session.id, `-${slackSec} seconds`) as Array<{ message_id: string; payload: string }>;
    const pending = new Set<string>();
    const seen = new Map<string, number>();
    for (const row of rows) {
      let cardId: string | undefined;
      let forwardId: string | undefined;
      let refused = false;
      try {
        const parsed = JSON.parse(row.payload) as {
          cardId?: unknown;
          forwardId?: unknown;
          refusedReason?: unknown;
        };
        refused = Boolean(parsed.refusedReason);
        if (typeof parsed.cardId === 'string' && parsed.cardId) cardId = parsed.cardId;
        if (typeof parsed.forwardId === 'string' && parsed.forwardId) forwardId = parsed.forwardId;
      } catch {
        continue;
      }
      if (!cardId || !forwardId) continue;
      const occurrenceKey = `${row.message_id}:${forwardId}`;
      const occurrence = seen.get(occurrenceKey) ?? 0;
      seen.set(occurrenceKey, occurrence + 1);
      if (refused) continue;
      const dispatchKey = sessionForwardDispatchKey({
        sessionId: session.id,
        messageId: row.message_id,
        forwardId,
        occurrence,
      });
      if (!dispatchKey || !session.owner_user_id) {
        pending.add(cardId);
        continue;
      }
      const claimed = this.deps.stmts.getSessionDispatchKey.get(
        session.owner_user_id,
        dispatchKey,
      ) as { session_id?: string | null } | undefined;
      if (!claimed?.session_id) pending.add(cardId);
    }
    return pending;
  }

  /** The first message: what the epic is and where every card stands. */
  private composeBrief(epic: KanbanEpicRow): string {
    const { stmts } = this.deps;
    const columns = stmts.getKanbanColumns.all(epic.board_id) as KanbanColumnRow[];
    const colName = new Map(columns.map((c) => [c.id, c.name]));
    const cards = stmts.getKanbanCardsByEpic.all(epic.id) as KanbanCardRow[];
    const phases = (stmts.getKanbanPhasesByEpic.all(epic.id) as KanbanPhaseRow[]) ?? [];
    const blockers =
      (stmts.getBlockersForBoard.all(epic.board_id) as Array<{
        card_id: string;
        blocked_by_card_id: string;
      }>) ?? [];
    const blockedBy = new Map<string, string[]>();
    for (const b of blockers) {
      const list = blockedBy.get(b.card_id) ?? [];
      list.push(b.blocked_by_card_id);
      blockedBy.set(b.card_id, list);
    }
    const line = (card: KanbanCardRow) => {
      const deps = blockedBy.get(card.id);
      const tail = deps?.length ? ` — blocked by ${deps.map((id) => `\`${id}\``).join(', ')}` : '';
      return `${this.cardLine(card, colName.get(card.column_id) ?? '')}${tail}`;
    };
    const out: string[] = [
      `# Epic brief: ${epic.name}`,
      '',
      `Epic \`${epic.id}\`. You are its manager thread.`,
    ];
    if (epic.description?.trim()) out.push('', '## Spec', '', epic.description.trim());
    const decisions = formatEpicSpecDecisionsForContext(loadChosenSpecItemsForEpic(stmts, epic.id));
    if (decisions) out.push('', decisions);
    out.push('', '## Phases and cards (in order)');
    for (const [index, phase] of phases.entries()) {
      const state = phase.autonomous_running ? 'running' : phase.autonomous ? 'armed' : 'not armed';
      out.push('', `### ${index + 1}. ${phase.name} (\`${phase.id}\`, ${state})`);
      const inPhase = cards.filter((c) => c.phase_id === phase.id);
      out.push(...(inPhase.length ? inPhase.map(line) : ['- (no cards)']));
    }
    const unphased = cards.filter((c) => !c.phase_id || !phases.some((p) => p.id === c.phase_id));
    if (unphased.length)
      out.push('', phases.length ? '### Not in a phase' : '', ...unphased.map(line));
    const running = this.runningWorkers(epic);
    if (running.length) {
      out.push('', '## Workers already running');
      for (const session of running) {
        const card = stmts.getKanbanCardBySession.get(session.id) as KanbanCardRow | undefined;
        const ref = formatHubChatRefToken(session.name || 'worker', 'session', session.id) ?? '';
        out.push(`- ${ref || session.id} on \`${card?.id ?? '?'}\` ${card?.title ?? ''}`.trimEnd());
      }
    }
    return out.join('\n');
  }

  private composeWake(
    epic: KanbanEpicRow,
    ready: ReadyCardOffer[],
    events: EpicWorkerEvent[],
    withBrief: boolean,
    inactivity = false,
  ): string {
    const { stmts } = this.deps;
    const out: string[] = [];
    if (withBrief) out.push(this.composeBrief(epic), '', '---', '');
    out.push(
      `## Epic manager wake-up: ${epic.name}`,
      '',
      'Sent by the server; no person wrote this turn.',
    );
    if (inactivity) {
      out.push(
        '',
        'Fallback check after 30 minutes without activity. Check the linked workers and board for missed outcomes or stalled work before deciding whether to intervene.',
      );
    }
    const hold = this.offerHolds.get(epic.id);
    if (hold) {
      out.push(
        '',
        '### Why no cards were offered for a while',
        '',
        `The server offered no cards and held your wake-ups from ${new Date(hold.since).toISOString()} until now. The reason it had: ${hold.detail} That hold is over.`,
      );
    }
    const disputes: string[] = [];
    if (events.length) {
      out.push('', '### What happened');
      for (const event of events) {
        const card = event.cardId
          ? (stmts.getKanbanCard.get(event.cardId) as KanbanCardRow | undefined)
          : undefined;
        const session = event.sessionId ?? card?.session_id ?? null;
        const who = card
          ? `\`${card.id}\` "${card.title}"`
          : event.phaseId
            ? `phase \`${event.phaseId}\``
            : 'the epic';
        const ref = session
          ? ` (worker ${formatHubChatRefToken('worker', 'session', session) ?? session})`
          : '';
        if (event.kind === 'review_disputed') {
          out.push(`- ${EVENT_LABEL[event.kind]}: ${who}${ref}`);
          disputes.push(...this.disputeLines(session, event.detail ?? null));
          continue;
        }
        const detail = event.detail ? `: ${event.detail}` : '';
        out.push(`- ${EVENT_LABEL[event.kind]}: ${who}${ref}${detail}`);
      }
      if (disputes.length) out.push('', '### Disputed reviews', '', DISPUTE_GUIDE, ...disputes);
      if (events.some((e) => e.kind === 'idle_no_commits')) out.push('', IDLE_NO_COMMITS_GUIDE);
    }
    const runsOn = epicRunTarget(epic);
    if (runsOn) {
      out.push(
        '',
        `Workers for this epic run on ${runTargetMachineLabel(runsOn)}, the starter's machine; the epic's run target decides that, not the forward card.`,
      );
      if (epic.run_target_wait) out.push('', `**Dispatch is waiting.** ${epic.run_target_wait}`);
    }
    if (ready.length) {
      out.push(
        '',
        '### Ready to start',
        '',
        'The server checked phase order, blockers, open decisions and the concurrency cap. Write each worker a self-contained brief and emit one `agenthub:forward` per card with its `cardId`.',
      );
      const phases = new Map(
        ((stmts.getKanbanPhasesByEpic.all(epic.id) as KanbanPhaseRow[]) ?? []).map((p) => [
          p.id,
          p.name,
        ]),
      );
      for (const offer of ready) {
        const card = offer.card;
        const meta = [
          offer.phaseId && phases.get(offer.phaseId)
            ? `phase "${phases.get(offer.phaseId)}"`
            : null,
          `suggested agent \`${offer.agentId}\``,
          card.priority ? `priority ${card.priority}` : null,
          card.labels ? `labels ${card.labels}` : null,
          card.card_kind === 'spike' ? 'spike (scoping session)' : null,
        ].filter(Boolean);
        out.push('', `#### \`${card.id}\` ${card.title}`, meta.join(' · '));
        if (card.description?.trim()) {
          out.push('', clip(card.description.trim(), MAX_DESCRIPTION_CHARS));
        }
      }
      out.push(
        '',
        'On start the server gives the worker the full card (title, description, priority, labels), the epic spec decisions, any session replay, support-ticket comments and image attachments. Descriptions above may be shortened; the worker still gets them whole. Your brief adds what the card cannot say on its own.',
        '',
        'Put the brief in `prompt`. Each block has this shape (a block missing `agentId` or `prompt` is shown as plain text and starts nothing):',
        '',
        '```agenthub:forward',
        JSON.stringify({
          projectId: this.projectIdForEpic(epic) ?? '<project id>',
          agentId: ready[0].agentId,
          cardId: ready[0].card.id,
          name: clip(ready[0].card.title, 120),
          prompt: '<your brief for the worker>',
        }),
        '```',
      );
    }
    if (events.some((e) => e.kind === 'epic_complete')) {
      const done = this.doneCards(epic);
      out.push(
        '',
        ...buildEpicCompleteSpecAuditSection(done),
        '',
        ...buildEpicCompleteManualTestingSection(done),
      );
    }
    if (!ready.length && !events.length) {
      out.push(
        '',
        'Nothing is ready yet. The server wakes you again when cards unblock or workers report.',
      );
    }
    return out.join('\n');
  }

  private doneCards(epic: KanbanEpicRow): KanbanCardRow[] {
    const { stmts } = this.deps;
    const columns = stmts.getKanbanColumns.all(epic.board_id) as KanbanColumnRow[];
    const colName = new Map(columns.map((c) => [c.id, c.name]));
    const cards = stmts.getKanbanCardsByEpic.all(epic.id) as KanbanCardRow[];
    return cards.filter((c) => isColumnDone(colName.get(c.column_id)));
  }

  /** One block per disputed run: the worker id, the run id, and both sides of each finding. */
  private disputeLines(workerSessionId: string | null, runId: string | null): string[] {
    if (!workerSessionId || !runId) return [];
    let findings: ReturnType<typeof readDisputedFindings> = [];
    try {
      findings = readDisputedFindings(this.deps.db, workerSessionId, runId);
    } catch (err) {
      console.error('[epic-manager] dispute read failed:', (err as Error).message);
    }
    return [
      '',
      `Worker session \`${workerSessionId}\`, Finalize run \`${runId}\`:`,
      ...(findings.length
        ? summarizeDisputesForManager(findings).map((f) => `- ${f}`)
        : ['- (the findings could not be read; open the worker session)']),
    ];
  }

  /** Drop every timer (shutdown). */
  stopAll(): void {
    for (const wake of this.wakes.values()) {
      if (wake.timer != null) this.clearTimer(wake.timer);
    }
    this.wakes.clear();
    this.lastActivity.clear();
    this.offerHolds.clear();
    this.idleChecked.clear();
  }
}

let activeManager: EpicManager | null = null;

export function setEpicManager(manager: EpicManager | null): void {
  activeManager = manager;
}

export function getEpicManager(): EpicManager | null {
  return activeManager;
}

/** Broadcast tap, deferred so the event's rows have settled. */
export function noteBroadcastForEpicManager(data: Record<string, unknown>): void {
  const manager = activeManager;
  if (!manager) return;
  queueMicrotask(() => {
    try {
      manager.noteBroadcast(data);
    } catch (err) {
      console.error('[epic-manager] broadcast tap failed:', (err as Error).message);
    }
  });
}
