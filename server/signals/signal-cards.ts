/**
 * One card per production signal.
 *
 * A source (log issues, bug reports, infra alerts) calls {@link fileSignalCard}
 * for each occurrence it wants on the board, and {@link resolveSignal} when the
 * problem is over. It never creates cards or sessions itself. What happens with
 * an occurrence depends on the card the signal has:
 *
 *   - none: a card is filed in To Do, unassigned;
 *   - an open one: a comment, at most one an hour;
 *   - a done one: a new card that names the earlier one;
 *   - a cancelled or deleted one: nothing for a day after that, then a new card.
 *
 * Past `cardsPerDay` the occurrence is only counted. A later occurrence files the
 * card once there is room; nothing files it without one.
 */
import { randomUUID } from 'crypto';
import { getDb } from '../db.js';
import { loadFeatureMap } from '../feature-map.js';
import { hubJobMayRun } from '../hub-jobs.js';
import type { AssignCardDeps } from '../kanban-assign.js';
import { getOrCreateBoard, linkCardToEpic } from '../routes/board.js';
import { serializeSourceMeta } from '../source-provenance.js';
import type {
  KanbanCardRow,
  KanbanColumnRow,
  KanbanEpicRow,
  KanbanPhaseRow,
  Project,
  Stmts,
} from '../types.js';
import {
  SIGNAL_SETTING_KEYS,
  signalSettings,
  type SignalHeldReason,
  type SignalListItem,
  type SignalSettings,
  type SignalSource,
} from '../../shared/utils/signals.js';
import {
  cameBackComment,
  recurrenceComment,
  resolvedComment,
  signalCardBody,
  signalCardTitle,
  signalTimeMs,
  type EarlierCard,
  type SignalEvidence,
} from './signal-card-body.js';
import { reportDefect } from './escaped-defect-events.js';
import { SIGNALS_UPDATED_EVENT, startWaitingSignalSessions } from './signal-sessions.js';
import {
  cardsFiledSince,
  cardStateOf,
  currentSignal,
  insertSignal,
  signalListItem,
  updateSignal,
  type SignalView,
} from './signal-store.js';

export type { SignalEvidence } from './signal-card-body.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Least time between two comments of the same kind on one card. */
export const SIGNAL_COMMENT_INTERVAL_MS = HOUR_MS;
/** How long a card a person cancelled or deleted keeps its signal off the board. */
export const SIGNAL_CANCELLED_QUIET_MS = DAY_MS;

const AUTHOR = 'Agent Hub signals';

export interface SignalCardDeps extends AssignCardDeps {
  now?: () => number;
  /** Whether this Hub may file cards. The live Hub only, unless the test data says so. */
  mayRun?: () => boolean;
}

export interface SignalRef {
  projectId: string;
  source: SignalSource;
  /** Stable id of the problem in its source, such as the log issue id. */
  sourceId: string;
}

export interface FileSignalCardInput extends SignalRef {
  /** Untrusted. Shown after the name of the source. */
  title: string;
  evidence: SignalEvidence;
}

export interface FileSignalCardResult {
  /**
   * `filed`: a new card. `commented`: the open card took the occurrence, with or
   * without a comment. `refiled`: a new card after an earlier one. `held`: no
   * card was filed, `heldReason` says why. `off`: the source files no cards.
   */
  outcome: 'filed' | 'commented' | 'refiled' | 'held' | 'off';
  /** The signal's card. For `held` the earlier one, if there is one. */
  cardId: string | null;
  sessionId: string | null;
  /** Also set for a filed card whose session waits. */
  heldReason: SignalHeldReason | null;
}

const OFF: FileSignalCardResult = {
  outcome: 'off',
  cardId: null,
  sessionId: null,
  heldReason: null,
};

const mayFile = (deps: SignalCardDeps): boolean =>
  deps.mayRun ? deps.mayRun() : hubJobMayRun('signal-cards');

const startOfUtcDay = (now: number): number => now - (now % DAY_MS);

function comment(stmts: Stmts, cardId: string, content: string): void {
  stmts.createKanbanCardComment.run(randomUUID(), cardId, AUTHOR, content);
}

/**
 * `onFiled` gets the id of a new card as soon as it is stored, before anyone is
 * told of it and before its session starts. That start can take a while, and
 * other occurrences find the card meanwhile.
 */
export async function fileSignalCard(
  deps: SignalCardDeps,
  input: FileSignalCardInput,
  onFiled?: (cardId: string) => void,
): Promise<FileSignalCardResult> {
  const { projectId, source, sourceId } = input;
  if (!mayFile(deps)) return OFF;
  const settingsNow = (): { project: Project; settings: SignalSettings } | null => {
    const project = deps.findProject(projectId);
    const settings = signalSettings(project);
    return project && settings.sources[SIGNAL_SETTING_KEYS[source]].fileCards
      ? { project, settings }
      : null;
  };
  const before = settingsNow();
  if (!before) return OFF;
  const { route, path, feature } = input.evidence;
  const featureMap =
    (route || path || feature) && before.project.cwd
      ? (await loadFeatureMap(before.project.cwd)).map
      : null;

  const current = settingsNow();
  if (!current) return OFF;
  const now = (deps.now ?? Date.now)();
  const outcome = getDb()
    .transaction(() => recordOccurrence(deps.stmts, current.settings, input, featureMap, now))
    .immediate();

  const filed = outcome === 'filed' || outcome === 'refiled';
  const filedSignal = filed ? currentSignal(projectId, source, sourceId) : null;
  if (filedSignal?.card_id) onFiled?.(filedSignal.card_id);
  if (filedSignal) {
    reportDefect({
      ...{ kind: 'signal_card', projectId, signalId: filedSignal.id },
      ...{ cameBack: outcome === 'refiled', evidence: input.evidence },
    });
  }
  if (outcome !== 'held') deps.broadcast({ type: 'kanban_update', projectId });
  if (filed) announceCard(deps, currentSignal(projectId, source, sourceId));
  deps.broadcast({ type: SIGNALS_UPDATED_EVENT, projectId });
  if (filed) await startWaitingSignalSessions(deps, projectId);

  const signal = getSignalCard(input);
  return {
    outcome,
    cardId: signal?.cardId ?? null,
    sessionId: signal?.sessionId ?? null,
    heldReason: signal?.heldReason ?? null,
  };
}

/** For the server's own listeners, as when a person creates a card. */
function announceCard(deps: SignalCardDeps, row: SignalView | null): void {
  if (!row?.card_id) return;
  deps.broadcast({
    type: 'card_created',
    projectId: row.project_id,
    cardId: row.card_id,
    columnName: row.card_column,
    suppressWebSocket: true,
  });
}

/**
 * How often the signal was seen, with this occurrence. A source's total replaces
 * a smaller stored count and is never added to it, so a repeated or older total
 * changes nothing. Without a total the call itself is one occurrence, and so it
 * is with one that cannot be right: below 1, or not a number. Fractions are cut.
 *
 * In a source that does both, a call without a total counts on top of the last
 * total, and the next total takes it in instead of adding to it.
 */
function countAfter(stored: number, reported: number | null | undefined): number {
  const total = Math.floor(reported ?? 0);
  return Number.isSafeInteger(total) && total >= 1 ? Math.max(stored, total) : stored + 1;
}

/** Runs in a write transaction, so a second occurrence at the same time sees the first one's card. */
function recordOccurrence(
  stmts: Stmts,
  settings: SignalSettings,
  input: FileSignalCardInput,
  featureMap: Parameters<typeof signalCardBody>[0]['featureMap'],
  now: number,
): 'filed' | 'commented' | 'refiled' | 'held' {
  const { projectId, source, sourceId, evidence } = input;
  const row = currentSignal(projectId, source, sourceId);
  const state = row && cardStateOf(row);
  const seenNow = signalTimeMs(evidence.lastSeen) ?? now;
  const seen = {
    count: countAfter(row?.count ?? 0, evidence.count),
    first_seen_at: Math.min(
      signalTimeMs(evidence.firstSeen) ?? seenNow,
      row?.first_seen_at ?? Infinity,
    ),
    last_seen_at: Math.max(seenNow, row?.last_seen_at ?? 0),
  };

  if (row?.card_id && state === 'open') {
    // A card that says "resolved" must not stay that way.
    const due =
      row.last_comment_at === null ||
      now - row.last_comment_at >= SIGNAL_COMMENT_INTERVAL_MS ||
      (row.resolve_comment_at ?? 0) > row.last_comment_at;
    if (due)
      comment(stmts, row.card_id, recurrenceComment(evidence, seen.count, seen.last_seen_at));
    updateSignal(row.id, {
      ...seen,
      resolved_at: null,
      ...(due && { last_comment_at: now }),
      ...(isCardHold(row.held_reason) && { held_reason: null, held_detail: null }),
    });
    return 'commented';
  }

  const hold = (held_reason: SignalHeldReason): 'held' => {
    const change = { ...seen, resolved_at: null, held_reason, held_detail: null };
    if (row) updateSignal(row.id, { ...change, session_pending: 0 });
    else insertSignal({ ...newRow(input, now), ...change });
    return 'held';
  };

  const closedByPerson = row !== null && row.filed_at !== null && state !== 'done';
  if (closedByPerson && now - (row.card_moved_at ?? row.filed_at!) < SIGNAL_CANCELLED_QUIET_MS) {
    return hold('card_cancelled');
  }
  if (cardsFiledSince(projectId, startOfUtcDay(now)) >= settings.cardsPerDay) {
    return hold('daily_limit');
  }

  const earlier = row?.card_id
    ? (stmts.getKanbanCard.get(row.card_id) as KanbanCardRow | undefined)
    : undefined;
  const card = createCard(stmts, settings, input, {
    description: signalCardBody({
      source,
      sourceId,
      evidence,
      seen: {
        firstSeen: seen.first_seen_at,
        lastSeen: seen.last_seen_at,
        count: seen.count,
      },
      featureMap,
      earlier: earlier ? earlierCard(earlier, state!) : null,
    }),
    previousCardId: earlier?.id ?? null,
  });
  const filing = {
    ...seen,
    title: card.title,
    card_id: card.id,
    previous_card_id: earlier?.id ?? null,
    filed_at: now,
    session_pending: settings.sources[SIGNAL_SETTING_KEYS[source]].autoCreateSessions
      ? (1 as const)
      : (0 as const),
    held_reason: null,
    held_detail: null,
    resolved_at: null,
  };
  if (row && row.filed_at === null) {
    updateSignal(row.id, filing);
    return 'filed';
  }
  if (row) {
    updateSignal(row.id, {
      is_current: 0,
      session_pending: 0,
      held_reason: null,
      held_detail: null,
    });
    if (earlier) {
      comment(
        stmts,
        earlier.id,
        cameBackComment({ id: card.id, title: card.title, shortId: card.short_id }),
      );
    }
  }
  insertSignal({ ...newRow(input, now), ...filing });
  return row ? 'refiled' : 'filed';
}

const isCardHold = (reason: SignalHeldReason | null): boolean =>
  reason === 'daily_limit' || reason === 'card_cancelled';

const earlierCard = (card: KanbanCardRow, state: string): EarlierCard => ({
  id: card.id,
  title: card.title,
  shortId: card.short_id,
  state,
});

const newRow = (input: FileSignalCardInput, now: number): Parameters<typeof insertSignal>[0] => ({
  id: randomUUID(),
  project_id: input.projectId,
  source: input.source,
  source_id: input.sourceId,
  title: signalCardTitle(input.source, input.title, input.sourceId),
  count: 1,
  first_seen_at: now,
  last_seen_at: now,
  is_current: 1,
  card_id: null,
  previous_card_id: null,
  filed_at: null,
  card_moved_at: null,
  session_pending: 0,
  session_id: null,
  held_reason: null,
  held_detail: null,
  last_comment_at: null,
  resolved_at: null,
  resolve_comment_at: null,
});

function createCard(
  stmts: Stmts,
  settings: SignalSettings,
  input: FileSignalCardInput,
  content: { description: string; previousCardId: string | null },
): KanbanCardRow {
  const { projectId, source, sourceId } = input;
  const { board, columns } = getOrCreateBoard(stmts, projectId, { includeCards: false });
  const column = todoColumn(columns);
  const positions = (stmts.getKanbanCardsByColumn.all(column.id) as KanbanCardRow[]).map(
    (c) => c.position,
  );
  const id = randomUUID();
  stmts.createKanbanCard.run(
    id,
    column.id,
    board.id,
    signalCardTitle(source, input.title, sourceId),
    content.description,
    'high',
    null, // assignee
    `signal,${source.replace('_', '-')}`,
    null, // session_id
    null, // github_issue_url
    null, // created_by
    null, // assign_model
    positions.length > 0 ? Math.max(...positions) + 1 : 0,
  );
  stmts.setKanbanCardProvenance.run(
    'signal',
    sourceId,
    serializeSourceMeta({ source, previousCardId: content.previousCardId }),
    id,
  );
  const epicId = epicToJoin(stmts, settings.epicId, board.id);
  if (epicId) linkCardToEpic(stmts, { cardId: id, boardId: board.id, epicId });
  return stmts.getKanbanCard.get(id) as KanbanCardRow;
}

export function todoColumn(columns: KanbanColumnRow[]): KanbanColumnRow {
  const first = [...columns].sort((a, b) => a.position - b.position)[0];
  const column = columns.find((c) => c.name.toLowerCase() === 'to do') ?? first;
  if (!column) throw new Error('Board has no columns');
  return column;
}

/**
 * The epic to file a card of the Hub in, or null. It only groups the cards. A running epic would hand an unassigned card
 * to its own workers, outside the settings and limits here, so the card then
 * stays without an epic. The card joins the epic's current phase.
 */
export function epicToJoin(stmts: Stmts, epicId: string | null, boardId: string): string | null {
  const epic = epicId ? (stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined) : undefined;
  if (!epic || epic.board_id !== boardId || epic.autonomous) return null;
  const phases = stmts.getKanbanPhasesByEpic.all(epic.id) as KanbanPhaseRow[];
  return phases.some((phase) => phase.autonomous_running) ? null : epic.id;
}

/**
 * The source says the problem is over. Comments on the open card, at most once
 * an hour, and never closes it: only its merge or a person does. Does nothing
 * for a signal without an open card or one already resolved.
 */
export function resolveSignal(
  deps: Pick<SignalCardDeps, 'stmts' | 'broadcast' | 'now' | 'mayRun'>,
  input: SignalRef & { /** Untrusted. */ note?: string | null },
): { cardId: string | null; commented: boolean } {
  const { projectId, source, sourceId } = input;
  if (!(deps.mayRun ? deps.mayRun() : hubJobMayRun('signal-cards'))) {
    return { cardId: null, commented: false };
  }
  const now = (deps.now ?? Date.now)();
  const result = getDb()
    .transaction(() => {
      const row = currentSignal(projectId, source, sourceId);
      if (!row?.card_id || cardStateOf(row) !== 'open') return { cardId: null, commented: false };
      if (row.resolved_at !== null) return { cardId: row.card_id, commented: false };
      const commented =
        row.resolve_comment_at === null ||
        now - row.resolve_comment_at >= SIGNAL_COMMENT_INTERVAL_MS;
      if (commented)
        comment(deps.stmts, row.card_id, resolvedComment(source, now, input.note ?? null));
      updateSignal(row.id, { resolved_at: now, ...(commented && { resolve_comment_at: now }) });
      return { cardId: row.card_id, commented };
    })
    .immediate();
  if (result.commented) deps.broadcast({ type: 'kanban_update', projectId });
  if (result.cardId) deps.broadcast({ type: SIGNALS_UPDATED_EVENT, projectId });
  return result;
}

/** What the Hub knows of a signal and its current card, for the page of its source. */
export function getSignalCard(ref: SignalRef): SignalListItem | null {
  const row = currentSignal(ref.projectId, ref.source, ref.sourceId);
  return row && signalListItem(row);
}
