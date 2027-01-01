import { getStmts } from '../db.js';
import { isColumnCancelled, isColumnDone } from '../kanban-blockers.js';
import type { KanbanCardRow, KanbanColumnRow } from '../types.js';

/** The card of a check, while it is neither done nor cancelled. */
export function openCardId(cardId: string | null | undefined): string | null {
  const stmts = getStmts();
  const card = cardId ? (stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined) : undefined;
  if (!card) return null;
  const column = (stmts.getKanbanColumn.get(card.column_id) as KanbanColumnRow | undefined)?.name;
  return isColumnDone(column) || isColumnCancelled(column) ? null : card.id;
}
