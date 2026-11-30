/**
 * Tickets for the orchestrate pane: To Do, In Progress, and Done.
 *
 * An organized (orchestrated) epic's To Do column is the order work will
 * start. Earlier phases finish before later ones. Inside a phase, a ticket
 * waits on its blockers, and whatever is free to start is taken by priority
 * and then board position — the same order autonomous dispatch uses.
 */

export type EpicPaneLane = 'todo' | 'progress' | 'done';

export interface EpicPaneCard {
  id: string;
  title: string;
  column_id: string;
  phase_id?: string | null;
  position?: number | null;
  priority?: string | null;
  session_id?: string | null;
  epic_id?: string | null;
  updated_at?: string | null;
  blockers?: Array<{ id: string; done?: boolean }>;
}

export interface EpicPanePhase {
  id: string;
  epic_id?: string | null;
  name?: string | null;
  position?: number | null;
}

export interface EpicPaneColumn {
  id: string;
  name: string;
}

const PRIORITY_RANK: Record<string, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export function epicPaneLane(columnName: string | null | undefined): EpicPaneLane | null {
  const name = String(columnName || '')
    .trim()
    .toLowerCase();
  if (name === 'to do' || name === 'todo') return 'todo';
  if (name === 'in progress' || name === 'review') return 'progress';
  if (name === 'done') return 'done';
  return null;
}

function priorityRank(card: EpicPaneCard): number {
  return PRIORITY_RANK[String(card.priority || '').toLowerCase()] ?? 4;
}

function byPriorityThenPosition(a: EpicPaneCard, b: EpicPaneCard): number {
  const priority = priorityRank(a) - priorityRank(b);
  if (priority !== 0) return priority;
  const position = (a.position ?? 0) - (b.position ?? 0);
  if (position !== 0) return position;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Simulate runnable work first. Unresolved blockers outside this phase remain
 * dependencies; only Done blockers or runnable work from earlier phases clear them.
 */
function orderWithinPhase(cards: EpicPaneCard[], completed: Set<string>): EpicPaneCard[] {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  const waiting = new Set<string>();
  for (const card of cards) {
    outgoing.set(card.id, []);
    indegree.set(card.id, 0);
  }
  for (const card of cards) {
    for (const blocker of card.blockers || []) {
      if (blocker.done || completed.has(blocker.id)) continue;
      if (byId.has(blocker.id)) {
        outgoing.get(blocker.id)!.push(card.id);
        indegree.set(card.id, (indegree.get(card.id) ?? 0) + 1);
      } else {
        waiting.add(card.id);
      }
    }
  }
  const byReadinessThenPriority = (a: EpicPaneCard, b: EpicPaneCard) =>
    Number(waiting.has(a.id)) - Number(waiting.has(b.id)) || byPriorityThenPosition(a, b);
  const ready = cards.filter((card) => indegree.get(card.id) === 0).sort(byReadinessThenPriority);
  const ordered: EpicPaneCard[] = [];
  while (ready.length > 0) {
    const next = ready.shift()!;
    ordered.push(next);
    if (!waiting.has(next.id)) completed.add(next.id);
    for (const childId of outgoing.get(next.id) || []) {
      if (waiting.has(next.id)) waiting.add(childId);
      const left = (indegree.get(childId) ?? 1) - 1;
      indegree.set(childId, left);
      if (left === 0) {
        ready.push(byId.get(childId)!);
        ready.sort(byReadinessThenPriority);
      }
    }
  }
  if (ordered.length < cards.length) {
    const seen = new Set(ordered.map((card) => card.id));
    ordered.push(...cards.filter((card) => !seen.has(card.id)).sort(byPriorityThenPosition));
  }
  return ordered;
}

/**
 * To Do order. Orchestrated epics walk phases in board order, then blockers,
 * then priority. Any other epic is priority, then board position.
 */
export function orderEpicTodo(args: {
  cards: EpicPaneCard[];
  phases: EpicPanePhase[];
  orchestrated: boolean;
}): EpicPaneCard[] {
  if (!args.orchestrated) return [...args.cards].sort(byPriorityThenPosition);
  const phases = [...args.phases].sort(
    (a, b) => (a.position ?? 0) - (b.position ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const phaseIds = new Set(phases.map((phase) => phase.id));
  const byPhase = new Map<string, EpicPaneCard[]>();
  const unphased: EpicPaneCard[] = [];
  for (const card of args.cards) {
    if (card.phase_id && phaseIds.has(card.phase_id)) {
      const list = byPhase.get(card.phase_id) ?? [];
      list.push(card);
      byPhase.set(card.phase_id, list);
    } else {
      unphased.push(card);
    }
  }
  const ordered: EpicPaneCard[] = [];
  const completed = new Set<string>();
  for (const phase of phases) {
    ordered.push(...orderWithinPhase(byPhase.get(phase.id) ?? [], completed));
  }
  ordered.push(...orderWithinPhase(unphased, completed));
  return ordered;
}

export function epicPaneColumns(args: {
  cards: EpicPaneCard[];
  columns: EpicPaneColumn[];
  phases: EpicPanePhase[];
  epicId: string;
  orchestrated: boolean;
}): { todo: EpicPaneCard[]; progress: EpicPaneCard[]; done: EpicPaneCard[] } {
  const nameById = new Map(args.columns.map((column) => [column.id, column.name]));
  const todo: EpicPaneCard[] = [];
  const progress: EpicPaneCard[] = [];
  const done: EpicPaneCard[] = [];
  for (const card of args.cards) {
    if (card.epic_id !== args.epicId) continue;
    const lane = epicPaneLane(nameById.get(card.column_id));
    if (lane === 'todo') todo.push(card);
    else if (lane === 'progress') progress.push(card);
    else if (lane === 'done') done.push(card);
  }
  progress.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  done.sort(
    (a, b) =>
      String(b.updated_at || '').localeCompare(String(a.updated_at || '')) ||
      (b.position ?? 0) - (a.position ?? 0),
  );
  return {
    todo: orderEpicTodo({
      cards: todo,
      phases: args.phases.filter((phase) => phase.epic_id === args.epicId),
      orchestrated: args.orchestrated,
    }),
    progress,
    done,
  };
}
