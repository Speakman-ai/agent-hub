/**
 * Open cards that stand for a problem of the live app: filed from a signal or a log error,
 * because a deploy failed its health check or a dispute or refund rate is too high, or for a critical or high security finding.
 * All of them come before features in a plan. Read by the source stored on the card.
 */
import { getStmts } from '../db.js';
import { epicIsRunning } from '../epic-worker-manager.js';
import { isColumnCancelled, isColumnDone, isColumnNotStarted } from '../kanban-blockers.js';
import { registerProductInput } from '../product-owner-input-registry.js';
import { SECURITY_CARD_SOURCE, cardsBeingFixed } from '../security-findings.js';
import { parseSourceMeta, type CardSourceType } from '../source-provenance.js';
import type { KanbanBoardRow, KanbanCardRow, KanbanColumnRow, KanbanEpicRow } from '../types.js';
import { oneLineTitle } from './one-line.js';

const SIGNAL_CARD_SOURCES: readonly CardSourceType[] = [
  'signal',
  'log_issue',
  'deploy_health',
  'payment_rate',
  SECURITY_CARD_SOURCE,
];
const SHOWN = 40;

export interface SignalCard {
  id: string;
  title: string;
  source: string;
  priority: string;
  /** How often the problem was seen, when the Hub counts it. */
  count: number | null;
  /** Someone works on it already: it has a session, or its epic is running. */
  inWork: boolean;
}

export const isSignalCard = (card: Pick<KanbanCardRow, 'source_type'>): boolean =>
  SIGNAL_CARD_SOURCES.includes(card.source_type as CardSourceType);

/** The open ones of a project, those nobody works on first. */
export function openSignalCards(projectId: string): SignalCard[] {
  const stmts = getStmts();
  const board = stmts.getKanbanBoard.get(projectId) as KanbanBoardRow | undefined;
  if (!board) return [];
  const columns = stmts.getKanbanColumns.all(board.id) as KanbanColumnRow[];
  const columnName = new Map(columns.map((c) => [c.id, c.name]));
  const epics = stmts.getKanbanEpics.all(board.id) as KanbanEpicRow[];
  const beingFixed = cardsBeingFixed(projectId);
  const running = new Set(epics.filter((e) => epicIsRunning(stmts, e)).map((e) => e.id));
  return (stmts.getKanbanCards.all(board.id) as KanbanCardRow[])
    .filter(isSignalCard)
    .flatMap((card): SignalCard[] => {
      const column = columnName.get(card.column_id);
      if (isColumnDone(column) || isColumnCancelled(column)) return [];
      const meta = parseSourceMeta(card.source_meta);
      // No epic can repair what no change of the repository does.
      if (meta?.personOnly === true) return [];
      const source = typeof meta?.source === 'string' ? meta.source : (card.source_type ?? '');
      return [
        {
          ...{ id: card.id, title: card.title, source, priority: card.priority ?? 'medium' },
          count: null,
          inWork:
            !isColumnNotStarted(column) ||
            !!card.session_id ||
            running.has(card.epic_id!) ||
            beingFixed.has(card.id),
        },
      ];
    })
    .sort((a, b) => Number(a.inWork) - Number(b.inWork));
}

/** The ids a plan has to hold, or say why not. */
export const cardsNobodyWorksOn = (projectId: string): string[] =>
  openSignalCards(projectId)
    .filter((c) => !c.inWork)
    .map((c) => c.id);

registerProductInput<SignalCard[]>({
  key: 'production_signals',
  title: 'Open problems in production',
  order: 10,
  read: ({ project, org }) => {
    const counted = org.db
      .prepare('SELECT card_id, count FROM signal_cards WHERE project_id = ? AND is_current = 1')
      .all(project.id) as Array<{ card_id: string | null; count: number }>;
    const counts = new Map(counted.map((s) => [s.card_id, s.count]));
    // Security findings have an input of their own (`security.ts`).
    const cards = openSignalCards(project.id).filter((c) => c.source !== SECURITY_CARD_SOURCE);
    return cards.map((c) => ({ ...c, count: counts.get(c.id) ?? null }));
  },
  render: (cards) => {
    if (cards.length === 0) return 'None: no card on the board was filed from production.';
    const lines = cards.slice(0, SHOWN).map((c) => {
      const seen = c.count === null ? '' : `, seen ${c.count} ${c.count === 1 ? 'time' : 'times'}`;
      const work = c.inWork ? ', somebody works on it already' : '';
      return `- card \`${c.id}\` (${c.source.replace(/_/g, ' ')}, ${c.priority}${seen}${work}): ${oneLineTitle(c.title)}`;
    });
    const more = cards.length - lines.length;
    return [...lines, ...(more > 0 ? [`- and ${more} more on the board`] : [])].join('\n');
  },
});
