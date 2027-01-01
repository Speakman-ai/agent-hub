/**
 * What the live site has of the outreach baseline. What it lacks is planned with setup that
 * is missing: after problems in production and security findings, before features.
 */
import { getStmts } from '../db.js';
import { isColumnCancelled, isColumnDone } from '../kanban-blockers.js';
import { outreachStanding, type OutreachStanding } from '../outreach-baseline.js';
import { readSiteCheck } from '../outreach-site-store.js';
import { registerProductInput } from '../product-owner-input-registry.js';
import type { KanbanCardRow, KanbanColumnRow } from '../types.js';

const STATES = {
  ...{ ready: 'there', missing: 'missing', failing: 'failing' },
  ...{ unknown: 'unknown', not_needed: 'left out' },
} as const;

function openCard(cardId: string | null | undefined): string | null {
  const stmts = getStmts();
  const card = cardId ? (stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined) : undefined;
  if (!card) return null;
  const column = (stmts.getKanbanColumn.get(card.column_id) as KanbanColumnRow | undefined)?.name;
  return isColumnDone(column) || isColumnCancelled(column) ? null : card.id;
}

registerProductInput<{ items: OutreachStanding[]; cardId: string | null }>({
  key: 'outreach',
  title: 'How people find the app and bring others',
  order: 22,
  read: ({ project, org }) => ({
    items: outreachStanding(org.db, project.id),
    cardId: openCard(readSiteCheck(org.db, project.id)?.cardId),
  }),
  render: ({ items, cardId }) =>
    [
      ...items.map((i) => `- \`${i.id}\` is ${STATES[i.state]}: ${i.title}. ${i.reason}`),
      ...(items.some((i) => i.state === 'unknown')
        ? ['- what is unknown may well be there. Plan no ticket to build it.']
        : []),
      ...(cardId
        ? [
            `- card \`${cardId}\` stands for what the last check of the live site found wrong. Put it into the epic instead of writing a new ticket for that.`,
          ]
        : []),
    ].join('\n'),
});
