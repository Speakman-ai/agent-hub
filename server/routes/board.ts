import {
  agentCallerSession,
  agentEpicDecision,
  agentEpicStartRefusal,
} from '../agent-epic-start.js';
import { epicIsRunning } from '../epic-worker-manager.js';
import { promptSender } from '../message-person.js';
import { findAgent as lookupAgent } from '../project-model.js';
import { getUserById } from '../users-store.js';
import type { EpicStartedBy } from '../../shared/utils/epicStartedBy.js';
import { EPIC_NEEDS_USER_CONFIRMATION, epicCreateRefusal } from '../epic-build-mode-guard.js';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import type { z } from 'zod';
import { resolveEffectiveEngineAndModel } from '../effective-model.js';
import { canRunEpicFromSession } from '../../shared/utils/epicPlanning.js';
import type {
  FinalizeReviewRoundRow,
  RouteDeps,
  Stmts,
  AgentLookup,
  KanbanBoardRow,
  KanbanColumnRow,
  KanbanCardRow,
  KanbanCardCommentRow,
  KanbanEpicRow,
  KanbanCardTemplateRow,
  KanbanEpicSpecItemRow,
  Project,
  KanbanPhaseRow,
  KanbanBlockerLink,
  KanbanCardBlockerRow,
  SessionRow,
  FinalizeRunRow,
  SessionReplayRow,
  SupportTicketRow,
} from '../types.js';
import { isQaAgent, QA_AGENT_CHAT_REFUSAL } from '../session-mode.js';
import {
  findCycle,
  loadBlockersForCards,
  isSystemLockedColumnName,
  isColumnNotStarted,
} from '../kanban-blockers.js';
import { blockerPlacementHazardById } from '../kanban-blocker-placement.js';
import {
  blocksPrematureDoneMove,
  PREMATURE_DONE_ERROR,
  PREMATURE_DONE_MESSAGE,
} from '../kanban-premature-done.js';
import {
  blocksDoneStateContractMove,
  DONE_STATE_CONTRACT_ERROR,
  DONE_STATE_CONTRACT_MESSAGE,
} from '../kanban-done-state-contract.js';
import { deriveCardPrefix } from '../kanban-short-id.js';
import { signalSourceOfCard, type SignalSource } from '../../shared/utils/signals.js';
import { topologicallySortPhaseIds, PhaseCycleError } from '../kanban-phase-topo-sort.js';
import {
  type CardCursor,
  clampPageLimit,
  decodeCardCursor,
  encodeCardCursor,
} from '../kanban-pagination.js';
import {
  cardSessionIdConflicts,
  collapseSessionIdList,
  isSingleSessionId,
  maybeRenameSessionForLinkedCard,
  resolveCardSessionId,
} from '../kanban-caller-session.js';
import { resolveActingUserId } from '../acting-user.js';
import { parsePrBaseBranchInput } from '../kanban-pr-base.js';
import {
  epicWorkersFollowingEpicBase,
  needsDefaultBaseForPinning,
  pinEpicWorkersToPreviousBase,
} from '../epic-base-pin.js';
import { resolveDefaultBranch } from '../git-default-branch.js';
import { isAgentHubHosted } from '../native-pr/host.js';
import { prsForEpicFeatureBranch } from '../native-pr/epic-branch-link.js';
import { loadAssignableUsers, normalizeAssignedUserId } from '../kanban-assigned-user.js';
import { normalizeTemplatePriority, templateRowToClient } from '../kanban-card-templates.js';
import { getDb } from '../db.js';
import { getEpicManager, withdrawEpicManagerOffer } from '../epic-manager.js';
import { pauseEpicDispatch } from '../epic-session-close.js';
import { readAll } from '../db-async/read-facade.js';
import {
  ensureOrchestratedEpicManager,
  handOverEpicManager,
  scheduleAutonomousPhase,
  startAutonomousPhase,
  stopAutonomousPhase,
} from '../autonomous.js';
import {
  validateKanbanAssignModel,
  validateKanbanAssignModelForEngine,
} from '../kanban-assign-model.js';
import { sanitizeOrchestrationBudgetsPartial } from '../orchestration-budgets.js';
import {
  localAutomationOwner,
  setSessionOwner,
  resolveOwnerUserId,
  userOwnsSession,
} from '../session-ownership.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { setEpicSessionPlanning } from '../epic-session-planning.js';
import {
  clearEpicPlanApproval,
  epicStartsOnBoard,
  isPersonStart,
  recordEpicStart,
  type AgentEpicStarter,
  type EpicStartRow,
} from '../epic-plan-approval.js';
import { enrichSessionForClient } from '../session-checkpoint-rewind.js';
import {
  broadcastSessionAcceptanceCases,
  cardAcceptanceCaseState,
  loadAcceptanceCaseSummaries,
} from '../card-acceptance-cases.js';
import {
  acceptanceCaseSummary,
  type CardAcceptanceCaseSummary,
} from '../../shared/utils/acceptanceCases.js';
import { recomputeEpicManagerState, recomputeSessionState } from '../session-state.js';
import { requestReleaseGateSweep } from '../deploy/release-gate-ticker.js';
import {
  epicsWithComputedState,
  recomputeEpicState,
  recomputeEpicStatesForBoard,
} from '../epic-state.js';
import { normalizeKanbanTitle } from '../kanban-title.js';
import { disableAutonomousForEmptyEpic } from '../kanban-epic-autonomous-empty.js';
import { markSessionFinalizeAutomation } from '../session-ship.js';
import {
  canReadReporterEmail,
  linkedSupportTicketMetadata,
  serializeSupportTicketForBroadcast,
  type LinkedSupportTicketMetadata,
} from '../support-ticket-serialization.js';
import {
  countUnreadSupportTickets,
  markSupportTicketsFixedPendingReleaseForCard,
} from '../support-tickets-store.js';
import { assignKanbanCard } from '../kanban-assign.js';
import { completeSpikeCardForSpecItem, normalizeSpecItemStatus } from '../epic-spec.js';
import { buildDecideForMeSessionContext, pickDefaultDecideAgent } from '../spec-decide-for-me.js';
import { buildNoteScopingKickoff } from '../note-scoping.js';
import { parseSourceMeta, serializeSourceMeta } from '../source-provenance.js';
import { releaseIssueFixClaimsForCard } from '../logs/log-issues-store.js';
import { isAgentCredentialRequest, type AuthenticatedRequest } from '../auth.js';
import {
  CreateCardRequestSchema,
  UpdateCardRequestSchema,
  MoveCardRequestSchema,
  AssignCardRequestSchema,
  CreateCommentRequestSchema,
  AddBlockerRequestSchema,
  CreateColumnRequestSchema,
  UpdateColumnRequestSchema,
  ReorderColumnsRequestSchema,
  CreateEpicRequestSchema,
  UpdateEpicRequestSchema,
  LinkEpicRequestSchema,
  CreatePhaseRequestSchema,
  UpdatePhaseRequestSchema,
  ReorderPhasesRequestSchema,
  CreateSpecItemRequestSchema,
  UpdateSpecItemRequestSchema,
  DecideForMeRequestSchema,
  EpicSessionPlanningRequestSchema,
  ScopeEpicRequestSchema,
  ScopeFromNotesRequestSchema,
  CreateCardTemplateRequestSchema,
  UpdateCardTemplateRequestSchema,
  ReviewActivityQuerySchema,
} from './board.openapi.js';

/**
 * Validate `req.body` against a Zod schema. On failure, writes a 400 with
 * `{error, details}` and returns `undefined`; the handler must `return`
 * immediately. On success, returns the parsed data (typed).
 *
 * The error message is taken from the first Zod issue so terse one-line
 * errors like "title is required" (carried over from the pre-Zod hand-rolled
 * checks) keep their shape. The full issue list is exposed under `details`
 * for clients that want to surface per-field validation.
 */
function parseBody<T extends z.ZodTypeAny>(
  schema: T,
  req: Request,
  res: Response,
): z.infer<T> | undefined {
  const result = schema.safeParse(req.body);
  if (!result.success) {
    const first = result.error.issues[0];
    res.status(400).json({
      error: first?.message ?? 'Validation failed',
      details: result.error.issues.map((i) => ({ path: i.path, message: i.message })),
    });
    return undefined;
  }
  return result.data;
}

function resolveTemplateEpicId(
  stmts: Stmts,
  boardId: string,
  epicId: string | null | undefined,
): string | null | 'invalid' {
  if (epicId === undefined || epicId === null || String(epicId).trim() === '') return null;
  const epic = stmts.getKanbanEpic.get(String(epicId).trim()) as KanbanEpicRow | undefined;
  if (!epic || epic.board_id !== boardId) return 'invalid';
  return epic.id;
}

function collectAvailableCardLabels(cards: Pick<KanbanCardRow, 'labels'>[]): string[] {
  const labels = new Set<string>();
  for (const card of cards) {
    for (const raw of String(card.labels || '').split(',')) {
      const label = raw.trim();
      if (label) labels.add(label);
    }
  }
  return [...labels].sort((a, b) => a.localeCompare(b));
}

/**
 * Resolve the board's distinct label facet list from its precomputed cache.
 *
 * The cache lives on kanban_boards (label_facets JSON + label_facets_dirty). A
 * trigger flips the dirty flag on any card write, so:
 *  - clean board  → one PK lookup, parse cached JSON. O(1), no card scan.
 *  - dirty board  → recompute the DISTINCT label set once (the only card-scanning
 *    step, bounded to just-after-a-write), cache it, clear the flag.
 *
 * This keeps the hot board-read path independent of card count while staying
 * correct: labels a card no longer carries disappear on the next recompute.
 */
function resolveBoardLabelFacets(stmts: Stmts, boardId: string): string[] {
  const row = stmts.getBoardLabelFacets.get(boardId) as
    | { label_facets: string | null; label_facets_dirty: number }
    | undefined;
  if (row && row.label_facets_dirty === 0 && row.label_facets != null) {
    try {
      const parsed = JSON.parse(row.label_facets);
      if (Array.isArray(parsed)) return parsed as string[];
    } catch {
      // Corrupt cache — fall through and recompute.
    }
  }
  const labelRows = stmts.getDistinctCardLabelsByBoard.all(boardId) as Pick<
    KanbanCardRow,
    'labels'
  >[];
  const facets = collectAvailableCardLabels(labelRows);
  stmts.setBoardLabelFacets.run(JSON.stringify(facets), boardId);
  return facets;
}

function defaultPhaseAutonomousModel(): string | null {
  // A phase must never capture the host-wide legacy model. When no per-user
  // agent model was supplied, autonomous dispatch resolves the model for the
  // session owner at spawn time instead.
  return null;
}

/**
 * Index of the phase an epic is currently on: the last phase (by position) that
 * has started, i.e. is running autonomously or holds a card that has left the
 * backlog (in flight, Done, or Cancelled). 0 when nothing has started yet.
 * Phases before this index are past: the sequential runner already moved on, so
 * a live card landing in one makes `findIncompletePredecessor` halt every later
 * phase, and nothing restarts the past phase. That stalls the epic.
 */
function currentPhaseIndex(stmts: Stmts, boardId: string, phases: KanbanPhaseRow[]): number {
  const columns = stmts.getKanbanColumns.all(boardId) as KanbanColumnRow[];
  const names = new Map(columns.map((c) => [c.id, c.name]));
  let current = 0;
  phases.forEach((phase, index) => {
    if (phase.autonomous_running) {
      current = index;
      return;
    }
    const cards = stmts.getKanbanCardsByPhase.all(phase.id) as KanbanCardRow[];
    if (cards.some((c) => !isColumnNotStarted(names.get(c.column_id)))) current = index;
  });
  return current;
}

/**
 * Redirect a requested phase to the epic's current phase when it is a past
 * phase. Returns the requested id unchanged when it is current or upcoming.
 */
function clampPhaseToCurrent(stmts: Stmts, boardId: string, phase: KanbanPhaseRow): string {
  const phases = stmts.getKanbanPhasesByEpic.all(phase.epic_id) as KanbanPhaseRow[];
  const index = phases.findIndex((p) => p.id === phase.id);
  const current = currentPhaseIndex(stmts, boardId, phases);
  return index >= 0 && index < current ? phases[current].id : phase.id;
}

/**
 * Resolve the phase a card should join when it's linked to an epic but no phase
 * was supplied. Scoping requires every epic-linked ticket to live in a phase:
 * an unphased epic card is invisible in the phase flowchart (grouped by
 * `phase_id`) and the autonomous phase runner (which dispatches by `phase_id`)
 * never picks it up. Returns the epic's current phase (never a past one, see
 * `currentPhaseIndex`), materializing a default phase when the epic has none so
 * we never leave an epic phase-less.
 */
function resolvePhaseForEpicLink(stmts: Stmts, boardId: string, epicId: string): string {
  const phases = stmts.getKanbanPhasesByEpic.all(epicId) as KanbanPhaseRow[];
  if (phases.length > 0) {
    const ordered = [...phases].sort((a, b) => a.position - b.position);
    return ordered[currentPhaseIndex(stmts, boardId, ordered)].id;
  }
  // No phases yet — create the default one the scoping contract mandates
  // ("never leave an epic with zero phases") and drop the ticket into it.
  const id = uuidv4();
  stmts.createKanbanPhase.run(id, epicId, boardId, 'Phase 1', null, 0);
  const defaultPhaseModel = defaultPhaseAutonomousModel();
  if (defaultPhaseModel) {
    const created = stmts.getKanbanPhase.get(id) as KanbanPhaseRow;
    stmts.updateKanbanPhase.run(
      created.name,
      created.description,
      created.autonomous,
      created.autonomous_interval,
      created.autonomous_max_concurrent,
      defaultPhaseModel,
      created.autonomous_send_it ?? 1,
      id,
    );
  }
  return id;
}

/**
 * Put a card the server files itself on an epic, in the epic's current phase.
 * Use this instead of `updateKanbanCardEpic`, which leaves the card unphased.
 */
export function linkCardToEpic(
  stmts: Stmts,
  args: { cardId: string; boardId: string; epicId: string },
): void {
  // Resolved before linking so the card cannot influence its own phase.
  const phaseId = resolvePhaseForEpicLink(stmts, args.boardId, args.epicId);
  stmts.updateKanbanCardEpic.run(args.epicId, args.cardId);
  stmts.updateKanbanCardPhase.run(phaseId, args.cardId);
  recomputeEpicState(stmts, args.epicId);
}

/**
 * The epic a scoping-mode caller session is linked to, when that epic lives on
 * `boardId`. Null for any other session, a session with no linked epic, or an
 * epic on another board.
 */
function filesTicketsForOthers(stmts: Stmts, sessionId: string | null | undefined): boolean {
  if (!sessionId) return false;
  try {
    return canRunEpicFromSession(stmts.getSession.get(sessionId) as SessionRow | undefined);
  } catch {
    return false;
  }
}

function scopingSessionEpicOnBoard(
  stmts: Stmts,
  callerSessionId: string | null,
  boardId: string,
): string | null {
  if (!callerSessionId) return null;
  const session = stmts.getSession.get(callerSessionId) as SessionRow | undefined;
  if (!session || session.session_mode !== 'scoping' || !session.linked_epic_id) return null;
  const epic = stmts.getKanbanEpic.get(session.linked_epic_id) as KanbanEpicRow | undefined;
  return epic && epic.board_id === boardId ? epic.id : null;
}

function defaultPhaseAutonomousModelForAgent(
  cfg: RouteDeps['config'],
  agentLookup: AgentLookup | null,
  ownerUserId: string | null,
): string | null {
  if (!agentLookup) return null;
  const agent = agentLookup.agent;
  const resolved = resolveEffectiveEngineAndModel(cfg, {
    agentId: agent.id,
    agentEngine: agent.engine || 'claude-code',
    agentModel: agent.model ?? null,
    ownerUserId,
  });
  const model = typeof resolved.model === 'string' ? resolved.model.trim() : '';
  if (!model) return null;
  const allowed = cfg.engineValidModels?.[resolved.engine] || [];
  return allowed.includes(model) ? model : null;
}

interface BoardData {
  board: KanbanBoardRow;
  columns: KanbanColumnRow[];
  cards: KanbanCardRow[];
  epics: KanbanEpicRow[];
  phases: KanbanPhaseRow[];
  specItems: KanbanEpicSpecItemRow[];
}

interface LinkedSupportTicketRow extends SupportTicketRow {
  card_id: string;
}

export interface SerializedKanbanCard
  extends Omit<KanbanCardRow, 'source_meta'>, CardAcceptanceCaseSummary {
  support_ticket_id: string | null;
  customer_report_id: string | null;
  linked_support_ticket: LinkedSupportTicketMetadata | null;
  /** Capture-provenance deep-link blob, parsed from the row's JSON TEXT. */
  source_meta: Record<string, unknown> | null;
  /** The production signal source the Hub filed the card from. */
  signal_source: SignalSource | null;
}

/** A card row enriched with its blocker relationships. */
interface EnrichedCard extends SerializedKanbanCard {
  blockers: KanbanBlockerLink[];
  blocks: KanbanBlockerLink[];
  /**
   * Latest Finalize Code Changes run for `session_id`, or `null` if the
   * card has no session or the session has never triggered Finalize.
   *
   * Folded into the board payload so the per-card status badge in the
   * client can render without a separate GET per card. The shape mirrors
   * `FinalizeRunRow` 1:1; the client reads it as `initialRun` for the
   * `useFinalizeRun` hook which then live-updates via WebSocket events.
   */
  finalize_run: FinalizeRunRow | null;
}

/**
 * Resolve the latest finalize run for every session referenced by cards
 * on a board, keyed by `session_id`. Returns an empty map when no card
 * has a session_id or no session has finalize history. Cheap — one
 * indexed window-function query per board fetch.
 */
function loadFinalizeRunsForCards(
  stmts: Stmts,
  cards: Pick<KanbanCardRow, 'session_id'>[],
): Map<string, FinalizeRunRow> {
  const out = new Map<string, FinalizeRunRow>();
  // Scope the latest-run lookup to just the sessions on the cards being enriched
  // (the page), not every session on the board — O(page), not O(board cards).
  const sessionIds = [...new Set(cards.map((c) => c.session_id).filter(Boolean) as string[])];
  if (sessionIds.length === 0) return out;
  const rows = stmts.listLatestFinalizeRunsForSessionIds.all(
    JSON.stringify(sessionIds),
  ) as FinalizeRunRow[];
  for (const row of rows) {
    if (row.session_id) out.set(row.session_id, row);
  }
  return out;
}

/**
 * Attach the blocker graph (`blockers` / `blocks`) and the latest finalize run
 * to a set of card rows. Both lookups are board-scoped batched queries — one
 * for the blocker edges, one for the latest finalize run per session — so this
 * is cheap to call once per request whether it enriches the whole board or a
 * single paginated column slice.
 */
function loadLinkedSupportTicketsForCards(
  req: Request,
  stmts: Stmts,
  cards: Pick<KanbanCardRow, 'id'>[],
): Map<string, LinkedSupportTicketMetadata> {
  const out = new Map<string, LinkedSupportTicketMetadata>();
  if (cards.length === 0) return out;
  // Scope the linked-ticket lookup to exactly the cards being serialized (the
  // page, or a single card on a mutation), not every card on the board — the old
  // board-wide UNION made even one-card serialization O(board size).
  const statement = (
    stmts as Stmts & {
      getLinkedSupportTicketsForCardIds?: {
        all?: (idsJson: string, idsJson2: string) => unknown[];
      };
    }
  ).getLinkedSupportTicketsForCardIds;
  if (!statement?.all) return out;
  const idsJson = JSON.stringify(cards.map((c) => c.id));
  const rows = statement.all(idsJson, idsJson) as LinkedSupportTicketRow[];
  const canRead = canReadReporterEmail(req);
  for (const row of rows) {
    if (!out.has(row.card_id)) {
      out.set(row.card_id, linkedSupportTicketMetadata(row, { canReadReporterEmail: canRead }));
    }
  }
  return out;
}

export function serializeCardsForRequest(
  req: Request,
  stmts: Stmts,
  boardId: string,
  cards: KanbanCardRow[],
): SerializedKanbanCard[] {
  const linkedByCardId = loadLinkedSupportTicketsForCards(req, stmts, cards);
  const caseSummaries = loadAcceptanceCaseSummaries(
    stmts,
    cards.map((c) => c.id),
  );
  return cards.map((card) => {
    const linked = linkedByCardId.get(card.id) ?? null;
    const linkedId = linked?.id ?? null;
    const sourceMeta = parseSourceMeta(card.source_meta);
    return {
      ...card,
      support_ticket_id: card.support_ticket_id ?? linkedId,
      customer_report_id: card.customer_report_id ?? card.support_ticket_id ?? linkedId,
      linked_support_ticket: linked,
      source_type: card.source_type ?? null,
      source_id: card.source_id ?? null,
      source_meta: sourceMeta,
      signal_source: signalSourceOfCard(card.source_type, sourceMeta),
      ...(caseSummaries.get(card.id) ?? {
        ...acceptanceCaseSummary(null),
        acceptance_case_waiting: false,
      }),
    };
  });
}

export function serializeCardForRequest(
  req: Request,
  stmts: Stmts,
  boardId: string,
  card: KanbanCardRow,
): SerializedKanbanCard {
  return serializeCardsForRequest(req, stmts, boardId, [card])[0];
}

function enrichCards(
  req: Request,
  stmts: Stmts,
  boardId: string,
  cards: KanbanCardRow[],
): EnrichedCard[] {
  // Scope blocker enrichment to the cards being serialized (the page), matching
  // the support-ticket and finalize lookups — no board-wide blocker load.
  const index = loadBlockersForCards(stmts, cards);
  const finalizeRuns = loadFinalizeRunsForCards(stmts, cards);
  return serializeCardsForRequest(req, stmts, boardId, cards).map((c) => ({
    ...c,
    blockers: index.blockersByCard.get(c.id) ?? [],
    blocks: index.blocksByCard.get(c.id) ?? [],
    finalize_run: c.session_id ? (finalizeRuns.get(c.session_id) ?? null) : null,
  }));
}

/**
 * Fetch one keyset page of a column's cards ordered by `(position, id)`.
 *
 * Asks the DB for `limit + 1` rows: if the extra row comes back there's a next
 * page, and `nextCursor` encodes the last returned (in-page) card so the
 * caller can resume strictly after it. Returns `nextCursor: null` on the final
 * page. Pass `cursor = null` for the first page.
 */
function fetchColumnCardPage(
  stmts: Stmts,
  columnId: string,
  limit: number,
  cursor: CardCursor | null,
): { cards: KanbanCardRow[]; nextCursor: string | null } {
  const fetchN = limit + 1;
  const rows = (
    cursor
      ? stmts.getKanbanCardsByColumnPageAfter.all(
          columnId,
          cursor.position,
          cursor.position,
          cursor.id,
          fetchN,
        )
      : stmts.getKanbanCardsByColumnPageFirst.all(columnId, fetchN)
  ) as KanbanCardRow[];

  if (rows.length > limit) {
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { cards: page, nextCursor: encodeCardCursor({ position: last.position, id: last.id }) };
  }
  return { cards: rows, nextCursor: null };
}

/** Per-column total card count, keyed by column id. Used for the board `counts` map. */
function loadColumnCounts(columns: KanbanColumnRow[]): Record<string, number> {
  // card_count is a trigger-maintained running total on each column row, so this
  // reads it straight off the already-loaded columns — no per-column COUNT scan.
  const counts: Record<string, number> = {};
  for (const col of columns) {
    counts[col.id] = col.card_count ?? 0;
  }
  return counts;
}

/**
 * Per-column card count derived by tallying an already-materialized card set,
 * keyed by column id (every column initialized to 0 so empty columns appear).
 *
 * Used on the `?limit=all` full-board path INSTEAD of {@link loadColumnCounts}.
 * There the card list is read through the async reader pool, so an `await` sits
 * between reading the columns (which carry the trigger-maintained `card_count`)
 * and reading the cards. A concurrent insert during that await would leave the
 * column's `card_count` and the returned `cards` describing different snapshots
 * — a torn board where `counts` disagrees with `cards`. Counting the cards we
 * actually return makes `counts` agree with `cards` by construction, regardless
 * of what committed during the await.
 */
function countCardsByColumn(
  cards: Pick<KanbanCardRow, 'column_id'>[],
  columns: KanbanColumnRow[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const col of columns) counts[col.id] = 0;
  for (const card of cards) {
    counts[card.column_id] = (counts[card.column_id] ?? 0) + 1;
  }
  return counts;
}

function loadRequestAssignableUsers(req: Request): ReturnType<typeof loadAssignableUsers> {
  return loadAssignableUsers((req as AuthenticatedRequest).authOrgId);
}

function normalizeAssignedUserForCreate(
  req: Request,
  assignedUserId: string | null | undefined,
  sessionId?: string | null,
): string | null | 'invalid' {
  const assignableUsers = loadRequestAssignableUsers(req);

  // An explicit, non-empty lead choice always wins (and is validated against
  // the org's assignable users).
  if (assignedUserId != null && String(assignedUserId).trim() !== '') {
    return normalizeAssignedUserId(assignedUserId, assignableUsers);
  }

  // No lead was chosen (omitted, null, or empty string). Default the lead to
  // the acting user so "anything created under my profile" gets me as lead —
  // for cards I create in the UI (the modal sends an explicit null when no
  // lead is picked) and for cards / epics an agent creates on my behalf.
  const actingUserId = resolveActingUserId(req, sessionId ?? undefined);
  if (!actingUserId) return null;
  const normalizedActing = normalizeAssignedUserId(actingUserId, assignableUsers);
  return normalizedActing === 'invalid' ? null : normalizedActing;
}

/**
 * Normalize an incoming `assignee` value so the column always stores the
 * agent's **display name** (`agent.name`), never its id slug.
 *
 * Background: the `assignee` column is free-text. Both legitimate
 * auto-assign paths write `agent.name` ("Hub Lead Dev"):
 *
 *   - `POST /board/cards/:cardId/assign` (this file)
 *   - `runAutonomousLoop` (server/autonomous.ts)
 *
 * But the create/update endpoints used to accept whatever string the
 * caller sent. Agents using `scripts/board.sh create` often pasted their
 * own id slug ("agent-hub") into `assignee`, which (a) reads inconsistent
 * in the UI and (b) reserves the card out of the autonomous-dispatch
 * pool because the loop filters on `assignee IS NULL OR assignee = ''`.
 *
 * Behavior:
 *   - `null` / `undefined` / empty / whitespace → `null` (auto-clear).
 *   - Value matches a known `agent.id` → returns that agent's `name`.
 *   - Anything else (human name, "system", an unknown agent's display
 *     name) → passes through trimmed, unchanged. We do not 400 on
 *     unknown strings because the column historically held human-typed
 *     values too; only the id-as-display-name shape is wrong.
 */
function normalizeAssignee(
  raw: string | null | undefined,
  findAgent: (agentId: string) => AgentLookup | null,
): string | null {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const found = findAgent(trimmed);
  if (found) return found.agent.name;
  return trimmed;
}

/**
 * Server-only event for the notification fan-out: a person became a card's
 * lead user. Self-assignment notifies no one.
 */
function broadcastCardAssigned(
  broadcast: (data: Record<string, unknown>) => void,
  req: Request,
  args: {
    projectId: string;
    cardId: string;
    cardTitle: string;
    assignedUserId: string | null;
    sessionId?: string | null;
  },
): void {
  if (!args.assignedUserId) return;
  // An agent acting for its session owner counts as that owner.
  const actor = resolveActingUserId(req, args.sessionId ?? undefined);
  if (actor && actor === args.assignedUserId) return;
  broadcast({
    type: 'card_assigned',
    assignmentId: uuidv4(),
    projectId: args.projectId,
    cardId: args.cardId,
    cardTitle: args.cardTitle,
    assignedUserId: args.assignedUserId,
    assignedByName: (req as AuthenticatedRequest).authUser ?? null,
    suppressWebSocket: true,
  });
}

function findTodoColumnId(stmts: Stmts, boardId: string): string | null {
  const cols = stmts.getKanbanColumns.all(boardId) as KanbanColumnRow[];
  const todo = cols.find((c) => c.name.toLowerCase() === 'to do');
  return todo?.id ?? cols[0]?.id ?? null;
}

/** Create a spike kanban card linked to a spec item (planning ticket). */
function createSpikeCardForSpecItem(
  stmts: Stmts,
  args: {
    boardId: string;
    epicId: string;
    phaseId?: string | null;
    specItem: KanbanEpicSpecItemRow;
  },
): KanbanCardRow | null {
  const columnId = findTodoColumnId(stmts, args.boardId);
  if (!columnId) return null;
  const existingCards = stmts.getKanbanCardsByColumn.all(columnId) as KanbanCardRow[];
  const maxPos =
    existingCards.length > 0 ? Math.max(...existingCards.map((c) => c.position)) + 1 : 0;
  const cardId = uuidv4();
  const title = `Spike: ${args.specItem.title}`;
  stmts.createKanbanCard.run(
    cardId,
    columnId,
    args.boardId,
    title,
    `Research and lock spec decision **${args.specItem.tag}: ${args.specItem.title}** (\`${args.specItem.id}\`).`,
    'medium',
    null,
    null,
    null,
    null,
    'system',
    null,
    maxPos,
  );
  stmts.setKanbanCardKind.run('spike', cardId);
  stmts.updateKanbanCardEpic.run(args.epicId, cardId);
  if (args.phaseId) {
    stmts.updateKanbanCardPhase.run(args.phaseId, cardId);
  }
  recomputeEpicState(stmts, args.epicId);
  stmts.setKanbanSpecItemSpikeCard.run(cardId, args.specItem.id);
  return (stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined) ?? null;
}

export function getOrCreateBoard(
  stmts: Stmts,
  projectId: string,
  opts: { includeCards?: boolean } = {},
): BoardData {
  // The paginated (?limit) GET /board path fetches cards per-column instead, so
  // it opts out of the full-board card load (getKanbanCards.all) that would
  // otherwise materialize every row on the board. Defaults to true so every
  // existing caller is unaffected.
  const includeCards = opts.includeCards !== false;
  let board = stmts.getKanbanBoard.get(projectId) as KanbanBoardRow | undefined;
  if (board) {
    return {
      board,
      columns: stmts.getKanbanColumns.all(board.id) as KanbanColumnRow[],
      cards: includeCards ? (stmts.getKanbanCards.all(board.id) as KanbanCardRow[]) : [],
      epics: boardEpicRows(stmts, board.id),
      phases: stmts.getKanbanPhases.all(board.id) as KanbanPhaseRow[],
      specItems: stmts.getKanbanSpecItems.all(board.id) as KanbanEpicSpecItemRow[],
    };
  }
  const boardId = uuidv4();
  // Freeze the card-id prefix at creation from the immutable project slug, so a
  // later project rename never rewrites existing card ids (e.g. AH-123 stays
  // AH-123 forever, even if the project is renamed).
  stmts.createKanbanBoard.run(boardId, projectId, 'Board', deriveCardPrefix(projectId));
  const defaultColumns = [
    { name: 'To Do', color: '#3B82F6' },
    { name: 'In Progress', color: '#F59E0B' },
    { name: 'Done', color: '#10B981' },
  ];
  for (let i = 0; i < defaultColumns.length; i++) {
    stmts.createKanbanColumn.run(
      uuidv4(),
      boardId,
      defaultColumns[i].name,
      i,
      defaultColumns[i].color,
    );
  }
  board = stmts.getKanbanBoardById.get(boardId) as KanbanBoardRow | undefined;
  return {
    board: board!,
    columns: stmts.getKanbanColumns.all(boardId) as KanbanColumnRow[],
    cards: [],
    epics: [],
    phases: [],
    specItems: [],
  };
}

function epicStarter(start: EpicStartRow): EpicStartedBy {
  const found = start.agent_id ? lookupAgent(start.agent_id) : null;
  return {
    agent: start.agent_started ? { id: start.agent_id, name: found?.agent.name ?? null } : null,
    person: start.approved_by
      ? { id: start.approved_by, name: getUserById(start.approved_by)?.username ?? null }
      : null,
  };
}

/** The refusal of an epic start; 202 while a person is asked to allow it. */
function sendEpicStartRefusal(
  res: Response,
  refusal: { status: number; error: string; code?: string; approvalId?: string },
): Response {
  const { status, error, code, approvalId } = refusal;
  if (approvalId) {
    return res
      .status(status)
      .json({ status: 'waiting_for_approval', message: error, code, approvalId });
  }
  return res.status(status).json({ error, ...(code ? { code } : {}) });
}

/**
 * The board's epics, each marked with the machine its manager is waiting for
 * when that manager runs on an offline machine, and on a project created with
 * the self-running option with who started it.
 */
export function boardEpicRows(stmts: Stmts, boardId: string): KanbanEpicRow[] {
  const manager = getEpicManager();
  const starts = new Map(epicStartsOnBoard(boardId).map((s) => [s.epic_id, epicStarter(s)]));
  return (stmts.getKanbanEpics.all(boardId) as KanbanEpicRow[]).map((row) => {
    const start = starts.get(row.id);
    const epic = start ? { ...row, started_by: start } : row;
    const machine = manager?.machineWaitFor(epic.id) ?? null;
    return machine
      ? {
          ...epic,
          manager_waiting_for_machine: machine,
          manager_waiting_for_machine_user_id: manager?.machineWaitOwner(epic.id) ?? null,
        }
      : epic;
  });
}

/**
 * Read the structural board data (columns, epics, phases, spec items) for an
 * existing board. All four reads run in one synchronous tick with no `await`
 * between them, so — per the async-boundary guarantee — they observe a single
 * consistent snapshot: no concurrent write can interleave between them. Used by
 * the `?limit=all` path to re-read structure AFTER the offloaded card read so
 * the returned cards can be reconciled against a snapshot they share.
 */
function readBoardStructureSync(
  stmts: Stmts,
  boardId: string,
): {
  columns: KanbanColumnRow[];
  epics: KanbanEpicRow[];
  phases: KanbanPhaseRow[];
  specItems: KanbanEpicSpecItemRow[];
} {
  return {
    columns: stmts.getKanbanColumns.all(boardId) as KanbanColumnRow[],
    epics: boardEpicRows(stmts, boardId),
    phases: stmts.getKanbanPhases.all(boardId) as KanbanPhaseRow[],
    specItems: stmts.getKanbanSpecItems.all(boardId) as KanbanEpicSpecItemRow[],
  };
}

export default function createBoardRoutes(deps: RouteDeps): Router {
  const {
    findProject,
    findAgent,
    broadcast,
    stmts,
    handleChat,
    lastDispatchedReviewId,
    scheduleAutonomousEpic,
    autonomousCrons,
    runAutonomousLoop,
    config,
    nativePr,
  } = deps;

  const router = Router();

  /** The agent behind a start on a project created with the self-running option, else null. */
  function agentStartOf(req: Request, project: Project): AgentEpicStarter | null {
    if (!project.autonomy || isPersonStart(req)) return null;
    const sessionId = agentCallerSession(req);
    const session = sessionId
      ? (stmts.getSession.get(sessionId) as SessionRow | undefined)
      : undefined;
    return { sessionId, agentId: session?.agent_id ?? null };
  }

  /** The epic of a phase on this project's board. */
  function epicOfPhase(projectId: string, phaseId: string): KanbanEpicRow | null {
    const phase = stmts.getKanbanPhase.get(phaseId) as KanbanPhaseRow | undefined;
    if (!phase || phase.board_id !== getOrCreateBoard(stmts, projectId).board.id) return null;
    return (stmts.getKanbanEpic.get(phase.epic_id) as KanbanEpicRow | undefined) ?? null;
  }

  // GET /board returns the board state plus a `counts` map giving the total
  // card count per column.
  //
  // Payload shape (bounded by default so the response never serializes the
  // whole board on the main thread):
  //   - `counts` (always present): `{ [columnId]: total }`. Additive — clients
  //     that ignore it keep working.
  //   - Default / `?limit=N`: `cards` carries only the first page per column
  //     (ordered by position, id) — `DEFAULT_CARD_PAGE_SIZE` when `limit` is
  //     omitted, else `N` (clamped to `MAX_CARD_PAGE_SIZE`). This bounds the
  //     payload to pageSize × columnCount, so the default GET no longer builds a
  //     multi-MB body. The response also carries a `cursors` map
  //     `{ [columnId]: nextCursor|null }` so a client resumes pagination per
  //     column (via GET /board/columns/:columnId/cards) from this one request. A
  //     null entry means the first page is the last page.
  //   - `?limit=all`: explicit full-board opt-out — `cards` is every card on the
  //     board (unpaged) and `cursors` is absent. This is the escape hatch for
  //     callers that genuinely need the whole board in one shot (epic/link
  //     pickers, deep-link resolution, exports). Its heavy card SELECT is routed
  //     through the async reader pool so the read stays off the event loop.
  router.get('/api/projects/:projectId/board', async (req: Request, res: Response) => {
    try {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      // The unbounded full board is now opt-in via `?limit=all`. Every other
      // value — including OMITTED — takes the bounded per-column page path, so the
      // default response is trimmed instead of serializing every card.
      const rawLimit = req.query.limit;
      const wantsFullBoard = rawLimit === 'all';
      const paginated = !wantsFullBoard;
      // Never materialize the full board synchronously. getOrCreateBoard may
      // create + seed a fresh board (writes), but those run to completion in this
      // one tick before any await below, so no read-modify-write spans the async
      // boundary (async-boundary spec). We always skip its card load here and pull
      // cards off the sync path: the paginated path fetches bounded per-column
      // pages, and the full-board path routes the heavy card SELECT through the
      // async reader pool.
      const data = getOrCreateBoard(stmts, req.params.projectId as string, {
        includeCards: false,
      });

      let cards: KanbanCardRow[];
      let cursors: Record<string, string | null> | undefined;
      let availableLabels: string[];
      // `counts` is computed per-branch so it always describes the same snapshot
      // as `cards`. The paginated/default branch is fully synchronous (no await),
      // so the trigger-maintained per-column totals are consistent with the page
      // it reads in the same tick; the full-board branch reads cards across an
      // await and so must DERIVE counts from that card set (see below).
      let counts: Record<string, number>;
      if (paginated) {
        counts = loadColumnCounts(data.columns);
        const limit = clampPageLimit(rawLimit);
        cards = [];
        cursors = {};
        for (const col of data.columns) {
          const page = fetchColumnCardPage(stmts, col.id, limit, null);
          cards.push(...page.cards);
          cursors[col.id] = page.nextCursor;
        }
        // Epic state and label facets are read from precomputed, write-maintained
        // stores instead of being recomputed from the cards table — so this path
        // does NO work proportional to card count:
        //  - epic state: kanban_epics.state, kept current by recomputeEpicState on
        //    every card and column mutation. getKanbanEpics already returns it, so
        //    data.epics is used as-is (O(epics)).
        //  - label facets: the board's cached distinct-label list, invalidated by a
        //    trigger on card writes and recomputed lazily only when dirty
        //    (resolveBoardLabelFacets — a single PK lookup in the common case).
        availableLabels = resolveBoardLabelFacets(stmts, data.board.id);
      } else {
        // Full-board card load — the multi-MB heavy read this endpoint is known
        // for. Route the SELECT through the async reader pool so the SQLite work
        // + row marshalling happen off the Node event loop instead of stalling
        // every connection. It is a pure read: no write derives from `cards`, so
        // the async-boundary no-interleaving rule holds.
        cards = await readAll<KanbanCardRow>(stmts.getKanbanCards, [data.board.id]);
        // getOrCreateBoard read the structure (columns/epics/phases/specItems)
        // BEFORE this await, so a concurrent column/epic create, delete, or card
        // move while readAll was in flight could leave `cards` describing a
        // different snapshot than that structure — a returned card referencing a
        // column or epic absent from data.columns/data.epics (or the inverse after
        // a delete). Reconcile after the await: re-read the structure synchronously
        // (one tick → its own consistent snapshot), then check the offloaded cards
        // against it. On any drift, re-read cards in the SAME synchronous tick as
        // the structure so cards + structure are guaranteed one snapshot (no await
        // between them ⇒ no interleaving). The common case (no structural change)
        // keeps the offloaded read.
        const structure = readBoardStructureSync(stmts, data.board.id);
        data.columns = structure.columns;
        data.epics = structure.epics;
        data.phases = structure.phases;
        data.specItems = structure.specItems;
        const columnIds = new Set(structure.columns.map((c) => c.id));
        const epicIds = new Set(structure.epics.map((e) => e.id));
        const drifted = cards.some(
          (c) => !columnIds.has(c.column_id) || (c.epic_id != null && !epicIds.has(c.epic_id)),
        );
        if (drifted) {
          cards = stmts.getKanbanCards.all(data.board.id) as KanbanCardRow[];
        }
        data.cards = cards;
        // Every card-derived aggregate is now computed from `cards`, which shares
        // one snapshot with the structure above — so the full-board response is
        // internally consistent (counts ⇔ cards ⇔ columns ⇔ epics ⇔ labels).
        counts = countCardsByColumn(cards, data.columns);
        data.epics = epicsWithComputedState(data.epics, data.cards, data.columns);
        availableLabels = collectAvailableCardLabels(data.cards);
      }

      // Annotate each card with its blocker graph and latest finalize run. Both
      // are board-scoped batched queries; folding them into the payload lets the
      // client render blocker banners and per-card finalize badges without a GET
      // per card.
      // The card-id prefix is persisted on the board (frozen at creation from the
      // immutable project slug) so renaming the project never rewrites existing,
      // already-shared card ids. Fall back to deriving from the slug only for a
      // legacy board whose prefix predates the column and somehow wasn't
      // backfilled.
      const cardPrefix = data.board.card_prefix ?? deriveCardPrefix(project.id);
      const assignableUsers = loadRequestAssignableUsers(req);
      const cardTemplates = (
        stmts.getKanbanCardTemplates.all(data.board.id) as KanbanCardTemplateRow[]
      ).map(templateRowToClient);
      const body: Record<string, unknown> = {
        ...data,
        board: { ...data.board, card_prefix: cardPrefix },
        cards: enrichCards(req, stmts, data.board.id, cards),
        counts,
        assignableUsers,
        cardTemplates,
        availableLabels,
      };
      if (cursors) body.cursors = cursors;
      res.json(body);
    } catch (err) {
      // Express 4 does not forward async-handler rejections to error middleware,
      // so contain them here (the async reader pool read is the new failure mode).
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'board_read_failed', message: msg });
    }
  });

  // GET /board/columns/:columnId/cards — keyset-paginated slice of one column.
  // Query: `limit` (default 50, max 200), `cursor` (opaque token from a prior
  // `nextCursor`). Returns `{ cards: EnrichedCard[], nextCursor, total }`.
  router.get(
    '/api/projects/:projectId/board/columns/:columnId/cards',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      const { board } = getOrCreateBoard(stmts, project.id);
      const column = stmts.getKanbanColumn.get(req.params.columnId) as KanbanColumnRow | undefined;
      if (!column || column.board_id !== board.id) {
        return res.status(404).json({ error: 'Column not found' });
      }
      let cursor: CardCursor | null = null;
      if (req.query.cursor !== undefined && req.query.cursor !== '') {
        cursor = decodeCardCursor(String(req.query.cursor));
        if (!cursor) return res.status(400).json({ error: 'Invalid cursor' });
      }
      const limit = clampPageLimit(req.query.limit);
      // Trigger-maintained running total on the column row — no per-request COUNT.
      const total = column.card_count ?? 0;
      const { cards: rows, nextCursor } = fetchColumnCardPage(stmts, column.id, limit, cursor);
      return res.json({ cards: enrichCards(req, stmts, board.id, rows), nextCursor, total });
    },
  );

  router.post('/api/projects/:projectId/board/columns', (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const parsed = parseBody(CreateColumnRequestSchema, req, res);
    if (!parsed) return;
    const { name, color } = parsed;
    if (isSystemLockedColumnName(name)) {
      return res.status(400).json({
        error: 'Cannot create a duplicate system column (To Do, In Progress, or Done)',
      });
    }
    const { board, columns } = getOrCreateBoard(stmts, req.params.projectId as string);
    const maxPos = columns.length > 0 ? Math.max(...columns.map((c) => c.position)) + 1 : 0;
    const id = uuidv4();
    stmts.createKanbanColumn.run(id, board.id, name, maxPos, color || null);
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json(stmts.getKanbanColumns.all(board.id));
  });

  router.put('/api/projects/:projectId/board/columns/:columnId', (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const parsed = parseBody(UpdateColumnRequestSchema, req, res);
    if (!parsed) return;
    const existing = stmts.getKanbanColumn.get(req.params.columnId) as KanbanColumnRow | undefined;
    if (!existing) return res.status(404).json({ error: 'Column not found' });
    const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
    if (existing.board_id !== board.id) {
      return res.status(404).json({ error: 'Column not found' });
    }
    const { name, position, color } = parsed;
    const nextName = name ?? existing.name;
    const existingIsSystemLocked = isSystemLockedColumnName(existing.name);
    const nextNameIsSystemLocked = isSystemLockedColumnName(nextName);
    if (
      existingIsSystemLocked &&
      nextName.trim().toLowerCase() !== existing.name.trim().toLowerCase()
    ) {
      return res.status(400).json({
        error: 'Cannot rename a system column (To Do, In Progress, or Done)',
      });
    }
    if (!existingIsSystemLocked && nextNameIsSystemLocked) {
      return res.status(400).json({
        error:
          'Cannot rename a custom column to a system column name (To Do, In Progress, or Done)',
      });
    }
    const nextPosition = position ?? existing.position;
    const nextColor = color !== undefined ? color || null : existing.color;
    const nameChanged = nextName.trim().toLowerCase() !== existing.name.trim().toLowerCase();
    stmts.updateKanbanColumn.run(nextName, nextPosition, nextColor, req.params.columnId);
    // Epic state is classified by column name and read from the persisted
    // kanban_epics.state, so a rename must refresh it (a column becoming/ceasing
    // to be "Done"/"Cancelled" changes every epic holding cards there).
    if (nameChanged) recomputeEpicStatesForBoard(stmts, existing.board_id);
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json({ ok: true });
  });

  router.post('/api/projects/:projectId/board/columns/reorder', (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const parsed = parseBody(ReorderColumnsRequestSchema, req, res);
    if (!parsed) return;
    const { board, columns } = getOrCreateBoard(stmts, req.params.projectId as string);
    const uniqueIds = new Set(parsed.columnIds);
    const columnById = new Map(columns.map((column) => [column.id, column]));
    if (uniqueIds.size !== parsed.columnIds.length) {
      return res.status(400).json({ error: 'columnIds must not contain duplicates' });
    }
    if (
      parsed.columnIds.length !== columns.length ||
      parsed.columnIds.some((columnId) => !columnById.has(columnId))
    ) {
      return res.status(400).json({
        error: 'columnIds must include every board column exactly once',
      });
    }

    const reorderColumns = getDb().transaction((columnIds: string[]) => {
      for (const [position, columnId] of columnIds.entries()) {
        const column = columnById.get(columnId);
        if (!column) throw new Error(`Column not found: ${columnId}`);
        stmts.updateKanbanColumn.run(column.name, position, column.color, column.id);
      }
      return stmts.getKanbanColumns.all(board.id) as KanbanColumnRow[];
    });

    const nextColumns = reorderColumns(parsed.columnIds);
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json(nextColumns);
  });

  router.delete(
    '/api/projects/:projectId/board/columns/:columnId',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      const existing = stmts.getKanbanColumn.get(req.params.columnId) as
        | KanbanColumnRow
        | undefined;
      if (!existing) return res.status(404).json({ error: 'Column not found' });
      const { board, columns } = getOrCreateBoard(stmts, req.params.projectId as string);
      if (existing.board_id !== board.id) {
        return res.status(404).json({ error: 'Column not found' });
      }
      if (isSystemLockedColumnName(existing.name)) {
        return res.status(400).json({
          error: 'Cannot delete a system column (To Do, In Progress, or Done)',
        });
      }
      if (columns.length <= 1) {
        return res.status(400).json({ error: 'Cannot delete the last column on the board' });
      }
      const cardCount = (stmts.countKanbanCardsByColumn.get(req.params.columnId) as { n: number })
        .n;
      if (cardCount > 0) {
        return res.status(400).json({ error: 'Cannot delete a column that still contains cards' });
      }
      stmts.deleteKanbanColumn.run(req.params.columnId);
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      res.json({ ok: true });
    },
  );

  router.get('/api/projects/:projectId/board/cards', (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    // This endpoint's contract is the full card list; load it once (getOrCreateBoard
    // would otherwise load every card a second time just to discard it).
    const { board } = getOrCreateBoard(stmts, req.params.projectId as string, {
      includeCards: false,
    });
    const cards = stmts.getKanbanCards.all(board.id) as KanbanCardRow[];
    res.json(serializeCardsForRequest(req, stmts, board.id, cards));
  });

  // Resolve the session replay attributed to a card, if any. A bug ticket
  // surfaces its replay via `ticket.replay_ref`; once the ticket is converted
  // to a card the attribution moves to `session_replays.card_id`, but the card
  // row carries no ref — so the client needs this lookup to render a "Watch
  // replay" surface on a converted card. Returns the replay id (the playback
  // endpoints under /api/replays/:id handle their own per-replay authorization)
  // plus light metadata, or 404 when the card has no replay. The card is scoped
  // to the project's board so a leaked card id can't enumerate replays across
  // projects (the project-visibility gate already guards the project mount).
  router.get(
    '/api/projects/:projectId/board/cards/:cardId/replay',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      const card = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow | undefined;
      if (!card) return res.status(404).json({ error: 'Card not found' });
      const { board } = getOrCreateBoard(stmts, project.id);
      if (card.board_id !== board.id) {
        return res.status(404).json({ error: 'Card not found' });
      }
      const replay = stmts.getSessionReplayByCard.get(req.params.cardId) as
        | SessionReplayRow
        | undefined;
      if (!replay) return res.status(404).json({ error: 'No replay for card' });
      return res.json({
        replayId: replay.id,
        durationMs: replay.duration_ms,
        eventCount: replay.event_count,
        createdAt: replay.created_at,
      });
    },
  );

  router.post('/api/projects/:projectId/board/cards', (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const parsed = parseBody(CreateCardRequestSchema, req, res);
    if (!parsed) return;
    const {
      title,
      description,
      priority,
      assignee,
      labels,
      columnId,
      sessionId: bodySessionId,
      githubIssueUrl,
      createdBy,
      epicId: bodyEpicId,
      phaseId: bodyPhaseId,
      source,
    } = parsed;
    // Merge header / spawn-creds fallbacks before dedup and intake gating so
    // both guards see the same resolved session id (not just the Zod body).
    if (cardSessionIdConflicts(req, bodySessionId)) {
      return res.status(400).json({ error: 'sessionId must be a single session id' });
    }
    const resolvedSessionId = resolveCardSessionId(req, bodySessionId);
    // An Epic mode or Orchestrate session files tickets for workers to pick
    // up; it never implements one itself. Linking a ticket to it would make
    // every later create dedup onto that first ticket and pin the manager's
    // session title to it, so its tickets are created unlinked.
    const sessionId = filesTicketsForOthers(stmts, resolvedSessionId) ? null : resolvedSessionId;
    const { board } = getOrCreateBoard(stmts, req.params.projectId as string);

    // FK pre-flight: better-sqlite3 throws an opaque
    // `SqliteError: FOREIGN KEY constraint failed` if columnId is stale or
    // belongs to a different board. Validate up-front so clients get a
    // clean 404 instead of a 500.
    const targetColumn = stmts.getKanbanColumn.get(columnId) as KanbanColumnRow | undefined;
    if (!targetColumn || targetColumn.board_id !== board.id) {
      return res.status(404).json({ error: 'Column not found on this project board' });
    }

    // Deduplication: check for existing card with same title (case-insensitive) on
    // this board. Targeted query instead of loading the whole board into JS. The
    // param uses the same normalizer registered as the SQL kanban_title_norm
    // function backing the expression index, so the fold is Unicode-aware on both
    // sides (JS toLowerCase, not SQLite's ASCII-only lower()).
    const normalizedTitle = normalizeKanbanTitle(title);
    const duplicate = stmts.findKanbanCardByBoardAndTitle.get(board.id, normalizedTitle) as
      | KanbanCardRow
      | undefined;
    if (duplicate) {
      // Return the existing card instead of creating a duplicate. Signal the
      // dedup so callers can tell they got an existing card back rather than a
      // freshly created one (the body is a bare card and looks identical).
      res.setHeader('X-Agent-Hub-Card-Deduplicated', 'title');
      return res.json(serializeCardForRequest(req, stmts, board.id, duplicate));
    }

    // Session-id deduplication: when an agent has been spawned via
    // `POST /board/cards/:cardId/assign`, that endpoint stamps the new
    // session id on the assigned card. If the agent then follows the
    // "Bias to Action" prompt and POSTs a new card with `session_id` set
    // to its own session, we end up with two cards covering the same
    // logical task with the same session_id. Return the originally-linked card instead of
    // creating a duplicate. Title-dedup above already runs first so
    // legitimate "rename a card" flows aren't affected.
    // sessionId above is already merged (body !== undefined ? body : header/spawn key)
    // via resolveCardSessionId() immediately after parseBody().
    if (sessionId && sessionId.trim()) {
      const linked = stmts.getKanbanCardBySession.get(sessionId) as KanbanCardRow | undefined;
      if (linked && linked.board_id === board.id) {
        // Non-silent dedup: the caller asked for a new card but this session
        // already owns one, so we hand back the existing card. The header lets
        // a caller detect it and (if they really want a second card) retry with
        // `sessionId: null`.
        res.setHeader('X-Agent-Hub-Card-Deduplicated', 'session');
        return res.json(serializeCardForRequest(req, stmts, board.id, linked));
      }
    }

    const normalizedAssignedUser = normalizeAssignedUserForCreate(
      req,
      parsed.assignedUserId,
      sessionId,
    );
    if (normalizedAssignedUser === 'invalid') {
      return res.status(400).json({ error: 'Invalid assignedUserId' });
    }
    const shouldSetAssignedUser = normalizedAssignedUser !== null;

    // Validate the epic/phase relationship BEFORE inserting, so a rejection
    // never leaves an orphan card on the board. Resolve the final (epic,
    // phase) the card will carry: a phase is authoritative for scope, so its
    // epic is derived; an explicit conflicting epicId is a contradiction.
    const hasBodyEpic = bodyEpicId != null && String(bodyEpicId).trim();
    const hasBodyPhase = bodyPhaseId != null && String(bodyPhaseId).trim();
    let resolvedEpicId: string | null = null;
    let resolvedPhaseId: string | null = null;
    if (hasBodyPhase) {
      const phase = stmts.getKanbanPhase.get(bodyPhaseId) as KanbanPhaseRow | undefined;
      // Reject missing/foreign phases explicitly rather than silently creating
      // an unscoped card (which the phase runner of another board could pick
      // up via getKanbanCardsByPhase).
      if (!phase || phase.board_id !== board.id) {
        return res.status(404).json({ error: 'Phase not found on this board' });
      }
      if (hasBodyEpic && String(bodyEpicId) !== String(phase.epic_id)) {
        return res.status(400).json({
          error: 'phaseId belongs to a different epic than the supplied epicId',
        });
      }
      // A new card may not reopen a phase the epic already moved past.
      resolvedPhaseId = clampPhaseToCurrent(stmts, board.id, phase);
      resolvedEpicId = String(phase.epic_id);
    } else if (hasBodyEpic) {
      const epic = stmts.getKanbanEpic.get(bodyEpicId) as KanbanEpicRow | undefined;
      // Unknown/foreign epic: ignore silently (matches prior behavior) — only
      // a valid same-board epic is linked.
      if (epic && epic.board_id === board.id) {
        resolvedEpicId = String(bodyEpicId);
        // An epic-linked card with no explicit phase must still land in a
        // phase (scoping contract) — otherwise it's orphaned from the phase
        // flowchart and never dispatched. Auto-resolve the epic's phase.
        resolvedPhaseId = resolvePhaseForEpicLink(stmts, board.id, resolvedEpicId);
      }
    } else {
      // A ticket filed from a scoping session belongs to the epic that session
      // is scoping, even when the agent forgot to pass epicId.
      const scopingEpicId = scopingSessionEpicOnBoard(
        stmts,
        resolveCardSessionId(req, undefined) ?? resolvedSessionId,
        board.id,
      );
      if (scopingEpicId) {
        resolvedEpicId = scopingEpicId;
        resolvedPhaseId = resolvePhaseForEpicLink(stmts, board.id, scopingEpicId);
      }
    }

    const existingCards = stmts.getKanbanCardsByColumn.all(columnId) as KanbanCardRow[];
    const maxPos =
      existingCards.length > 0 ? Math.max(...existingCards.map((c) => c.position)) + 1 : 0;
    const id = uuidv4();

    const effectiveSessionId: string | null = sessionId || null;
    // Normalize agent.id → agent.name; pass through human-typed names; null
    // when empty/whitespace. See `normalizeAssignee` for the full rationale.
    const effectiveAssignee: string | null = normalizeAssignee(assignee, findAgent);

    stmts.createKanbanCard.run(
      id,
      columnId,
      board.id,
      title,
      description || null,
      priority || 'medium',
      effectiveAssignee,
      labels || null,
      effectiveSessionId,
      githubIssueUrl || null,
      createdBy || null,
      null,
      maxPos,
    );

    // Stamp capture provenance (spec CAPTURE-PROVENANCE) when the caller
    // supplied an origin. Kept separate from createKanbanCard's positional
    // INSERT; the deep link is preserved in source_meta as a JSON blob.
    if (source) {
      stmts.setKanbanCardProvenance.run(
        source.sourceType,
        source.sourceId ?? null,
        serializeSourceMeta(source.sourceMeta ?? null),
        id,
      );
    }

    // Apply the pre-validated scope (validation + any 400/404 already ran
    // above, before the insert).
    if (resolvedEpicId) stmts.updateKanbanCardEpic.run(resolvedEpicId, id);
    if (resolvedPhaseId) stmts.updateKanbanCardPhase.run(resolvedPhaseId, id);
    if (resolvedEpicId) recomputeEpicState(stmts, resolvedEpicId);

    if (shouldSetAssignedUser) {
      stmts.setKanbanCardAssignedUser.run(normalizedAssignedUser, id);
    }
    if (shouldSetAssignedUser) {
      broadcastCardAssigned(broadcast, req, {
        projectId: req.params.projectId as string,
        cardId: id,
        cardTitle: title,
        assignedUserId: normalizedAssignedUser,
        sessionId,
      });
    }

    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    // Server-side subscribers only (chat triggers); clients refresh on kanban_update.
    const createdColumn = (
      stmts.getKanbanColumn as { get?: (id: string) => KanbanColumnRow | undefined }
    )?.get?.(columnId);
    broadcast({
      type: 'card_created',
      projectId: req.params.projectId,
      cardId: id,
      columnName: createdColumn?.name ?? null,
      suppressWebSocket: true,
    });
    if (effectiveSessionId) {
      maybeRenameSessionForLinkedCard(stmts, broadcast, effectiveSessionId, title);
    }
    const created = stmts.getKanbanCard.get(id) as KanbanCardRow;
    res.json(serializeCardForRequest(req, stmts, board.id, created));
  });

  router.put('/api/projects/:projectId/board/cards/:cardId', (req: Request, res: Response) => {
    const card = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow | undefined;
    if (!card) return res.status(404).json({ error: 'Card not found' });
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const parsed = parseBody(UpdateCardRequestSchema, req, res);
    if (!parsed) return;
    // Checked in the same synchronous handler as the write below, so the
    // owner cannot change between the check and the update.
    if (
      parsed.expectedSessionId !== undefined &&
      (card.session_id ?? null) !== parsed.expectedSessionId
    ) {
      return res.status(409).json({
        error: "The card's session changed.",
        code: 'session_changed',
        sessionId: card.session_id ?? null,
      });
    }

    // After Zod parsing + snake_case alias preprocess, key presence is
    // signalled by `field !== undefined`. The handler downstream uses the
    // `has*` flags to distinguish "omitted from body" (keep current value)
    // from "explicit null" (clear the column).
    const { title, priority } = parsed;
    const hasDescription = parsed.description !== undefined;
    const description = parsed.description;
    const hasAssignee = parsed.assignee !== undefined;
    const assignee = parsed.assignee;
    const hasLabels = parsed.labels !== undefined;
    const labels = parsed.labels;
    const hasSessionId = parsed.sessionId !== undefined;
    const sessionId = parsed.sessionId;
    const hasGithubIssueUrl = parsed.githubIssueUrl !== undefined;
    const githubIssueUrl = parsed.githubIssueUrl;
    const hasPrUrl = parsed.prUrl !== undefined;
    const prUrl = parsed.prUrl;
    const hasEpicId = parsed.epicId !== undefined;
    const epicId = parsed.epicId;
    const hasPhaseId = parsed.phaseId !== undefined;
    const phaseId = parsed.phaseId;
    const hasAssignModel = parsed.assignModel !== undefined;
    const assignModel = parsed.assignModel;
    const hasAssignEngine = parsed.assignEngine !== undefined;
    const assignEngine = parsed.assignEngine;

    const hasPrBaseBranch = parsed.prBaseBranch !== undefined;
    let prBaseBranch: string | null | undefined;
    if (hasPrBaseBranch) {
      const branchParsed = parsePrBaseBranchInput(parsed.prBaseBranch);
      if (!branchParsed.ok) return res.status(400).json({ error: branchParsed.error });
      prBaseBranch = branchParsed.value;
    } else {
      prBaseBranch = undefined;
    }

    // FK pre-flight: a non-null epicId must reference an existing epic on
    // the same board, otherwise the UPDATE throws an opaque
    // `SqliteError: FOREIGN KEY constraint failed`.
    if (hasEpicId && epicId != null) {
      const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
      if (!epic || epic.board_id !== card.board_id) {
        return res.status(404).json({ error: "Epic not found on this card's board" });
      }
    }

    // The epic the card will carry after this update — needed so the phase
    // block below can keep `epic_id` and `phase_id` consistent.
    let nextEpicId: string | null = hasEpicId ? (epicId ?? null) : (card.epic_id ?? null);

    // The phase the card will carry after this update. Starts from the request
    // (explicit phaseId) or the card's current phase, then gets reconciled with
    // the resolved epic below.
    let nextPhaseId: string | null = hasPhaseId ? (phaseId ?? null) : (card.phase_id ?? null);

    if (hasPhaseId && phaseId != null) {
      const phase = stmts.getKanbanPhase.get(phaseId) as KanbanPhaseRow | undefined;
      if (!phase || phase.board_id !== card.board_id) {
        return res.status(404).json({ error: "Phase not found on this card's board" });
      }
      // A phase implies its epic. If the caller also passed an explicit
      // `epicId` that disagrees, that's a contradiction — reject it. Then
      // force the card's epic to the phase's epic so the epic UI (filters by
      // `epic_id`) and phase dispatch (queries by `phase_id`) can't diverge.
      if (hasEpicId && epicId != null && String(epicId) !== String(phase.epic_id)) {
        return res.status(400).json({
          error: 'phaseId belongs to a different epic than the supplied epicId',
        });
      }
      nextEpicId = phase.epic_id;
      nextPhaseId = phase.id;
    }

    // Keep epic ↔ phase consistent. A phase belongs to exactly one epic, so a
    // carried-over phase from a different epic (e.g. the caller changed epicId
    // without a phaseId) is stale — drop it. Then enforce the scoping invariant:
    // a card linked to an epic always lives in a phase (unless the caller
    // explicitly cleared the phase in this same request).
    if (nextEpicId) {
      if (nextPhaseId) {
        const cur = stmts.getKanbanPhase.get(nextPhaseId) as KanbanPhaseRow | undefined;
        if (!cur || String(cur.epic_id) !== String(nextEpicId)) nextPhaseId = null;
      }
      const explicitlyCleared = hasPhaseId && phaseId == null;
      if (!nextPhaseId && !explicitlyCleared) {
        nextPhaseId = resolvePhaseForEpicLink(stmts, card.board_id, nextEpicId);
      }
    } else {
      // No epic → no phase (a phase belongs to an epic).
      nextPhaseId = null;
    }

    // One card, one session: collapse a doubled "id, id" and refuse a list.
    let effectiveSessionId: string | null | undefined = sessionId;
    if (typeof sessionId === 'string') {
      const collapsed = collapseSessionIdList(sessionId);
      if (collapsed !== null && !isSingleSessionId(collapsed)) {
        return res.status(400).json({ error: 'sessionId must be a single session id' });
      }
      effectiveSessionId = collapsed;
    }
    // Normalize agent.id → agent.name on update too, but only when the
    // caller is explicitly setting `assignee`. If the key isn't present in
    // the payload we leave the value untouched (no normalization sweep).
    const effectiveAssignee: string | null | undefined = hasAssignee
      ? normalizeAssignee(assignee, findAgent)
      : assignee;

    const nextAssignee = hasAssignee ? (effectiveAssignee ?? null) : card.assignee;
    // Normalize + validate the engine override first because the model
    // validation below needs to know the *resolved* engine, not the
    // assignee agent's shared engine, so an operator can switch a card to
    // codex-cli + gpt-5.3-codex in a single PATCH without the model
    // validator rejecting "gpt-5.3-codex is not valid for claude-code".
    let nextAssignEngine: string | null | undefined;
    if (hasAssignEngine) {
      const trimmed =
        assignEngine != null && String(assignEngine).trim() ? String(assignEngine).trim() : null;
      if (trimmed) {
        const allowedEngines = Object.keys(config.engineValidModels || {});
        if (!allowedEngines.includes(trimmed)) {
          return res.status(400).json({
            error: `Invalid engine "${trimmed}". Allowed: ${allowedEngines.join(', ')}`,
          });
        }
        nextAssignEngine = trimmed;
      } else {
        nextAssignEngine = null;
      }
    }
    const resolvedEngineForValidation =
      (nextAssignEngine ?? (hasAssignEngine ? null : (card.assign_engine ?? null))) || null;
    if (hasAssignModel) {
      const normalized =
        assignModel != null && String(assignModel).trim() ? String(assignModel).trim() : null;
      if (normalized) {
        // When the card has an explicit engine override (either being set
        // now or already on the row), validate the model against THAT
        // engine — otherwise `validateKanbanAssignModel` would fall back
        // to the assignee agent's engine and reject cross-engine combos.
        if (resolvedEngineForValidation) {
          const v = validateKanbanAssignModelForEngine(
            normalized,
            resolvedEngineForValidation,
            config,
          );
          if (!v.ok) return res.status(400).json({ error: v.error });
        } else {
          const v = validateKanbanAssignModel(normalized, project, nextAssignee, config);
          if (!v.ok) return res.status(400).json({ error: v.error });
        }
      }
    }
    let normalizedAssignedUser: string | null = null;
    if (parsed.assignedUserId !== undefined) {
      const normalizedUser = normalizeAssignedUserId(
        parsed.assignedUserId,
        loadRequestAssignableUsers(req),
      );
      if (normalizedUser === 'invalid') {
        return res.status(400).json({ error: 'Invalid assignedUserId' });
      }
      normalizedAssignedUser = normalizedUser;
    }

    const casesBefore = cardAcceptanceCaseState(card.id);
    stmts.updateKanbanCard.run(
      title ?? card.title,
      hasDescription ? (description ?? null) : card.description,
      priority ?? card.priority,
      hasAssignee ? (effectiveAssignee ?? null) : card.assignee,
      hasLabels ? (labels ?? null) : card.labels,
      hasSessionId ? (effectiveSessionId ?? null) : card.session_id,
      hasGithubIssueUrl ? (githubIssueUrl ?? null) : card.github_issue_url,
      hasPrUrl ? (prUrl ?? null) : card.pr_url,
      nextEpicId,
      nextPhaseId,
      hasAssignModel
        ? assignModel != null && String(assignModel).trim()
          ? String(assignModel).trim()
          : null
        : card.assign_model,
      hasAssignEngine ? (nextAssignEngine ?? null) : (card.assign_engine ?? null),
      hasPrBaseBranch ? (prBaseBranch ?? null) : (card.pr_base_branch ?? null),
      req.params.cardId,
    );
    // A human-edited title is pinned; only derived titles follow the session.
    if (title !== undefined && title !== card.title) stmts.clearKanbanCardTitleSource.run(card.id);
    const affectedEpicIds = new Set<string>();
    if (card.epic_id) affectedEpicIds.add(card.epic_id);
    if (nextEpicId) affectedEpicIds.add(nextEpicId);
    for (const affectedEpicId of affectedEpicIds) {
      recomputeEpicState(stmts, affectedEpicId);
      disableAutonomousForEmptyEpic(deps, req.params.projectId as string, affectedEpicId);
    }
    if (parsed.assignedUserId !== undefined) {
      stmts.setKanbanCardAssignedUser.run(normalizedAssignedUser, req.params.cardId);
    }
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    const updated = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow;
    // A new description or session can change what the card's sessions show.
    const cases = cardAcceptanceCaseState(card.id);
    if (cases !== casesBefore || (cases !== 'none' && updated.session_id !== card.session_id)) {
      broadcastSessionAcceptanceCases(broadcast, [card.session_id, updated.session_id]);
    }
    if (
      parsed.assignedUserId !== undefined &&
      normalizedAssignedUser !== (card.assigned_user_id ?? null)
    ) {
      broadcastCardAssigned(broadcast, req, {
        projectId: req.params.projectId as string,
        cardId: updated.id,
        cardTitle: updated.title,
        assignedUserId: normalizedAssignedUser,
        sessionId: updated.session_id,
      });
    }
    res.json(serializeCardForRequest(req, stmts, card.board_id, updated));
  });

  router.post(
    '/api/projects/:projectId/board/cards/:cardId/move',
    (req: Request, res: Response) => {
      const card = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow | undefined;
      if (!card) return res.status(404).json({ error: 'Card not found' });
      const parsedMove = parseBody(MoveCardRequestSchema, req, res);
      if (!parsedMove) return;
      const { columnId, position } = parsedMove;
      // FK pre-flight: target column must exist AND belong to the card's
      // own board. Cross-board moves silently corrupt the join with
      // kanban_boards via the cascading FK; a stale columnId throws an
      // opaque 500 from better-sqlite3. Both cases get a clean 404 here.
      const targetColumn = stmts.getKanbanColumn.get(columnId) as KanbanColumnRow | undefined;
      if (!targetColumn || targetColumn.board_id !== card.board_id) {
        return res.status(404).json({ error: "Column not found on this card's board" });
      }
      // Done means merged for Finalize-gated sessions: reject the premature
      // agent-driven Done move that otherwise bounces the card back to
      // In Progress when Finalize starts seconds later (see
      // kanban-premature-done.ts). Platform Done-writers bypass this route.
      if (
        blocksPrematureDoneMove({
          stmts,
          card,
          targetColumnName: targetColumn.name,
          force: parsedMove.force,
        })
      ) {
        return res
          .status(409)
          .json({ error: PREMATURE_DONE_ERROR, message: PREMATURE_DONE_MESSAGE });
      }
      // Done-state contract: a `[Spec]`/`[Partial]`-titled card may only enter
      // Done when a comment lists the follow-up card IDs covering the unmet
      // acceptance criteria. Blocks the silent "relabel partial + park in Done"
      // pattern (see kanban-done-state-contract.ts). `force` bypasses.
      if (
        blocksDoneStateContractMove({
          card,
          comments: stmts.getKanbanCardComments.all(card.id) as KanbanCardCommentRow[],
          targetColumnName: targetColumn.name,
          force: parsedMove.force,
        })
      ) {
        return res
          .status(422)
          .json({ error: DONE_STATE_CONTRACT_ERROR, message: DONE_STATE_CONTRACT_MESSAGE });
      }
      const previousColumnId = card.column_id;
      stmts.moveKanbanCard.run(columnId, position ?? 0, req.params.cardId);
      if (targetColumn.name.toLowerCase() === 'done') {
        // A completed Fix is no longer the active workflow for this issue;
        // release its cross-database claim so a later recurrence can start a
        // new tracked Fix instead of receiving a permanent 409.
        releaseIssueFixClaimsForCard(req.params.cardId as string);
      }
      recomputeEpicState(stmts, card.epic_id);
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      const updatedCard = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow;
      res.json(serializeCardForRequest(req, stmts, updatedCard.board_id, updatedCard));

      try {
        const col = (
          stmts.getKanbanColumn as { get?: (id: string) => KanbanColumnRow | undefined }
        )?.get?.(columnId);

        if (col && previousColumnId !== columnId) {
          let agentId: string | undefined;
          if (updatedCard.session_id) {
            const sess = stmts.getSession.get(updatedCard.session_id) as
              | { agent_id: string }
              | undefined;
            agentId = sess?.agent_id;
          }
          broadcast({
            type: 'card_moved',
            // One id per move: lets subscribers tell a repeat broadcast from a new move.
            moveId: uuidv4(),
            projectId: req.params.projectId,
            cardId: req.params.cardId,
            cardTitle: updatedCard.title,
            columnName: col.name,
            assignee: updatedCard.assignee,
            prUrl: updatedCard.pr_url,
            sessionId: updatedCard.session_id || undefined,
            agentId,
          });
          if (String(col.name || '') === 'Done') {
            for (const ticket of markSupportTicketsFixedPendingReleaseForCard(
              req.params.projectId as string,
              updatedCard.id,
            )) {
              broadcast({
                type: 'support_ticket_updated',
                projectId: ticket.project_id,
                unreadCount: countUnreadSupportTickets(ticket.project_id),
                ticket: serializeSupportTicketForBroadcast(ticket),
              });
            }
          }
          // Live merged trigger: when a session-linked card crosses a column
          // boundary (e.g. a PR merge or a human drag lands it in Done), the
          // session's resolved lifecycle state changes — typically to `merged`.
          // Recompute + push `session_state` so the sidebar icon flips live.
          if (updatedCard.session_id) {
            recomputeSessionState(stmts, updatedCard.session_id, { agentId, broadcast });
          } else {
            recomputeEpicManagerState(stmts, updatedCard.epic_id, { broadcast });
          }
          // A card landing in Done can complete the last session/epic a release
          // gate is waiting on — nudge an off-cadence sweep (minute sweep is the
          // backstop). No-op when deployments/release gates aren't configured.
          requestReleaseGateSweep('kanban-card-moved');
        }
        // Note: PR review is now triggered by the GitHub webhook handler
        // (pull_request.opened/synchronize) rather than by a card moving into
        // the Review column. The Review column is a UI signal only.
      } catch (err) {
        console.error(`[Card Move] Error in post-move hooks:`, (err as Error).message);
      }
    },
  );

  router.post(
    '/api/projects/:projectId/board/cards/:cardId/assign',
    async (req: Request, res: Response) => {
      const card = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow | undefined;
      if (!card) return res.status(404).json({ error: 'Card not found' });

      const parsedAssign = parseBody(AssignCardRequestSchema, req, res);
      if (!parsedAssign) return;
      const result = await assignKanbanCard(
        { stmts, config, findAgent, findProject, handleChat, broadcast },
        {
          card,
          projectId: req.params.projectId as string,
          agentId: parsedAssign.agentId,
          ownerUserId: resolveOwnerUserId(req as AuthenticatedRequest),
          model: parsedAssign.model,
          engine: parsedAssign.engine,
          autoMerge: parsedAssign.autoMerge,
          comment: parsedAssign.comment,
          reopen: parsedAssign.reopen,
          startedByPerson: !isAgentCredentialRequest(req),
        },
      );
      if (!result.ok) return res.status(result.status).json(result.body);

      res.json({
        sessionId: result.sessionId,
        card: serializeCardForRequest(
          req,
          stmts,
          card.board_id,
          stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow,
        ),
      });
    },
  );

  // Clear assignee and any linked session from a card. Mirrors the POST
  // /assign endpoint so the UI has a symmetric action for unassigning.
  router.post(
    '/api/projects/:projectId/board/cards/:cardId/unassign',
    (req: Request, res: Response) => {
      const card = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow | undefined;
      if (!card) return res.status(404).json({ error: 'Card not found' });

      stmts.updateKanbanCard.run(
        card.title,
        card.description,
        card.priority,
        null,
        card.labels,
        null,
        card.github_issue_url,
        card.pr_url,
        card.epic_id,
        card.phase_id ?? null,
        null,
        null,
        card.pr_base_branch ?? null,
        req.params.cardId,
      );

      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      const updated = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow;
      res.json(serializeCardForRequest(req, stmts, card.board_id, updated));
    },
  );

  router.delete('/api/projects/:projectId/board/cards/:cardId', (req: Request, res: Response) => {
    const cardId = req.params.cardId as string;
    const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;

    lastDispatchedReviewId.delete(cardId);
    releaseIssueFixClaimsForCard(cardId);

    stmts.deleteKanbanCard.run(cardId);
    recomputeEpicState(stmts, card?.epic_id);
    disableAutonomousForEmptyEpic(deps, req.params.projectId as string, card?.epic_id);
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json({ ok: true });
  });

  router.get('/api/projects/:projectId/board/undocumented', (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const board = stmts.getKanbanBoard.get(req.params.projectId) as KanbanBoardRow | undefined;
    if (!board) return res.json(null);
    const card = stmts.getNextUndocumentedCard.get(board.id);
    res.json(card || null);
  });

  router.post(
    '/api/projects/:projectId/board/cards/:cardId/documented',
    (req: Request, res: Response) => {
      stmts.markCardDocumented.run(req.params.cardId);
      res.json({ ok: true });
    },
  );

  router.get(
    '/api/projects/:projectId/board/cards/:cardId/comments',
    (req: Request, res: Response) => {
      const board = stmts.getKanbanBoard.get(req.params.projectId) as { id: string } | undefined;
      const card = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow | undefined;
      if (!board || !card || card.board_id !== board.id) {
        return res.status(404).json({ error: 'Card not found' });
      }
      return res.json(stmts.getKanbanCardComments.all(card.id));
    },
  );

  router.post(
    '/api/projects/:projectId/board/cards/:cardId/comments',
    (req: Request, res: Response) => {
      const parsedComment = parseBody(CreateCommentRequestSchema, req, res);
      if (!parsedComment) return;
      const { author, content } = parsedComment;
      // FK pre-flight: comments are FK-bound to kanban_cards.id. A stale
      // cardId would otherwise surface as a 500 SqliteError.
      const card = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow | undefined;
      if (!card) return res.status(404).json({ error: 'Card not found' });
      const id = uuidv4();
      stmts.createKanbanCardComment.run(id, req.params.cardId, author, content);
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      res.json(stmts.getKanbanCardComments.all(req.params.cardId));
    },
  );

  router.delete(
    '/api/projects/:projectId/board/cards/:cardId/comments/:commentId',
    (req: Request, res: Response) => {
      stmts.deleteKanbanCardComment.run(req.params.commentId);
      res.json({ ok: true });
    },
  );

  // Card blockers
  //
  // Soft enforcement: the move endpoint does NOT gate on blocker state.
  // Clients show a confirm dialog; the autonomous dispatcher silently
  // skips blocked cards. See wiki (Kanban Blockers) for the product call.
  router.post(
    '/api/projects/:projectId/board/cards/:cardId/blockers',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const parsedBlocker = parseBody(AddBlockerRequestSchema, req, res);
      if (!parsedBlocker) return;
      const { blockedByCardId } = parsedBlocker;
      const cardId = req.params.cardId as string;
      if (blockedByCardId === cardId) {
        return res.status(400).json({ error: 'A card cannot block itself' });
      }

      // Both cards must exist and belong to this project's board. That second
      // check keeps blocker edges scoped to one board — cross-project links
      // would silently break the GET /board enrichment.
      const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
      const other = stmts.getKanbanCard.get(blockedByCardId) as KanbanCardRow | undefined;
      if (!card || !other) return res.status(404).json({ error: 'Card not found' });
      const board = stmts.getKanbanBoard.get(req.params.projectId) as KanbanBoardRow | undefined;
      if (!board || card.board_id !== board.id || other.board_id !== board.id) {
        return res.status(404).json({ error: 'Card not found on this project board' });
      }

      // Duplicate check first — cheap and avoids walking the graph for a
      // link that's already there.
      const existing = stmts.getBlocker.get(cardId, blockedByCardId) as
        | KanbanCardBlockerRow
        | undefined;
      if (existing) return res.status(409).json({ error: 'duplicate' });

      // Cycle check: would adding (cardId → blockedByCardId) create a loop?
      // findCycle returns the path so the client can name the conflict.
      const cyclePath = findCycle(stmts, cardId, blockedByCardId);
      if (cyclePath) return res.status(409).json({ error: 'cycle', path: cyclePath });

      const id = uuidv4();
      stmts.createBlocker.run(id, cardId, blockedByCardId);
      // A blocked card is not startable, so an open offer to the epic manager
      // is withdrawn; once the blocker clears the next tick offers it again.
      withdrawEpicManagerOffer(getDb(), cardId);
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      // The edge is still created (scoping may reorder phases afterwards), but
      // a blocker the phase order can never reach is called out right away.
      const warning = blockerPlacementHazardById(stmts, cardId, blockedByCardId);
      res.status(201).json({
        id,
        card_id: cardId,
        blocked_by_card_id: blockedByCardId,
        ...(warning ? { warning } : {}),
      });
    },
  );

  router.delete(
    '/api/projects/:projectId/board/cards/:cardId/blockers/:blockedByCardId',
    (req: Request, res: Response) => {
      const cardId = req.params.cardId as string;
      const blockedByCardId = req.params.blockedByCardId as string;
      const existing = stmts.getBlocker.get(cardId, blockedByCardId) as
        | KanbanCardBlockerRow
        | undefined;
      if (!existing) return res.status(404).json({ error: 'Blocker link not found' });
      stmts.deleteBlocker.run(cardId, blockedByCardId);
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      res.status(204).end();
    },
  );

  router.get('/api/projects/:projectId/board/epics', (req: Request, res: Response) => {
    // Epic state is persisted on kanban_epics.state (kept current by
    // recomputeEpicState on every card and column mutation), so return the epics
    // as stored — no card scan, work bounded by epic count.
    const data = getOrCreateBoard(stmts, req.params.projectId as string, { includeCards: false });
    res.json(data.epics);
  });

  // Pull requests related to an epic's feature branch: PRs that merge INTO it
  // (relation `targets`) or ship it onward (relation `integration`). Native PRs
  // only — GitHub-repo projects return an empty list with source: 'github'.
  router.get(
    '/api/projects/:projectId/board/epics/:epicId/pulls',
    (req: Request, res: Response) => {
      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      const board = stmts.getKanbanBoard.get(req.params.projectId) as { id: string } | undefined;
      const epic = stmts.getKanbanEpic.get(req.params.epicId) as KanbanEpicRow | undefined;
      if (!epic || !board || epic.board_id !== board.id) {
        return res.status(404).json({ error: 'Epic not found' });
      }

      // Normalize once at the boundary so blank-after-trim agrees with the
      // matcher semantics (blank = no branch) instead of running a misleading
      // whitespace branch query. `null` is echoed for a blank/absent branch.
      const trimmed = (epic.pr_base_branch ?? '').trim();
      const featureBranch = trimmed || null;
      if (!featureBranch || !isAgentHubHosted(project) || !nativePr) {
        return res.json({
          epicId: epic.id,
          featureBranch,
          source: isAgentHubHosted(project) ? 'agenthub' : 'github',
          pulls: [],
        });
      }

      // Filter by branch in storage (unbounded) rather than paging the full PR
      // list and filtering in memory — otherwise related PRs beyond the page
      // limit would silently vanish from the epic. Expected non-native / no-branch
      // cases are handled above; any error here is unexpected, so let it propagate
      // to the error handler (5xx) rather than masking it as "no related PRs".
      const rows = nativePr.listPullsForBranch({ project, branch: featureBranch });
      const pulls = prsForEpicFeatureBranch(
        rows as Array<{ head?: string | null; base?: string | null } & Record<string, unknown>>,
        featureBranch,
      ).map((p) => ({
        number: p.number,
        title: p.title,
        state: p.state,
        merged: p.merged ?? false,
        draft: p.draft ?? false,
        html_url: p.html_url,
        head: p.head,
        base: p.base,
        created_at: p.created_at,
        updated_at: p.updated_at,
        merged_at: p.merged_at ?? null,
        closed_at: p.closed_at ?? null,
        relation: p.epic_relation,
      }));
      res.json({ epicId: epic.id, featureBranch, source: 'agenthub', pulls });
    },
  );

  router.post('/api/projects/:projectId/board/epics', (req: Request, res: Response) => {
    const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
    const parsedEpic = parseBody(CreateEpicRequestSchema, req, res);
    if (!parsedEpic) return;
    const { name, description, color, labels, assignedUserId } = parsedEpic;
    const project = findProject(req.params.projectId as string);
    if (project?.autonomy && !isPersonStart(req)) {
      const decision = agentEpicDecision(stmts, project, {
        action: 'create',
        sessionId: agentCallerSession(req),
      });
      if (decision.outcome === 'refused') return sendEpicStartRefusal(res, decision.refusal);
    }
    const refusal = epicCreateRefusal(
      req as AuthenticatedRequest,
      (id) => stmts.getSession.get(id) as SessionRow | undefined,
      parsedEpic.confirmedByUser,
    );
    if (refusal) {
      return res.status(409).json({ error: refusal, code: EPIC_NEEDS_USER_CONFIRMATION });
    }
    const hasEpicPrBase = parsedEpic.prBaseBranch !== undefined;
    if (hasEpicPrBase) {
      const parsedBranch = parsePrBaseBranchInput(parsedEpic.prBaseBranch);
      if (!parsedBranch.ok) return res.status(400).json({ error: parsedBranch.error });
    }
    const normalizedAssignedUser = normalizeAssignedUserForCreate(req, assignedUserId);
    if (normalizedAssignedUser === 'invalid') {
      return res.status(400).json({ error: 'Invalid assignedUserId' });
    }
    const shouldSetAssignedUser = normalizedAssignedUser !== null;
    const epics = stmts.getKanbanEpics.all(board.id) as KanbanEpicRow[];
    const maxPos = epics.length > 0 ? Math.max(...epics.map((e) => e.position)) + 1 : 0;
    const id = uuidv4();
    stmts.createKanbanEpic.run(
      id,
      board.id,
      name,
      description || null,
      color || '#6366F1',
      maxPos,
      labels ?? null,
    );
    if (hasEpicPrBase) {
      const p = parsePrBaseBranchInput(parsedEpic.prBaseBranch);
      if (p.ok) {
        const row = stmts.getKanbanEpic.get(id) as KanbanEpicRow;
        stmts.updateKanbanEpic.run(
          row.name,
          row.description,
          row.color,
          row.autonomous,
          row.autonomous_interval,
          row.autonomous_max_concurrent,
          row.autonomous_model ?? null,
          row.orchestration_budgets_json ?? null,
          p.value,
          row.labels ?? null,
          id,
        );
      }
    }
    if (shouldSetAssignedUser) {
      stmts.setKanbanEpicAssignedUser.run(normalizedAssignedUser, id);
    }
    const createdEpicFinal = stmts.getKanbanEpic.get(id) as KanbanEpicRow;
    // Auto-link a scoping session to the epic it just created. A scope-from-notes
    // session starts with no `linked_epic_id`; when its agent creates the epic the
    // scoping pane should select it immediately rather than waiting on the
    // client-side board-diff heuristic (SessionScopingModePane). Only fires while
    // the caller session is in scoping mode, has no epic linked yet, and lives on
    // THIS project's board (mirrors PUT /linked-epic's cross-project guard).
    const callerSessionId = resolveCardSessionId(
      req,
      (req.body as { sessionId?: string | null } | undefined)?.sessionId,
    );
    if (callerSessionId) {
      const callerSession = stmts.getSession.get(callerSessionId) as SessionRow | undefined;
      if (
        callerSession &&
        callerSession.session_mode === 'scoping' &&
        !callerSession.linked_epic_id &&
        findAgent(callerSession.agent_id)?.project?.id === req.params.projectId
      ) {
        stmts.updateSessionLinkedEpic.run(id, callerSessionId);
        const updatedSession = stmts.getSession.get(callerSessionId) as SessionRow;
        // Go through `deps.broadcast` (not the destructured `broadcast`) so this
        // session-updated emission is observable via `vi.spyOn(routeDeps,
        // 'broadcast')` — the scoping pane selects the epic off this event.
        deps.broadcast({
          type: 'session-updated',
          session: enrichSessionForClient(updatedSession, stmts),
        });
      }
    }
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json(createdEpicFinal);
  });

  router.put(
    '/api/projects/:projectId/board/epics/:epicId',
    async (req: Request, res: Response) => {
      // The only await in this handler, done before the epic is read so every
      // read and write below runs in one synchronous step and a concurrent
      // update cannot be overwritten by a stale snapshot.
      let defaultBase: string | null = null;
      const rawNextBase = req.body?.prBaseBranch ?? req.body?.pr_base_branch;
      if (needsDefaultBaseForPinning(stmts, req.params.epicId as string, rawNextBase)) {
        const cwd = findProject(req.params.projectId as string)?.cwd;
        defaultBase = cwd ? await resolveDefaultBranch(cwd).catch(() => null) : null;
      }
      const epic = stmts.getKanbanEpic.get(req.params.epicId) as KanbanEpicRow | undefined;
      if (!epic) return res.status(404).json({ error: 'Epic not found' });
      // Epic IDs are global and project access is checked on the URL's project,
      // so refuse an epic from another project's board before any write.
      const { board: epicBoard } = getOrCreateBoard(stmts, req.params.projectId as string);
      if (epic.board_id !== epicBoard.id) {
        return res.status(404).json({ error: 'Epic not found' });
      }
      const parsedEpic = parseBody(UpdateEpicRequestSchema, req, res);
      if (!parsedEpic) return;
      const {
        name,
        description,
        color,
        autonomous,
        autonomousInterval,
        autonomousMaxConcurrent,
        autonomousModel,
        autonomousSendIt,
        orchestrationBudgets,
        labels,
        assignedUserId,
      } = parsedEpic;

      const hasEpicPrBasePut = parsedEpic.prBaseBranch !== undefined;
      const hasLabels = labels !== undefined;
      let nextEpicPrBaseField: string | null | undefined;
      if (hasEpicPrBasePut) {
        const parsedBranch = parsePrBaseBranchInput(parsedEpic.prBaseBranch);
        if (!parsedBranch.ok) return res.status(400).json({ error: parsedBranch.error });
        nextEpicPrBaseField = parsedBranch.value;
      }
      let normalizedAssignedUser: string | null = null;
      if (assignedUserId !== undefined) {
        const normalizedUser = normalizeAssignedUserId(
          assignedUserId,
          loadRequestAssignableUsers(req),
        );
        if (normalizedUser === 'invalid') {
          return res.status(400).json({ error: 'Invalid assignedUserId' });
        }
        normalizedAssignedUser = normalizedUser;
      }

      const startsEpic = !!(autonomous && !epic.autonomous);
      const epicProject = findProject(req.params.projectId as string);
      const agentStart = startsEpic && epicProject ? agentStartOf(req, epicProject) : null;
      if (agentStart && epicProject) {
        const refusal = agentEpicStartRefusal(stmts, epicProject, epic, agentStart.sessionId);
        if (refusal) return sendEpicStartRefusal(res, refusal);
      }

      const previousEpicBase = epic.pr_base_branch?.trim() || null;
      if (hasEpicPrBasePut && (nextEpicPrBaseField ?? null) !== previousEpicBase) {
        // Workers already running keep the base they were cut from. When that
        // base cannot be named, refuse the change rather than move them.
        const previousBase = previousEpicBase ?? defaultBase;
        if (!previousBase && epicWorkersFollowingEpicBase(stmts, epic).length > 0) {
          return res.status(409).json({
            error:
              "Could not read the project's default branch, so running workers could not keep their current base. Try again, or set the target once no cards are in progress.",
          });
        }
        try {
          pinEpicWorkersToPreviousBase(stmts, epic, previousBase);
        } catch (err) {
          console.warn(`[board] could not pin running workers of epic ${epic.id}:`, err);
          return res.status(500).json({
            error:
              'Could not keep running workers on their current base; the target was not changed.',
          });
        }
      }

      const nextAutonomousModel =
        autonomousModel !== undefined
          ? autonomousModel && String(autonomousModel).trim()
            ? String(autonomousModel).trim()
            : null
          : epic.autonomous_model;

      let nextOrchestrationJson: string | null =
        (epic as { orchestration_budgets_json?: string | null }).orchestration_budgets_json ?? null;
      if (orchestrationBudgets !== undefined) {
        if (orchestrationBudgets === null) {
          nextOrchestrationJson = null;
        } else if (typeof orchestrationBudgets === 'object' && orchestrationBudgets !== null) {
          const sanitized = sanitizeOrchestrationBudgetsPartial(orchestrationBudgets);
          nextOrchestrationJson = sanitized ? JSON.stringify(sanitized) : null;
        }
      }

      // NOTE: enabling autonomous on this epic no longer disables any other epic
      // on the board. A board may run multiple epics autonomously at once; each is
      // dispatched independently by the autonomous loop (see `runAutonomousLoop`).

      // Stamp the user who flipped autonomous on, so
      // `resolveAutonomousOwnerUserId` can fall back to them when an
      // autonomous-dispatched card lacks card-level owner signals.
      // Only fires on a 0 → 1 transition; a no-op rewrite (autonomous=1
      // → 1) keeps the original enabler so we don't churn the column
      // every time the UI saves the epic for an unrelated field change.
      if (startsEpic) {
        const enablerId = resolveOwnerUserId(req as AuthenticatedRequest) ?? localAutomationOwner();
        if (enablerId) {
          stmts.setEpicAutonomousEnabledBy.run(enablerId, req.params.epicId);
          ensureOrchestratedEpicManager(
            req.params.projectId as string,
            req.params.epicId as string,
            enablerId,
          );
          // On a self-running project the manager's next wake moves it to the owner.
          if (!epicProject || !automaticWorkOwner(epicProject)) {
            handOverEpicManager(req.params.epicId as string, enablerId);
          }
        }
        if (epicProject) {
          recordEpicStart(epicProject, epic.id, {
            approvedBy: isPersonStart(req) ? enablerId : null,
            agent: epicIsRunning(stmts, epic) ? undefined : agentStart,
          });
        }
      }

      stmts.updateKanbanEpic.run(
        name ?? epic.name,
        description ?? epic.description,
        color ?? epic.color,
        autonomous ?? epic.autonomous,
        autonomousInterval ?? epic.autonomous_interval,
        autonomousMaxConcurrent ?? epic.autonomous_max_concurrent,
        nextAutonomousModel,
        nextOrchestrationJson,
        hasEpicPrBasePut ? (nextEpicPrBaseField ?? null) : (epic.pr_base_branch ?? null),
        hasLabels ? (labels ?? null) : (epic.labels ?? null),
        req.params.epicId,
      );

      // "Auto Merge" override is persisted via a standalone setter so the main
      // updateKanbanEpic call sites stay untouched. Only write when the payload
      // explicitly carried the field; omitting it preserves the stored value.
      if (autonomousSendIt !== undefined) {
        stmts.setEpicAutonomousSendIt.run(autonomousSendIt ? 1 : 0, req.params.epicId);
      }

      if (assignedUserId !== undefined) {
        stmts.setKanbanEpicAssignedUser.run(normalizedAssignedUser, req.params.epicId);
      }

      const updatedEpic = stmts.getKanbanEpic.get(req.params.epicId) as KanbanEpicRow;
      scheduleAutonomousEpic(req.params.projectId as string, updatedEpic);

      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      res.json(updatedEpic);
    },
  );

  router.post(
    '/api/projects/:projectId/board/epics/:epicId/assign-lead-to-cards',
    (req: Request, res: Response) => {
      const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
      const epic = stmts.getKanbanEpic.get(req.params.epicId) as KanbanEpicRow | undefined;
      if (!epic || epic.board_id !== board.id) {
        return res.status(404).json({ error: 'Epic not found' });
      }

      const leadUserId = epic.assigned_user_id;
      if (!leadUserId) {
        return res.status(400).json({ error: 'Epic has no lead user assigned' });
      }

      const authedReq = req as AuthenticatedRequest;
      const callerId = resolveOwnerUserId(authedReq);
      const isSelf = !!callerId && callerId === leadUserId;
      const isLocalBypass = !!authedReq.authLocalOrgBypass;
      if (!isSelf && !isLocalBypass) {
        return res
          .status(403)
          .json({ error: 'Only the epic lead user can assign themselves to cards' });
      }

      const result = stmts.setKanbanCardsAssignedUserByEpic.run(leadUserId, req.params.epicId);
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      res.json({ updatedCount: result.changes });
    },
  );

  router.get('/api/projects/:projectId/board/card-templates', (req: Request, res: Response) => {
    const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
    const rows = stmts.getKanbanCardTemplates.all(board.id) as KanbanCardTemplateRow[];
    res.json(rows.map(templateRowToClient));
  });

  router.post('/api/projects/:projectId/board/card-templates', (req: Request, res: Response) => {
    const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
    const parsed = parseBody(CreateCardTemplateRequestSchema, req, res);
    if (!parsed) return;
    const name = parsed.name.trim();
    if (!name) return res.status(400).json({ error: 'Template name is required' });
    const epicId = resolveTemplateEpicId(stmts, board.id, parsed.epicId);
    if (epicId === 'invalid') return res.status(400).json({ error: 'Invalid epicId' });
    const id = uuidv4();
    const priority = normalizeTemplatePriority(parsed.priority);
    stmts.createKanbanCardTemplate.run(
      id,
      board.id,
      name,
      parsed.title?.trim() || '',
      parsed.description ?? null,
      priority,
      parsed.labels ?? null,
      epicId,
      0,
    );
    const row = stmts.getKanbanCardTemplate.get(id) as KanbanCardTemplateRow;
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json(templateRowToClient(row));
  });

  router.put(
    '/api/projects/:projectId/board/card-templates/:templateId',
    (req: Request, res: Response) => {
      const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
      const existing = stmts.getKanbanCardTemplate.get(req.params.templateId) as
        | KanbanCardTemplateRow
        | undefined;
      if (!existing || existing.board_id !== board.id) {
        return res.status(404).json({ error: 'Template not found' });
      }
      const parsed = parseBody(UpdateCardTemplateRequestSchema, req, res);
      if (!parsed) return;
      let nextName = existing.name;
      if (parsed.name !== undefined) {
        nextName = parsed.name.trim();
        if (!nextName) return res.status(400).json({ error: 'Template name is required' });
      }
      let nextEpicId = existing.epic_id;
      if (parsed.epicId !== undefined) {
        const resolved = resolveTemplateEpicId(stmts, board.id, parsed.epicId);
        if (resolved === 'invalid') return res.status(400).json({ error: 'Invalid epicId' });
        nextEpicId = resolved;
      }
      const priority = normalizeTemplatePriority(parsed.priority ?? existing.priority);
      stmts.updateKanbanCardTemplate.run(
        nextName,
        parsed.title !== undefined ? parsed.title.trim() : existing.title,
        parsed.description !== undefined ? parsed.description : existing.description,
        priority,
        parsed.labels !== undefined ? parsed.labels : existing.labels,
        nextEpicId,
        existing.id,
      );
      const row = stmts.getKanbanCardTemplate.get(existing.id) as KanbanCardTemplateRow;
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      res.json(templateRowToClient(row));
    },
  );

  router.delete(
    '/api/projects/:projectId/board/card-templates/:templateId',
    (req: Request, res: Response) => {
      const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
      const existing = stmts.getKanbanCardTemplate.get(req.params.templateId) as
        | KanbanCardTemplateRow
        | undefined;
      if (!existing || existing.board_id !== board.id) {
        return res.status(404).json({ error: 'Template not found' });
      }
      stmts.deleteKanbanCardTemplate.run(existing.id);
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      res.json({ ok: true });
    },
  );

  router.delete('/api/projects/:projectId/board/epics/:epicId', (req: Request, res: Response) => {
    const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
    const epic = stmts.getKanbanEpic.get(req.params.epicId) as KanbanEpicRow | undefined;
    if (!epic || epic.board_id !== board.id) {
      return res.status(404).json({ error: 'Epic not found' });
    }
    const epicCards = stmts.getKanbanCardsByEpic.all(req.params.epicId) as KanbanCardRow[];
    for (const card of epicCards) {
      stmts.updateKanbanCardEpic.run(null, card.id);
      stmts.updateKanbanCardPhase.run(null, card.id);
    }
    stmts.clearKanbanCardTemplateEpic.run(board.id, req.params.epicId);
    stmts.deleteKanbanEpic.run(req.params.epicId);
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json({ ok: true });
  });

  // Planning: no new cards start. The manager stays linked and workers already
  // running keep going; Run phase (or turning the epic on) resumes dispatch.
  router.post(
    '/api/projects/:projectId/board/epics/:epicId/planning',
    (req: Request, res: Response) => {
      const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
      const epic = stmts.getKanbanEpic.get(req.params.epicId) as KanbanEpicRow | undefined;
      if (!epic || epic.board_id !== board.id) {
        return res.status(404).json({ error: 'Epic not found' });
      }
      pauseEpicDispatch(
        {
          stmts,
          db: getDb(),
          broadcast,
          rescheduleEpic: scheduleAutonomousEpic,
          reschedulePhase: scheduleAutonomousPhase,
          pauseManager: (epicId) => getEpicManager()?.pause(epicId),
        },
        epic.id,
      );
      clearEpicPlanApproval(findProject(req.params.projectId as string), epic.id);
      const updated = (stmts.getKanbanEpics.all(board.id) as KanbanEpicRow[]).find(
        (e) => e.id === epic.id,
      );
      res.json(updated ?? stmts.getKanbanEpic.get(epic.id));
    },
  );

  // Planning on: this session scopes the epic. Planning off: the same session
  // becomes the manager and the first phase starts. No second chat is opened.
  router.post(
    '/api/projects/:projectId/board/epics/:epicId/session-planning',
    async (req: Request, res: Response) => {
      const parsed = parseBody(EpicSessionPlanningRequestSchema, req, res);
      if (!parsed) return;
      const ownerUserId = resolveActingUserId(req, parsed.sessionId) ?? localAutomationOwner();
      if (!ownerUserId) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      // Project membership is not enough: only the session's owner may flip
      // its planning state or make it an epic manager.
      if (!userOwnsSession(req as AuthenticatedRequest, parsed.sessionId)) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const result = await setEpicSessionPlanning(
        {
          stmts,
          broadcast,
          findProject,
          agentProjectId: (agentId) => findAgent(agentId)?.project.id ?? null,
        },
        {
          projectId: req.params.projectId as string,
          epicId: req.params.epicId as string,
          sessionId: parsed.sessionId,
          planning: parsed.planning,
          ownerUserId,
          startedByPerson: isPersonStart(req),
          agentSessionId: agentCallerSession(req),
        },
      );
      if (!result.ok) return sendEpicStartRefusal(res, result);
      const { ok: _ok, ...body } = result;
      res.json(body);
    },
  );

  // The Start epic card: turns planning off in an Epic mode session and starts
  // its linked epic. Clients only know the session, so the project and epic
  // are resolved here.
  router.post('/api/sessions/:sessionId/start-epic', async (req: Request, res: Response) => {
    const sessionId = req.params.sessionId as string;
    const ownerUserId = resolveActingUserId(req, sessionId) ?? localAutomationOwner();
    if (!ownerUserId) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!userOwnsSession(req as AuthenticatedRequest, sessionId)) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!session || session.deleted_at) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const projectId = findAgent(session.agent_id)?.project.id;
    if (!projectId) return res.status(404).json({ error: 'Session not found' });
    if (!session.linked_epic_id) {
      return res
        .status(400)
        .json({ error: 'Link an epic before starting it', code: 'no_linked_epic' });
    }
    const result = await setEpicSessionPlanning(
      {
        stmts,
        broadcast,
        findProject,
        agentProjectId: (agentId) => findAgent(agentId)?.project.id ?? null,
      },
      {
        projectId,
        epicId: session.linked_epic_id,
        sessionId,
        planning: false,
        ownerUserId,
        startedByPerson: isPersonStart(req),
        agentSessionId: agentCallerSession(req),
      },
    );
    if (!result.ok) return sendEpicStartRefusal(res, result);
    const { ok: _ok, ...body } = result;
    res.json(body);
  });

  router.get('/api/projects/:projectId/board/phases', (req: Request, res: Response) => {
    const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
    res.json(stmts.getKanbanPhases.all(board.id));
  });

  router.post('/api/projects/:projectId/board/phases', (req: Request, res: Response) => {
    const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
    const parsed = parseBody(CreatePhaseRequestSchema, req, res);
    if (!parsed) return;
    const { epicId, name, description, autonomousModel, agentId } = parsed;
    const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
    if (!epic || epic.board_id !== board.id) {
      return res.status(404).json({ error: 'Epic not found' });
    }
    let defaultAgentModel: string | null = null;
    if (agentId) {
      const found = findAgent(agentId);
      if (!found || found.project.id !== req.params.projectId) {
        return res.status(400).json({ error: 'agentId does not belong to this project' });
      }
      defaultAgentModel = defaultPhaseAutonomousModelForAgent(
        config,
        found,
        resolveOwnerUserId(req as AuthenticatedRequest),
      );
    }
    const existing = stmts.getKanbanPhasesByEpic.all(epicId) as KanbanPhaseRow[];
    const maxPos = existing.length > 0 ? Math.max(...existing.map((p) => p.position)) + 1 : 0;
    const id = uuidv4();
    stmts.createKanbanPhase.run(id, epicId, board.id, name, description || null, maxPos);
    const defaultPhaseModel = defaultAgentModel;
    const nextAutonomousModel =
      autonomousModel !== undefined
        ? autonomousModel && String(autonomousModel).trim()
          ? String(autonomousModel).trim()
          : null
        : defaultPhaseModel;
    if (autonomousModel !== undefined || nextAutonomousModel) {
      const created = stmts.getKanbanPhase.get(id) as KanbanPhaseRow;
      stmts.updateKanbanPhase.run(
        created.name,
        created.description,
        created.autonomous,
        created.autonomous_interval,
        created.autonomous_max_concurrent,
        nextAutonomousModel,
        created.autonomous_send_it ?? 1,
        id,
      );
    }
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json(stmts.getKanbanPhase.get(id));
  });

  router.put('/api/projects/:projectId/board/phases/:phaseId', (req: Request, res: Response) => {
    const phase = stmts.getKanbanPhase.get(req.params.phaseId) as KanbanPhaseRow | undefined;
    if (!phase) return res.status(404).json({ error: 'Phase not found' });
    // Phase IDs are global; scope the lookup to the URL's project so a caller
    // can't update (or `scheduleAutonomousPhase` under) a foreign project's
    // phase through any project URL.
    const { board: phaseBoard } = getOrCreateBoard(stmts, req.params.projectId as string);
    if (phase.board_id !== phaseBoard.id) {
      return res.status(404).json({ error: 'Phase not found' });
    }
    const parsed = parseBody(UpdatePhaseRequestSchema, req, res);
    if (!parsed) return;
    const {
      name,
      description,
      autonomous,
      autonomousInterval,
      autonomousMaxConcurrent,
      autonomousModel,
      autonomousSendIt,
    } = parsed;

    const nextAutonomousModel =
      autonomousModel !== undefined
        ? autonomousModel && String(autonomousModel).trim()
          ? String(autonomousModel).trim()
          : null
        : phase.autonomous_model;

    const turningAutonomousOn = !!(autonomous && !phase.autonomous);
    if (turningAutonomousOn) {
      const enablerId = resolveOwnerUserId(req as AuthenticatedRequest) ?? localAutomationOwner();
      if (enablerId) {
        stmts.setPhaseAutonomousEnabledBy.run(enablerId, req.params.phaseId);
      }
    }

    stmts.updateKanbanPhase.run(
      name ?? phase.name,
      description ?? phase.description,
      autonomous ?? phase.autonomous,
      autonomousInterval ?? phase.autonomous_interval,
      autonomousMaxConcurrent ?? phase.autonomous_max_concurrent,
      nextAutonomousModel,
      // `?? `, not `||`: a deliberate opt-out (autonomousSendIt === 0) must be
      // written, not treated as "unset" and reverted to the stored value.
      autonomousSendIt ?? phase.autonomous_send_it ?? 0,
      req.params.phaseId,
    );

    const turningAutonomousOff = autonomous !== undefined && !autonomous;
    if (turningAutonomousOff) {
      stmts.setPhaseAutonomousRunning.run(0, req.params.phaseId);
    }

    const updatedPhase = stmts.getKanbanPhase.get(req.params.phaseId) as KanbanPhaseRow;
    // Saving phase settings does not start dispatch — only POST .../run does.
    // If the phase is already running, reschedule so interval/concurrency changes apply.
    scheduleAutonomousPhase(req.params.projectId as string, updatedPhase);
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json(updatedPhase);
  });

  router.post(
    '/api/projects/:projectId/board/phases/:phaseId/run',
    async (req: Request, res: Response) => {
      try {
        const enablerId = resolveOwnerUserId(req as AuthenticatedRequest) ?? localAutomationOwner();
        const project = findProject(req.params.projectId as string);
        const agentStart = project ? agentStartOf(req, project) : null;
        const epic = agentStart
          ? epicOfPhase(req.params.projectId as string, req.params.phaseId as string)
          : null;
        if (project && agentStart && epic) {
          const refusal = agentEpicStartRefusal(stmts, project, epic, agentStart.sessionId);
          if (refusal) return sendEpicStartRefusal(res, refusal);
        }
        await startAutonomousPhase(
          req.params.projectId as string,
          req.params.phaseId as string,
          enablerId,
          { startedByPerson: isPersonStart(req), startedByAgent: agentStart },
        );
        const phase = stmts.getKanbanPhase.get(req.params.phaseId) as KanbanPhaseRow;
        broadcast({ type: 'kanban_update', projectId: req.params.projectId });
        res.json(phase);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: msg });
      }
    },
  );

  router.post(
    '/api/projects/:projectId/board/phases/:phaseId/stop',
    (req: Request, res: Response) => {
      try {
        const phase = stopAutonomousPhase(
          req.params.projectId as string,
          req.params.phaseId as string,
        );
        res.json(phase);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(400).json({ error: msg });
      }
    },
  );

  router.delete('/api/projects/:projectId/board/phases/:phaseId', (req: Request, res: Response) => {
    const phase = stmts.getKanbanPhase.get(req.params.phaseId) as KanbanPhaseRow | undefined;
    if (!phase) return res.status(404).json({ error: 'Phase not found' });
    // Same project-scope guard as the PUT: never mutate a foreign project's
    // phase through this project's URL.
    const { board: phaseBoard } = getOrCreateBoard(stmts, req.params.projectId as string);
    if (phase.board_id !== phaseBoard.id) {
      return res.status(404).json({ error: 'Phase not found' });
    }
    const phaseCards = stmts.getKanbanCardsByPhase.all(req.params.phaseId) as KanbanCardRow[];
    for (const card of phaseCards) {
      stmts.updateKanbanCardPhase.run(null, card.id);
    }
    stmts.deleteKanbanPhase.run(req.params.phaseId);
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json({ ok: true });
  });

  router.post('/api/projects/:projectId/board/phases/reorder', (req: Request, res: Response) => {
    const project = findProject(req.params.projectId as string);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const parsed = parseBody(ReorderPhasesRequestSchema, req, res);
    if (!parsed) return;
    const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
    const epic = stmts.getKanbanEpic.get(parsed.epicId) as KanbanEpicRow | undefined;
    if (!epic || epic.board_id !== board.id) {
      return res.status(404).json({ error: 'Epic not found' });
    }

    const phases = stmts.getKanbanPhasesByEpic.all(parsed.epicId) as KanbanPhaseRow[];
    const explicit = parsed.phaseIds != null;
    const auto = parsed.sortByDependencies === true;
    // Exactly one ordering source: an explicit permutation, or server-side
    // topological sort. Both (or neither) is ambiguous.
    if (explicit === auto) {
      return res.status(400).json({
        error: 'Provide exactly one of phaseIds (explicit order) or sortByDependencies (auto)',
      });
    }

    let orderedIds: string[];
    if (auto) {
      // Derive the dependency order from the epic's card blocker graph. Cards
      // outside these phases and intra-phase edges are ignored by the sorter.
      const epicCards = stmts.getKanbanCardsByEpic.all(parsed.epicId) as KanbanCardRow[];
      const cardIds = new Set(epicCards.map((c) => c.id));
      const blockerRows = stmts.getBlockersForBoard.all(board.id) as Array<{
        card_id: string;
        blocked_by_card_id: string;
      }>;
      const edges = blockerRows.filter((r) => cardIds.has(r.card_id));
      try {
        orderedIds = topologicallySortPhaseIds(
          phases.map((p) => ({ id: p.id, position: p.position })),
          epicCards.map((c) => ({ id: c.id, phase_id: c.phase_id ?? null })),
          edges,
        );
      } catch (err) {
        if (err instanceof PhaseCycleError) {
          return res.status(409).json({ error: 'cycle', phaseIds: err.cyclePhaseIds });
        }
        throw err;
      }
    } else {
      orderedIds = parsed.phaseIds as string[];
      const phaseById = new Map(phases.map((p) => [p.id, p]));
      const uniqueIds = new Set(orderedIds);
      if (uniqueIds.size !== orderedIds.length) {
        return res.status(400).json({ error: 'phaseIds must not contain duplicates' });
      }
      if (orderedIds.length !== phases.length || orderedIds.some((id) => !phaseById.has(id))) {
        return res.status(400).json({
          error: "phaseIds must include every one of the epic's phases exactly once",
        });
      }
    }

    const reorder = getDb().transaction((ids: string[]) => {
      for (const [position, phaseId] of ids.entries()) {
        stmts.setKanbanPhasePosition.run(position, phaseId);
      }
      return stmts.getKanbanPhasesByEpic.all(parsed.epicId) as KanbanPhaseRow[];
    });
    const nextPhases = reorder(orderedIds);
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json(nextPhases);
  });

  router.post('/api/projects/:projectId/board/spec-items', (req: Request, res: Response) => {
    const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
    const parsed = parseBody(CreateSpecItemRequestSchema, req, res);
    if (!parsed) return;
    const { epicId, tag, title, decision, phaseId, createSpikeCard } = parsed;
    const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
    if (!epic || epic.board_id !== board.id) {
      return res.status(404).json({ error: 'Epic not found' });
    }
    // Honor an explicit initial status. Creating a `chosen` item requires a
    // real decision (same gate as the update path) — otherwise the open-spec
    // dispatch gate would be cleared with no decision context for workers.
    const createStatus = normalizeSpecItemStatus(parsed.status);
    const trimmedDecision = decision?.trim() || null;
    if (createStatus === 'chosen' && !trimmedDecision) {
      return res
        .status(400)
        .json({ error: 'A non-empty decision is required to create a spec item as chosen' });
    }
    // Normalize a blank/whitespace phaseId to NULL up front (matching the
    // card / linked-epic paths) so we never both skip validation AND persist
    // an empty string as an invalid phase reference.
    const normalizedPhaseId =
      phaseId != null && String(phaseId).trim() ? String(phaseId).trim() : null;
    // A supplied phase must be on this board AND belong to the spec item's
    // epic. Otherwise `createSpikeCard` would stamp a foreign/unrelated
    // `phase_id` on a card created on this board, and another project's phase
    // runner could later pick it up via `getKanbanCardsByPhase`.
    if (normalizedPhaseId) {
      const phase = stmts.getKanbanPhase.get(normalizedPhaseId) as KanbanPhaseRow | undefined;
      if (!phase || phase.board_id !== board.id || String(phase.epic_id) !== String(epicId)) {
        return res.status(400).json({ error: 'phaseId is not a valid phase of this epic' });
      }
    }
    const existing = stmts.getKanbanSpecItemsByEpic.all(epicId) as KanbanEpicSpecItemRow[];
    const maxPos = existing.length > 0 ? Math.max(...existing.map((s) => s.position)) + 1 : 0;
    const id = uuidv4();
    stmts.createKanbanSpecItem.run(
      id,
      epicId,
      board.id,
      normalizedPhaseId,
      tag.trim(),
      title.trim(),
      trimmedDecision,
      createStatus,
      maxPos,
    );
    let specItem = stmts.getKanbanSpecItem.get(id) as KanbanEpicSpecItemRow;
    // Only spike an *undecided* item — a spec created already `chosen` has its
    // decision and doesn't need a research spike.
    if (createSpikeCard === true && createStatus !== 'chosen') {
      createSpikeCardForSpecItem(stmts, {
        boardId: board.id,
        epicId,
        phaseId: normalizedPhaseId,
        specItem,
      });
      specItem = stmts.getKanbanSpecItem.get(id) as KanbanEpicSpecItemRow;
    }
    broadcast({ type: 'kanban_update', projectId: req.params.projectId });
    res.json(specItem);
  });

  router.put(
    '/api/projects/:projectId/board/spec-items/:specItemId',
    (req: Request, res: Response) => {
      const specItem = stmts.getKanbanSpecItem.get(req.params.specItemId) as
        | KanbanEpicSpecItemRow
        | undefined;
      if (!specItem) return res.status(404).json({ error: 'Spec item not found' });
      const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
      if (specItem.board_id !== board.id) {
        return res.status(404).json({ error: 'Spec item not found' });
      }
      const parsed = parseBody(UpdateSpecItemRequestSchema, req, res);
      if (!parsed) return;
      // Normalize a blank/whitespace phaseId to NULL (an explicit clear),
      // matching the create path — never persist an empty-string phase ref.
      const nextPhaseId =
        parsed.phaseId !== undefined
          ? String(parsed.phaseId ?? '').trim() || null
          : (specItem.phase_id ?? null);
      // A supplied phase must stay on this board AND belong to the spec item's
      // epic, mirroring the create path — a foreign/cross-epic phase here would
      // be inherited by the spike card and dispatched under the wrong scope.
      if (parsed.phaseId !== undefined && nextPhaseId) {
        const phase = stmts.getKanbanPhase.get(nextPhaseId) as KanbanPhaseRow | undefined;
        if (
          !phase ||
          phase.board_id !== board.id ||
          String(phase.epic_id) !== String(specItem.epic_id)
        ) {
          return res.status(400).json({ error: 'phaseId is not a valid phase of this epic' });
        }
      }
      const nextStatus =
        parsed.status !== undefined ? normalizeSpecItemStatus(parsed.status) : specItem.status;
      // The effective decision after this update — either the (trimmed) value
      // in the body or the already-stored one.
      const nextDecision =
        parsed.decision !== undefined ? parsed.decision?.trim() || null : specItem.decision;
      // Locking a spec to `chosen` clears the open-spec dispatch gate, so a
      // worker must inherit a real decision. Refuse the transition when the
      // effective decision is empty.
      if (nextStatus === 'chosen' && !(nextDecision && String(nextDecision).trim())) {
        return res
          .status(400)
          .json({ error: 'A non-empty decision is required to mark a spec item chosen' });
      }
      const resolvedSessionId =
        parsed.resolvedSessionId !== undefined
          ? parsed.resolvedSessionId
          : nextStatus === 'chosen' && specItem.status !== 'chosen'
            ? ((req.headers['x-session-id'] as string | undefined) ?? specItem.resolved_session_id)
            : specItem.resolved_session_id;
      stmts.updateKanbanSpecItem.run(
        parsed.tag?.trim() ?? specItem.tag,
        parsed.title?.trim() ?? specItem.title,
        nextDecision,
        nextStatus,
        nextPhaseId,
        parsed.position ?? specItem.position,
        resolvedSessionId ?? null,
        req.params.specItemId,
      );
      const updated = stmts.getKanbanSpecItem.get(req.params.specItemId) as KanbanEpicSpecItemRow;
      if (nextStatus === 'chosen') {
        completeSpikeCardForSpecItem(stmts, updated);
      }
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      res.json(updated);
    },
  );

  router.post(
    '/api/projects/:projectId/board/spec-items/:specItemId/decide-for-me',
    async (req: Request, res: Response) => {
      const specItem = stmts.getKanbanSpecItem.get(req.params.specItemId) as
        | KanbanEpicSpecItemRow
        | undefined;
      if (!specItem) return res.status(404).json({ error: 'Spec item not found' });
      const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
      if (specItem.board_id !== board.id) {
        return res.status(404).json({ error: 'Spec item not found' });
      }
      if (specItem.status === 'chosen') {
        return res.status(400).json({ error: 'Spec decision is already locked' });
      }

      const parsed = parseBody(DecideForMeRequestSchema, req, res);
      if (!parsed) return;

      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const ownerUserId = resolveActingUserId(req, parsed.sessionId);
      if (!ownerUserId) {
        return res.status(401).json({ error: 'Authentication required to run Decide for me' });
      }

      let found = parsed.agentId ? findAgent(parsed.agentId) : null;
      // An explicitly chosen agent must belong to THIS project. `findAgent` is
      // a global lookup, so without this a caller could start a scoping session
      // for this project's spec item under a foreign project's agent, mixing
      // session ownership/visibility and project context.
      if (parsed.agentId && (!found || found.project?.id !== project.id)) {
        return res.status(400).json({ error: 'agentId does not belong to this project' });
      }
      if (!found) {
        const pick = pickDefaultDecideAgent(project);
        if (!pick) return res.status(400).json({ error: 'No agent available for this project' });
        found = findAgent(pick.id);
      }
      if (!found) return res.status(404).json({ error: 'Agent not found' });
      const { agent } = found;
      if (isQaAgent(agent)) return res.status(403).json(QA_AGENT_CHAT_REFUSAL);

      if (specItem.resolved_session_id) {
        const existing = stmts.getSession.get(specItem.resolved_session_id) as
          | SessionRow
          | undefined;
        if (existing && existing.state === 'working') {
          return res.json({
            sessionId: existing.id,
            agentId: existing.agent_id,
            specItem,
          });
        }
      }

      const sessionId = crypto.randomUUID();
      const { engine, model: resolvedModel } = resolveEffectiveEngineAndModel(config, {
        agentId: agent.id,
        agentEngine: agent.engine || 'claude-code',
        agentModel: agent.model ?? null,
        ownerUserId,
      });

      stmts.createSession.run(
        sessionId,
        agent.id,
        `Decide: ${specItem.title}`,
        engine,
        resolvedModel,
        0,
        0,
        1,
      );
      stmts.updateSessionMode.run('scoping', sessionId);
      stmts.updateSessionLinkedEpic.run(specItem.epic_id, sessionId);
      stmts.updateSessionLinkedSpecItem.run(specItem.id, sessionId);
      markSessionFinalizeAutomation(stmts, sessionId, 'manual');
      setSessionOwner(sessionId, ownerUserId);

      stmts.updateKanbanSpecItem.run(
        specItem.tag,
        specItem.title,
        specItem.decision,
        specItem.status,
        specItem.phase_id,
        specItem.position,
        sessionId,
        specItem.id,
      );

      const context = buildDecideForMeSessionContext({
        specItem,
        projectId: req.params.projectId as string,
        projectName: project.name,
      });

      handleChat(null, {
        type: 'chat',
        agentId: agent.id,
        sessionId,
        content: context,
        hookSpecificOutput: { sessionTitle: `Decide: ${specItem.title}` },
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[DecideForMe] handleChat failed for session ${sessionId}:`, msg);
      });

      const sessionRow = stmts.getSession.get(sessionId) as SessionRow;
      broadcast({
        type: 'session_created',
        agentId: agent.id,
        session: enrichSessionForClient(sessionRow, stmts),
      });
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });

      const refreshed = stmts.getKanbanSpecItem.get(specItem.id) as KanbanEpicSpecItemRow;
      res.json({ sessionId, agentId: agent.id, specItem: refreshed });
    },
  );

  // Open a scoping-mode session pre-linked to an epic. Unlike Decide for me,
  // this does NOT auto-send a kickoff message — the session is created empty so
  // the user can type their own request. The scoping preamble (chat.ts) injects
  // the epic, its phases, spec items, and locked decisions on the first turn, so
  // the agent already knows which epic without being told.
  router.post(
    '/api/projects/:projectId/board/epics/:epicId/scope',
    async (req: Request, res: Response) => {
      const epic = stmts.getKanbanEpic.get(req.params.epicId) as KanbanEpicRow | undefined;
      if (!epic) return res.status(404).json({ error: 'Epic not found' });
      const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
      if (epic.board_id !== board.id) {
        return res.status(404).json({ error: 'Epic not found' });
      }

      const parsed = parseBody(ScopeEpicRequestSchema, req, res);
      if (!parsed) return;

      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const ownerUserId = resolveOwnerUserId(req as AuthenticatedRequest);
      if (!ownerUserId) {
        return res.status(401).json({ error: 'Authentication required to scope an epic' });
      }

      let found = parsed.agentId ? findAgent(parsed.agentId) : null;
      // An explicitly chosen agent must belong to THIS project — `findAgent` is a
      // global lookup, so without this guard a caller could open a scoping session
      // for this project's epic under a foreign project's agent.
      if (parsed.agentId && (!found || found.project?.id !== project.id)) {
        return res.status(400).json({ error: 'agentId does not belong to this project' });
      }
      if (!found) {
        const pick = pickDefaultDecideAgent(project);
        if (!pick) return res.status(400).json({ error: 'No agent available for this project' });
        found = findAgent(pick.id);
      }
      if (!found) return res.status(404).json({ error: 'Agent not found' });
      const { agent } = found;
      if (isQaAgent(agent)) return res.status(403).json(QA_AGENT_CHAT_REFUSAL);

      const sessionId = crypto.randomUUID();
      const { engine, model: resolvedModel } = resolveEffectiveEngineAndModel(config, {
        agentId: agent.id,
        agentEngine: agent.engine || 'claude-code',
        agentModel: agent.model ?? null,
        ownerUserId,
      });

      const sessionTitle = `Epic: ${epic.name}`;
      stmts.createSession.run(sessionId, agent.id, sessionTitle, engine, resolvedModel, 0, 0, 1);
      stmts.updateSessionMode.run('scoping', sessionId);
      stmts.setSessionEpicPlanning.run(1, sessionId);
      stmts.updateSessionLinkedEpic.run(epic.id, sessionId);
      markSessionFinalizeAutomation(stmts, sessionId, 'manual');
      setSessionOwner(sessionId, ownerUserId);

      const sessionRow = stmts.getSession.get(sessionId) as SessionRow;
      broadcast({
        type: 'session_created',
        agentId: agent.id,
        session: enrichSessionForClient(sessionRow, stmts),
      });

      res.json({ sessionId, agentId: agent.id });
    },
  );

  // Open a scoping-mode session seeded with free-form note content (a whole
  // note or a single heading-scoped block). Unlike the epic-linked scope route,
  // this is NOT tied to an existing epic and DOES auto-send a kickoff message so
  // the agent immediately turns the captured notes into an Epic → Phases →
  // Tickets structure. The scoping-mode preamble (chat.ts) still injects the
  // hierarchy contract and rules on the first turn.
  router.post(
    '/api/projects/:projectId/board/scope-from-notes',
    async (req: Request, res: Response) => {
      const parsed = parseBody(ScopeFromNotesRequestSchema, req, res);
      if (!parsed) return;

      // Auth before existence: check authentication (401) before revealing
      // whether the project exists (404), so an unauthenticated caller can't
      // probe project ids.
      const ownerUserId = resolveOwnerUserId(req as AuthenticatedRequest);
      if (!ownerUserId) {
        return res.status(401).json({ error: 'Authentication required to scope notes' });
      }

      const project = findProject(req.params.projectId as string);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      let found = parsed.agentId ? findAgent(parsed.agentId) : null;
      // An explicitly chosen agent must belong to THIS project — `findAgent` is
      // a global lookup, so without this guard a caller could open a scoping
      // session for this project under a foreign project's agent.
      if (parsed.agentId && (!found || found.project?.id !== project.id)) {
        return res.status(400).json({ error: 'agentId does not belong to this project' });
      }
      if (!found) {
        const pick = pickDefaultDecideAgent(project);
        if (!pick) return res.status(400).json({ error: 'No agent available for this project' });
        found = findAgent(pick.id);
      }
      if (!found) return res.status(404).json({ error: 'Agent not found' });
      const { agent } = found;
      if (isQaAgent(agent)) return res.status(403).json(QA_AGENT_CHAT_REFUSAL);

      const sessionId = crypto.randomUUID();
      const { engine, model: resolvedModel } = resolveEffectiveEngineAndModel(config, {
        agentId: agent.id,
        agentEngine: agent.engine || 'claude-code',
        agentModel: agent.model ?? null,
        ownerUserId,
      });

      const rawTitle = (parsed.title ?? '').trim();
      const sessionTitle = rawTitle ? `Epic: ${rawTitle}` : 'Epic: notes';
      stmts.createSession.run(sessionId, agent.id, sessionTitle, engine, resolvedModel, 0, 0, 1);
      stmts.updateSessionMode.run('scoping', sessionId);
      stmts.setSessionEpicPlanning.run(1, sessionId);
      markSessionFinalizeAutomation(stmts, sessionId, 'manual');
      setSessionOwner(sessionId, ownerUserId);

      const kickoff = buildNoteScopingKickoff({
        content: parsed.content,
        title: rawTitle || null,
        projectName: project.name,
      });

      handleChat(null, {
        type: 'chat',
        agentId: agent.id,
        sessionId,
        content: kickoff,
        hookSpecificOutput: { sessionTitle },
        ...promptSender(req, project),
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[ScopeFromNotes] handleChat failed for session ${sessionId}:`, msg);
      });

      const sessionRow = stmts.getSession.get(sessionId) as SessionRow;
      broadcast({
        type: 'session_created',
        agentId: agent.id,
        session: enrichSessionForClient(sessionRow, stmts),
      });

      res.json({ sessionId, agentId: agent.id });
    },
  );

  router.post(
    '/api/projects/:projectId/board/spec-items/:specItemId/spike',
    (req: Request, res: Response) => {
      const specItem = stmts.getKanbanSpecItem.get(req.params.specItemId) as
        | KanbanEpicSpecItemRow
        | undefined;
      if (!specItem) return res.status(404).json({ error: 'Spec item not found' });
      const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
      if (specItem.board_id !== board.id) {
        return res.status(404).json({ error: 'Spec item not found' });
      }
      if (specItem.spike_card_id) {
        const existing = stmts.getKanbanCard.get(specItem.spike_card_id) as
          | KanbanCardRow
          | undefined;
        if (existing) return res.json({ specItem, spikeCard: existing });
      }
      const spikeCard = createSpikeCardForSpecItem(stmts, {
        boardId: board.id,
        epicId: specItem.epic_id,
        phaseId: specItem.phase_id,
        specItem,
      });
      if (!spikeCard) return res.status(500).json({ error: 'Failed to create spike card' });
      const refreshed = stmts.getKanbanSpecItem.get(specItem.id) as KanbanEpicSpecItemRow;
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      res.json({ specItem: refreshed, spikeCard });
    },
  );

  router.delete(
    '/api/projects/:projectId/board/spec-items/:specItemId',
    (req: Request, res: Response) => {
      const specItem = stmts.getKanbanSpecItem.get(req.params.specItemId) as
        | KanbanEpicSpecItemRow
        | undefined;
      if (!specItem) return res.status(404).json({ error: 'Spec item not found' });
      const { board } = getOrCreateBoard(stmts, req.params.projectId as string);
      if (specItem.board_id !== board.id) {
        return res.status(404).json({ error: 'Spec item not found' });
      }
      // Delete the linked spike card too. A spike card exists only to drive
      // this spec decision; left behind, it stays eligible for autonomous
      // dispatch (by `card_kind`, the `spike_card_id` link, OR a `Spike:`
      // title) and `ensureSpecItemForSpikeCard` would recreate a fresh spec
      // item on the next pass — resurrecting the decision we just deleted.
      if (specItem.spike_card_id) {
        lastDispatchedReviewId.delete(specItem.spike_card_id);
        stmts.deleteKanbanCard.run(specItem.spike_card_id);
      }
      stmts.deleteKanbanSpecItem.run(req.params.specItemId);
      recomputeEpicState(stmts, specItem.epic_id);
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      res.json({ ok: true });
    },
  );

  router.post(
    '/api/projects/:projectId/board/autonomous/run',
    async (req: Request, res: Response) => {
      try {
        await runAutonomousLoop(req.params.projectId as string);
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
      }
    },
  );

  router.get('/api/projects/:projectId/board/autonomous/status', (req: Request, res: Response) => {
    const boardData = getOrCreateBoard(stmts, req.params.projectId as string);
    if (!boardData?.board) return res.json({ active: false, epics: [] });

    // A board may run multiple epics autonomously at once. Prefer the plural
    // statement; fall back to the singular for older wiring.
    const pluralStmt = (stmts as { getAutonomousEpics?: { all?: (id: string) => unknown } })
      .getAutonomousEpics;
    const epics = pluralStmt?.all
      ? ((pluralStmt.all(boardData.board.id) as KanbanEpicRow[]) ?? [])
      : (() => {
          const one = stmts.getAutonomousEpic.get(boardData.board.id) as KanbanEpicRow | undefined;
          return one ? [one] : [];
        })();

    const phases =
      ((
        stmts as { getAutonomousPhases?: { all?: (id: string) => unknown } }
      ).getAutonomousPhases?.all?.(boardData.board.id) as KanbanPhaseRow[] | undefined) ?? [];

    if (epics.length === 0 && phases.length === 0) {
      return res.json({ active: false, epics: [], phases: [] });
    }

    const cols = stmts.getKanbanColumns.all(boardData.board.id) as KanbanColumnRow[];
    const colNameMap = Object.fromEntries(cols.map((c) => [c.id, c.name]));

    const epicStatuses = epics.map((epic) => {
      const eligible = stmts.getEligibleAutonomousCards.all(epic.id) as KanbanCardRow[];
      const allEpicCards = stmts.getKanbanCardsByEpic.all(epic.id) as KanbanCardRow[];
      const inProgress = allEpicCards.filter((c) => colNameMap[c.column_id] === 'In Progress');
      const inReview = allEpicCards.filter((c) => colNameMap[c.column_id] === 'Review');
      const done = allEpicCards.filter((c) => colNameMap[c.column_id] === 'Done');
      const activeCards = inProgress.length + inReview.length;
      return {
        epicId: epic.id,
        epicName: epic.name,
        model: epic.autonomous_model,
        interval: epic.autonomous_interval,
        maxConcurrent: epic.autonomous_max_concurrent,
        eligibleCards: eligible.length,
        inProgressCards: inProgress.length,
        inReviewCards: inReview.length,
        activeCards,
        slotsAvailable: Math.max(0, epic.autonomous_max_concurrent - activeCards),
        doneCards: done.length,
        totalCards: allEpicCards.length,
        cronActive: autonomousCrons.has(epic.id),
      };
    });

    const epicNameById = new Map(epics.map((epic) => [epic.id, epic.name]));
    const phaseStatuses = phases.map((phase) => {
      const parentEpic =
        epicNameById.get(phase.epic_id) ??
        ((stmts.getKanbanEpic.get(phase.epic_id) as KanbanEpicRow | undefined)?.name || null);
      const eligible = stmts.getEligibleAutonomousCardsByPhase.all(phase.id) as KanbanCardRow[];
      const allPhaseCards = stmts.getKanbanCardsByPhase.all(phase.id) as KanbanCardRow[];
      const inProgress = allPhaseCards.filter((c) => colNameMap[c.column_id] === 'In Progress');
      const inReview = allPhaseCards.filter((c) => colNameMap[c.column_id] === 'Review');
      const done = allPhaseCards.filter((c) => colNameMap[c.column_id] === 'Done');
      const activeCards = inProgress.length + inReview.length;
      return {
        phaseId: phase.id,
        phaseName: phase.name,
        epicId: phase.epic_id,
        epicName: parentEpic,
        model: phase.autonomous_model,
        interval: phase.autonomous_interval,
        maxConcurrent: phase.autonomous_max_concurrent,
        eligibleCards: eligible.length,
        inProgressCards: inProgress.length,
        inReviewCards: inReview.length,
        activeCards,
        slotsAvailable: Math.max(0, phase.autonomous_max_concurrent - activeCards),
        doneCards: done.length,
        totalCards: allPhaseCards.length,
        cronActive: autonomousCrons.has(`phase:${phase.id}`),
      };
    });

    const primaryStatus = epicStatuses[0] ?? phaseStatuses[0] ?? {};
    // Top-level fields mirror the first epic so existing single-epic callers keep
    // working; `epics` and `phases` carry the scoped breakdowns for current UIs.
    res.json({ active: true, epics: epicStatuses, phases: phaseStatuses, ...primaryStatus });
  });

  router.post(
    '/api/projects/:projectId/board/cards/:cardId/epic',
    (req: Request, res: Response) => {
      const card = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow | undefined;
      if (!card) return res.status(404).json({ error: 'Card not found' });
      const parsedLink = parseBody(LinkEpicRequestSchema, req, res);
      if (!parsedLink) return;
      const { epicId } = parsedLink;
      // FK pre-flight: a non-empty epicId must reference an existing epic
      // on the same board. Without this, a stale epicId from the client
      // surfaces as an opaque `SqliteError: FOREIGN KEY constraint failed`.
      if (epicId) {
        const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
        if (!epic || epic.board_id !== card.board_id) {
          return res.status(404).json({ error: "Epic not found on this card's board" });
        }
      }
      stmts.updateKanbanCardEpic.run(epicId || null, req.params.cardId);
      // Keep phase consistent with the new epic. Unlink (epicId null) clears the
      // phase; linking to an epic drops the card into a phase unless it already
      // sits in one belonging to that epic (scoping invariant: an epic-linked
      // card always lives in a phase).
      if (!epicId) {
        if (card.phase_id) stmts.updateKanbanCardPhase.run(null, req.params.cardId);
      } else {
        let keepPhase = false;
        if (card.phase_id) {
          const cur = stmts.getKanbanPhase.get(card.phase_id) as KanbanPhaseRow | undefined;
          keepPhase = !!cur && String(cur.epic_id) === String(epicId);
        }
        if (!keepPhase) {
          const resolvedPhase = resolvePhaseForEpicLink(stmts, card.board_id, epicId);
          stmts.updateKanbanCardPhase.run(resolvedPhase, req.params.cardId);
        }
      }
      const affectedEpicIds = new Set<string>();
      if (card.epic_id) affectedEpicIds.add(card.epic_id);
      if (epicId) affectedEpicIds.add(epicId);
      for (const affectedEpicId of affectedEpicIds) {
        recomputeEpicState(stmts, affectedEpicId);
        disableAutonomousForEmptyEpic(deps, req.params.projectId as string, affectedEpicId);
      }
      broadcast({ type: 'kanban_update', projectId: req.params.projectId });
      const updated = stmts.getKanbanCard.get(req.params.cardId) as KanbanCardRow;
      res.json(serializeCardForRequest(req, stmts, card.board_id, updated));
    },
  );

  // Review activity: Finalize review rounds merged with PR creations.
  router.get('/api/projects/:projectId/reviews', (req: Request, res: Response) => {
    const parsedQuery = ReviewActivityQuerySchema.safeParse(req.query);
    const limit = (parsedQuery.success ? parsedQuery.data.limit : undefined) ?? 50;
    const projectId = req.params.projectId;
    const reviewRows = stmts.listFinalizeReviewRoundsForProject.all(projectId, limit) as Array<
      FinalizeReviewRoundRow & { pr_url: string | null; author_name: string | null }
    >;
    const prRows = stmts.getPrCreationLogsByProject.all(projectId, limit) as Array<{
      id: string;
      project_id: string;
      card_id: string | null;
      session_id: string | null;
      pr_url: string;
      pr_number: number | null;
      pr_title: string;
      author_agent: string;
      created_at: string;
    }>;

    const merged: Array<Record<string, unknown>> = [
      ...reviewRows.map((r) => {
        const at = new Date(r.created_at).toISOString();
        return {
          event_kind: 'review',
          id: r.id,
          project_id: r.project_id,
          card_id: r.card_id,
          session_id: r.session_id,
          pr_url: r.pr_url,
          reviewer_agent: 'reviewer-agent',
          author_agent: r.author_name,
          outcome: r.verdict,
          review_body: null,
          started_at: at,
          completed_at: at,
          run_id: r.run_id,
          round: r.round,
          finding_count: r.finding_count,
        };
      }),
      ...prRows.map((p) => ({
        event_kind: 'pr_created',
        id: p.id,
        project_id: p.project_id,
        card_id: p.card_id,
        session_id: p.session_id,
        pr_url: p.pr_url,
        pr_number: p.pr_number,
        pr_title: p.pr_title,
        reviewer_agent: p.author_agent,
        author_agent: p.author_agent,
        outcome: null,
        review_body: null,
        started_at: p.created_at,
        completed_at: p.created_at,
      })),
    ];
    merged.sort((a, b) => {
      const ta = new Date(String((a as { completed_at: string }).completed_at)).getTime();
      const tb = new Date(String((b as { completed_at: string }).completed_at)).getTime();
      if (tb !== ta) return tb - ta;
      const ida = String((a as { id: string }).id);
      const idb = String((b as { id: string }).id);
      return ida < idb ? 1 : ida > idb ? -1 : 0;
    });
    res.json(merged.slice(0, limit));
  });

  // Active review sessions are now driven by the Reviewer agent's regular
  // sessions list (sessions whose title starts with "Review: PR #..."). The
  // legacy in-memory tracking map is gone, so this endpoint reports them by
  // querying the sessions table for each Reviewer agent on the project.
  router.get('/api/projects/:projectId/reviews/active', (req: Request, res: Response) => {
    const project = deps.getProjects().find((p) => p.id === req.params.projectId);
    if (!project) return res.json([]);

    const reviewerIds = (project.agents || [])
      .filter((a) => a.role === 'reviewer')
      .map((a) => a.id);
    if (reviewerIds.length === 0) return res.json([]);

    type SessionLite = { id: string; agent_id: string; name: string };
    const active: Array<{
      sessionId: string;
      cardId: null;
      prUrl: null;
      cardTitle: string;
    }> = [];

    for (const reviewerId of reviewerIds) {
      const rows = (stmts.getSessions.all(reviewerId) || []) as SessionLite[];
      for (const s of rows) {
        if (s.name && s.name.startsWith('Review: PR #')) {
          active.push({ sessionId: s.id, cardId: null, prUrl: null, cardTitle: s.name });
        }
      }
    }
    res.json(active);
  });

  return router;
}
