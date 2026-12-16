/**
 * Moving an epic card to the front of its queue. A person who presses Session
 * forward on an epic card while its phase has no free worker slot wants that
 * card next, so the refusal also reorders it: dispatch takes To Do cards by
 * priority, then position (`getEligibleAutonomousCardsByPhase`), and the card
 * gets the best priority waiting in its scope and the lowest position.
 */
import type { KanbanCardRow, Stmts } from './types.js';

type Priority = KanbanCardRow['priority'];

const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

function rank(priority: string | null | undefined): number {
  return PRIORITY_RANK[priority as Priority] ?? 4;
}

export interface QueueAheadPlan {
  priority: Priority;
  position: number;
}

/**
 * What the card needs to become the next one dispatched, or null when it
 * already is. `scopeWaiting` are the other To Do cards of the card's phase (or
 * epic, when it has no phase); `columnCards` is every card in To Do, since
 * positions are per column.
 */
export function planQueueAhead(
  card: Pick<KanbanCardRow, 'id' | 'priority' | 'position'>,
  scopeWaiting: Array<Pick<KanbanCardRow, 'id' | 'priority' | 'position'>>,
  columnCards: Array<Pick<KanbanCardRow, 'id' | 'position'>>,
): QueueAheadPlan | null {
  const others = scopeWaiting.filter((c) => c.id !== card.id);
  if (others.length === 0) return null;
  const best = others.reduce((a, c) => (rank(c.priority) < rank(a.priority) ? c : a));
  const priority: Priority =
    rank(best.priority) < rank(card.priority) ? best.priority : (card.priority ?? 'medium');
  const minOther = Math.min(
    ...columnCards.filter((c) => c.id !== card.id).map((c) => c.position ?? 0),
  );
  const position = (card.position ?? 0) < minOther ? card.position : minOther - 1;
  if (priority === card.priority && position === card.position) return null;
  return { priority, position };
}

/**
 * Make a To Do epic card the next one its phase dispatches. Returns whether
 * the card is now first in line (true also when it already was).
 */
export function queueEpicCardNext(
  stmts: Pick<
    Stmts,
    | 'getKanbanCard'
    | 'getKanbanCardsByPhase'
    | 'getKanbanCardsByEpic'
    | 'getKanbanCardsByColumn'
    | 'updateKanbanCard'
    | 'moveKanbanCard'
  >,
  cardId: string,
  todoColId: string | undefined,
): boolean {
  const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
  if (!card || !todoColId || card.column_id !== todoColId) return false;
  const scope = (
    card.phase_id
      ? stmts.getKanbanCardsByPhase.all(card.phase_id)
      : card.epic_id
        ? stmts.getKanbanCardsByEpic.all(card.epic_id)
        : []
  ) as KanbanCardRow[];
  const waiting = scope.filter(
    (c) => c.column_id === todoColId && (c.assignee == null || String(c.assignee).trim() === ''),
  );
  const columnCards = stmts.getKanbanCardsByColumn.all(todoColId) as KanbanCardRow[];
  const plan = planQueueAhead(card, waiting, columnCards);
  if (!plan) return true;
  if (plan.priority !== card.priority) {
    stmts.updateKanbanCard.run(
      card.title,
      card.description,
      plan.priority,
      card.assignee,
      card.labels,
      card.session_id,
      card.github_issue_url,
      card.pr_url,
      card.epic_id,
      card.phase_id ?? null,
      card.assign_model,
      card.assign_engine ?? null,
      card.pr_base_branch ?? null,
      card.id,
    );
  }
  if (plan.position !== card.position) stmts.moveKanbanCard.run(todoColId, plan.position, card.id);
  return true;
}
