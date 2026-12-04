/**
 * The board slice a Code mode editor shows beside a session: the session's
 * epic (the one it is linked to, else its card's epic) with phases in saved
 * order and every card's column, assignee and blocked flag. A session with
 * no epic gets its owner's open cards on the project board instead.
 *
 * Desktop main polls this for each open Code mode window, so it reads only
 * the epic's cards or the owner's cards, never the whole board.
 */
import type Database from 'better-sqlite3';
import {
  isColumnCancelled,
  isColumnDone,
  isColumnNotStarted,
  loadBlockersForCards,
  hasUnresolvedBlockers,
} from './kanban-blockers.js';
import type {
  KanbanCardRow,
  KanbanColumnRow,
  KanbanEpicRow,
  KanbanPhaseRow,
  SessionRow,
  Stmts,
} from './types.js';

export const BOARD_PROGRESS_COLUMN_STATES = [
  'not_started',
  'in_progress',
  'review',
  'done',
  'cancelled',
] as const;
export type BoardProgressColumnState = (typeof BOARD_PROGRESS_COLUMN_STATES)[number];

/** Cards past this many are left out (and `truncated` is set). */
export const BOARD_PROGRESS_MAX_CARDS = 300;

export interface BoardProgressCard {
  id: string;
  title: string;
  column: string;
  columnState: BoardProgressColumnState;
  /** The agent the card is assigned to, by display name. */
  assignee: string | null;
  phaseId: string | null;
  /** A blocker of this card is not done yet. */
  blocked: boolean;
}

export interface BoardProgressPhase {
  id: string;
  name: string;
  /** The first phase in order with work left: the one running now. */
  current: boolean;
  /** Over every card of the phase, including ones left out of `cards`; cancelled cards excluded. */
  done: number;
  total: number;
}

export interface SessionBoardProgress {
  projectId: string | null;
  /** The card this session works on, if any. */
  sessionCardId: string | null;
  /** `done` / `total` count every card of the epic (cancelled excluded), including ones left out of `cards`. */
  epic: { id: string; name: string; state: string | null; done: number; total: number } | null;
  /** Epic phases in saved order; empty without an epic. */
  phases: BoardProgressPhase[];
  /** With an epic: its cards by phase order then position. Without: the owner's open cards. */
  cards: BoardProgressCard[];
  truncated: boolean;
}

export function boardProgressColumnState(
  name: string | null | undefined,
): BoardProgressColumnState {
  if (isColumnCancelled(name)) return 'cancelled';
  if (isColumnDone(name)) return 'done';
  if (isColumnNotStarted(name)) return 'not_started';
  if (name && /review/i.test(name)) return 'review';
  return 'in_progress';
}

function finished(state: BoardProgressColumnState): boolean {
  return state === 'done' || state === 'cancelled';
}

/**
 * At most BOARD_PROGRESS_MAX_CARDS of `rows`, in their order: the session's
 * card always, then work left, then finished cards (the first to go).
 */
export function trimCards(
  rows: KanbanCardRow[],
  sessionCardId: string | null,
  isFinished: (row: KanbanCardRow) => boolean,
): KanbanCardRow[] {
  if (rows.length <= BOARD_PROGRESS_MAX_CARDS) return rows;
  const keep = new Set<string>();
  const add = (pick: (row: KanbanCardRow) => boolean) => {
    for (const row of rows) {
      if (keep.size >= BOARD_PROGRESS_MAX_CARDS) return;
      if (pick(row)) keep.add(row.id);
    }
  };
  add((row) => row.id === sessionCardId);
  add((row) => !isFinished(row));
  add(() => true);
  return rows.filter((row) => keep.has(row.id));
}

export function buildSessionBoardProgress(
  stmts: Stmts,
  db: Database.Database,
  params: { session: SessionRow; projectId: string | null; ownerUserId: string | null },
): SessionBoardProgress {
  const { session, projectId } = params;
  const sessionCard = stmts.getKanbanCardBySession.get(session.id) as KanbanCardRow | undefined;
  const empty: SessionBoardProgress = {
    projectId,
    sessionCardId: sessionCard?.id ?? null,
    epic: null,
    phases: [],
    cards: [],
    truncated: false,
  };
  if (!projectId) return empty;
  const board = stmts.getKanbanBoard.get(projectId) as { id: string } | undefined;
  if (!board) return empty;

  const columns = stmts.getKanbanColumns.all(board.id) as KanbanColumnRow[];
  const columnName = new Map(columns.map((c) => [c.id, c.name]));
  const toCard = (row: KanbanCardRow, blocked: boolean): BoardProgressCard => {
    const column = columnName.get(row.column_id) ?? '';
    return {
      id: row.id,
      title: row.title,
      column,
      columnState: boardProgressColumnState(column),
      assignee: row.assignee ?? null,
      phaseId: row.phase_id ?? null,
      blocked,
    };
  };
  const withBlockers = (rows: KanbanCardRow[]): BoardProgressCard[] => {
    const index = loadBlockersForCards(stmts, rows);
    return rows.map((row) => toCard(row, hasUnresolvedBlockers(row.id, index)));
  };

  const epicId = session.linked_epic_id || sessionCard?.epic_id || null;
  const epic = epicId ? (stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined) : undefined;

  if (epic && epic.board_id === board.id) {
    const phaseRows = stmts.getKanbanPhasesByEpic.all(epic.id) as KanbanPhaseRow[];
    const order = new Map(phaseRows.map((p, i) => [p.id, i]));
    const rows = (stmts.getKanbanCardsByEpic.all(epic.id) as KanbanCardRow[])
      .map((row, i) => ({ row, i }))
      // Phase order first (cards outside a phase last), then saved card order.
      .sort((a, b) => {
        const pa = a.row.phase_id
          ? (order.get(a.row.phase_id) ?? phaseRows.length)
          : phaseRows.length;
        const pb = b.row.phase_id
          ? (order.get(b.row.phase_id) ?? phaseRows.length)
          : phaseRows.length;
        return pa - pb || a.i - b.i;
      })
      .map(({ row }) => row);
    // Progress comes from every card; only the list is trimmed.
    const stateOf = (row: KanbanCardRow) => boardProgressColumnState(columnName.get(row.column_id));
    const tally = (list: KanbanCardRow[]) => {
      const live = list.filter((r) => stateOf(r) !== 'cancelled');
      return { done: live.filter((r) => stateOf(r) === 'done').length, total: live.length };
    };
    const current = phaseRows.find((p) =>
      rows.some((r) => r.phase_id === p.id && !finished(stateOf(r))),
    );
    const kept = trimCards(rows, sessionCard?.id ?? null, (r) => finished(stateOf(r)));
    return {
      ...empty,
      epic: { id: epic.id, name: epic.name, state: epic.state ?? null, ...tally(rows) },
      phases: phaseRows.map((p) => ({
        id: p.id,
        name: p.name,
        current: p.id === current?.id,
        ...tally(rows.filter((r) => r.phase_id === p.id)),
      })),
      cards: withBlockers(kept),
      truncated: rows.length > kept.length,
    };
  }

  if (!params.ownerUserId) return empty;
  const mine = (
    db
      .prepare(
        'SELECT * FROM kanban_cards WHERE board_id = ? AND assigned_user_id = ? ORDER BY position ASC',
      )
      .all(board.id, params.ownerUserId) as KanbanCardRow[]
  ).filter((row) => !finished(boardProgressColumnState(columnName.get(row.column_id))));
  // Board column order, then saved card order.
  const columnOrder = new Map(columns.map((c, i) => [c.id, i]));
  const sorted = mine
    .map((row, i) => ({ row, i }))
    .sort(
      (a, b) =>
        (columnOrder.get(a.row.column_id) ?? columns.length) -
          (columnOrder.get(b.row.column_id) ?? columns.length) || a.i - b.i,
    )
    .map(({ row }) => row);
  const kept = trimCards(sorted, sessionCard?.id ?? null, () => false);
  return { ...empty, cards: withBlockers(kept), truncated: sorted.length > kept.length };
}
