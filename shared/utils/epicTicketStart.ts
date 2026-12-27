/**
 * Why a person cannot start this epic ticket's session now, or null when they
 * can. A hint for menus; the server decides (`cardStartRefusal`).
 */
export function ticketStartBlock(
  ticket: { blockers?: Array<{ done?: boolean }> | null },
  columnName: string,
): string | null {
  if (columnName.trim().toLowerCase() !== 'to do') return `Already in ${columnName}`;
  if ((ticket.blockers || []).some((b) => !b.done)) return 'Blocked by another ticket';
  return null;
}
