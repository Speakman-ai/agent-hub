/** Open tickets nobody works on, without those from production, which are an input of their own. */
import { getStmts } from '../db.js';
import { epicIsRunning } from '../epic-worker-manager.js';
import { isColumnNotStarted } from '../kanban-blockers.js';
import { registerProductInput } from '../product-owner-input-registry.js';
import type { KanbanBoardRow, KanbanCardRow, KanbanColumnRow, KanbanEpicRow } from '../types.js';
import { oneLineTitle } from './one-line.js';
import { isSignalCard } from './signals.js';

const SHOWN = 40;
const PRIORITY = ['urgent', 'high', 'medium', 'low'];

interface BacklogInput {
  cards: KanbanCardRow[];
  epicName: Map<string, string>;
}

registerProductInput<BacklogInput>({
  key: 'backlog',
  title: 'Open backlog',
  order: 80,
  read: ({ project }) => {
    const stmts = getStmts();
    const board = stmts.getKanbanBoard.get(project.id) as KanbanBoardRow | undefined;
    if (!board) return { cards: [], epicName: new Map() };
    const epics = stmts.getKanbanEpics.all(board.id) as KanbanEpicRow[];
    const running = new Set(epics.filter((e) => epicIsRunning(stmts, e)).map((e) => e.id));
    const waiting = new Set(
      (stmts.getKanbanColumns.all(board.id) as KanbanColumnRow[])
        .filter((c) => isColumnNotStarted(c.name))
        .map((c) => c.id),
    );
    const rank = (c: KanbanCardRow) => {
      const at = PRIORITY.indexOf(c.priority ?? 'medium');
      return at === -1 ? PRIORITY.length : at;
    };
    return {
      cards: (stmts.getKanbanCards.all(board.id) as KanbanCardRow[])
        .filter((c) => waiting.has(c.column_id) && !c.session_id && !isSignalCard(c))
        .filter((c) => !running.has(c.epic_id!))
        .sort((a, b) => rank(a) - rank(b)),
      epicName: new Map(epics.map((e) => [e.id, e.name])),
    };
  },
  render: ({ cards, epicName }) => {
    if (cards.length === 0) return 'Empty.';
    const lines = cards.slice(0, SHOWN).map((c) => {
      const epic = c.epic_id ? epicName.get(c.epic_id) : null;
      const labels = c.labels ? `, ${oneLineTitle(c.labels, 60)}` : '';
      return `- card \`${c.id}\` (${c.priority ?? 'medium'}${labels}${epic ? `, in the epic "${oneLineTitle(epic, 60)}"` : ''}): ${oneLineTitle(c.title)}`;
    });
    const more = cards.length - lines.length;
    return [...lines, ...(more > 0 ? [`- and ${more} more on the board`] : [])].join('\n');
  },
});
