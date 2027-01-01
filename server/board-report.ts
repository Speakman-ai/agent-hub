/** What the board has for the operations report. Reads only. Times are epoch ms. */
import { getDb, getStmts } from './db.js';
import { epicStart, pendingEpicStartApproval } from './epic-plan-approval.js';
import { epicStarter } from './epic-starter.js';
import { epicIsRunning } from './epic-worker-manager.js';
import { isColumnCancelled, isColumnDone } from './kanban-blockers.js';
import type { CardSourceType } from './source-provenance.js';
import type { KanbanEpicRow } from './types.js';
import type { EpicStartedBy } from '../shared/utils/epicStartedBy.js';

/** Cards that stand for a problem seen in production. */
export const PRODUCTION_SIGNAL_SOURCES = [
  'signal',
  'log_issue',
  'deploy_health',
  'payment_rate',
] as const satisfies readonly CardSourceType[];

export interface ReportedCard {
  id: string;
  title: string;
  /** When it was finished, or for an opened signal when it was filed. */
  at: number;
}

const inPeriod = (column: string) =>
  `datetime(${column}) >= datetime(@from, 'unixepoch') AND datetime(${column}) < datetime(@to, 'unixepoch')`;

function finished(
  table: 'kanban_cards' | 'kanban_epics',
  title: string,
  column: string,
  args: { projectId: string; from: number; to: number },
  more = '',
): ReportedCard[] {
  return getDb()
    .prepare(
      `SELECT t.id, t.${title} AS title,
              CAST(strftime('%s', t.${column}) AS INTEGER) * 1000 AS at
         FROM ${table} t JOIN kanban_boards b ON b.id = t.board_id
        WHERE b.project_id = @projectId AND ${inPeriod(`t.${column}`)} ${more}
        ORDER BY at, t.rowid`,
    )
    .all({ ...args, from: args.from / 1000, to: args.to / 1000 }) as ReportedCard[];
}

/** Cards that are Done and epics that are complete, finished in [from, to). */
export function readShipped(
  projectId: string,
  from: number,
  to: number,
): { cards: ReportedCard[]; epics: ReportedCard[] } {
  const args = { projectId, from, to };
  return {
    cards: finished('kanban_cards', 'title', 'completed_at', args),
    epics: finished('kanban_epics', 'name', 'completed_at', args),
  };
}

/** Production signal cards filed and finished in [from, to), and how many are open now. */
export function readSignalCards(
  projectId: string,
  from: number,
  to: number,
): { opened: ReportedCard[]; closed: ReportedCard[]; openNow: number } {
  const args = { projectId, from, to };
  const ofSignal = `AND t.source_type IN (${PRODUCTION_SIGNAL_SOURCES.map((s) => `'${s}'`).join(', ')})`;
  const columns = getDb()
    .prepare(
      `SELECT c.name FROM kanban_cards t JOIN kanban_boards b ON b.id = t.board_id
         JOIN kanban_columns c ON c.id = t.column_id
        WHERE b.project_id = ? ${ofSignal}`,
    )
    .pluck()
    .all(projectId) as string[];
  return {
    opened: finished('kanban_cards', 'title', 'created_at', args, ofSignal),
    closed: finished('kanban_cards', 'title', 'completed_at', args, ofSignal),
    openNow: columns.filter((name) => !isColumnDone(name) && !isColumnCancelled(name)).length,
  };
}

export interface ReportedEpic {
  id: string;
  name: string;
  description: string | null;
  /**
   * `asked`: an agent asked a person to allow its start. `planned`: nobody started it.
   * `stopped`: it was started and does not run now.
   */
  state: 'running' | 'asked' | 'planned' | 'stopped';
  /** Null when nobody started it, or no start is on record. */
  startedBy: EpicStartedBy | null;
  done: number;
  total: number;
}

const STATE_ORDER: readonly ReportedEpic['state'][] = ['running', 'asked', 'planned', 'stopped'];

/** Epics that are not finished: those that run first, then those that wait to be started. */
export function readOpenEpics(projectId: string): ReportedEpic[] {
  const db = getDb();
  const stmts = getStmts();
  const epics = db
    .prepare(
      `SELECT e.* FROM kanban_epics e JOIN kanban_boards b ON b.id = e.board_id
        WHERE b.project_id = ? ORDER BY e.position, e.rowid`,
    )
    .all(projectId) as KanbanEpicRow[];
  const columnsOf = db
    .prepare(
      `SELECT col.name FROM kanban_cards c JOIN kanban_columns col ON col.id = c.column_id
        WHERE c.epic_id = ?`,
    )
    .pluck();
  return epics
    .flatMap((epic): ReportedEpic[] => {
      const all = columnsOf.all(epic.id) as string[];
      const columns = all.filter((n) => !isColumnCancelled(n));
      const done = columns.filter(isColumnDone).length;
      const running = epicIsRunning(stmts, epic);
      // One whose last ticket is done runs on until its manager has closed it. One without
      // tickets is still being planned, unless all it had were cancelled.
      const over = columns.length > 0 ? done === columns.length : all.length > 0;
      if (over && !running) return [];
      const start = epicStart(epic.id);
      const state = running
        ? 'running'
        : pendingEpicStartApproval(epic.id)
          ? 'asked'
          : start || done > 0
            ? 'stopped'
            : 'planned';
      return [
        {
          ...{ id: epic.id, name: epic.name, description: epic.description ?? null, state },
          ...{ startedBy: start && epicStarter(start), done, total: columns.length },
        },
      ];
    })
    .sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state));
}
