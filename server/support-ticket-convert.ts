/**
 * Support ticket → kanban card field mapping.
 *
 * "Convert to card" promotes a support ticket into a To Do kanban card. This
 * module owns mapping a ticket row to the card fields (title, description,
 * priority, labels), and the link between a ticket and its card, which a card
 * filed by the Hub (`support-ticket-signal.ts`) shares with a manual convert.
 */
import type {
  KanbanCardRow,
  Stmts,
  SupportTicketAttachmentRow,
  SupportTicketRow,
  SupportTicketSeverity,
} from './types.js';
import { linkReplay } from './replays/replay-store.js';
import { nameCard, type EarlierCard } from './signals/signal-card-body.js';
import { parseSourceMeta } from './source-provenance.js';
import { attachmentMarkdownLines } from './support-ticket-attachments.js';
import {
  convertSupportTicketToCard,
  markSupportTicketRead,
  setSupportTicketWontDoReason,
} from './support-tickets-store.js';
import { signalSourceOfCard } from '../shared/utils/signals.js';

export type KanbanPriority = 'low' | 'medium' | 'high' | 'urgent';

/**
 * Severity → kanban priority. The two scales are 1:1 apart from the top of
 * the range: a `critical` ticket maps to an `urgent` card (kanban has no
 * `critical`), everything else keeps its name.
 */
export const SEVERITY_TO_PRIORITY: Record<SupportTicketSeverity, KanbanPriority> = {
  critical: 'urgent',
  high: 'high',
  medium: 'medium',
  low: 'low',
};

export function severityToPriority(severity: string): KanbanPriority {
  return SEVERITY_TO_PRIORITY[severity as SupportTicketSeverity] ?? 'medium';
}

export interface CardFieldsFromTicket {
  title: string;
  description: string;
  priority: KanbanPriority;
  labels: string;
}

/**
 * Derive the kanban card fields for a ticket.
 *
 * - **title**: the ticket subject, falling back to the first non-empty line of
 *   the body, then to a stable `Support ticket <short-id>` placeholder so a
 *   card never lands with an empty title.
 * - **description**: the full ticket body plus a footer linking back to the
 *   source support ticket (id + type/severity) so the card is traceable, then
 *   the screenshot and any attachments as server-relative links.
 *   An earlier card of the ticket is named too.
 * - **priority**: mapped from severity (see {@link SEVERITY_TO_PRIORITY}).
 * - **labels**: a comma-joined `support,<type>` tag pair so converted cards are
 *   filterable on the board.
 */
export function buildCardFieldsFromTicket(
  ticket: SupportTicketRow,
  attachments: SupportTicketAttachmentRow[] = [],
  earlier: EarlierCard | null = null,
): CardFieldsFromTicket {
  const subject = (ticket.subject ?? '').trim();
  const body = (ticket.body ?? '').trim();
  const firstLine =
    body
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? '';
  const title = subject || firstLine || `Support ticket ${ticket.id.slice(0, 8)}`;

  const footer = [
    `Converted from support ticket \`${ticket.id}\` (${ticket.type}, ${ticket.severity}).`,
    ...(earlier
      ? [`The ticket was converted again after ${nameCard(earlier)} was ${earlier.state}.`]
      : []),
  ].join('\n\n');
  // Preserve a reporter-attached screenshot on the card as a markdown image so
  // it survives the conversion. The ref is stored server-relative (/uploads/…)
  // on purpose: the card markdown renderer runs every image/link `src` through
  // `resolveServerMediaUrl` (see client/src/components/MarkdownRenderer.jsx),
  // which prefixes /uploads paths with the server origin in remote mode — the
  // same resolution chat attachments and other card descriptions rely on. An
  // absolute URL baked in here would instead break if the deployment's public
  // origin ever changes.
  const screenshotLine = ticket.screenshot_ref
    ? `\n\n**Screenshot:** ![screenshot](${ticket.screenshot_ref})`
    : '';
  const media = `${screenshotLine}${attachmentMarkdownLines(attachments)}`;
  const description = body ? `${body}\n\n---\n${footer}${media}` : `${footer}${media}`;

  const labels = `support,${ticket.type}`;

  return {
    title,
    description,
    priority: severityToPriority(ticket.severity),
    labels,
  };
}

/** The ticket's side of the link: `converted`, read, and without a "won't do" reason. */
export function markTicketConverted(
  ticket: Pick<SupportTicketRow, 'id' | 'wont_do_reason'>,
  cardId: string,
): void {
  convertSupportTicketToCard(ticket.id, cardId);
  markSupportTicketRead(ticket.id);
  if (ticket.wont_do_reason) setSupportTicketWontDoReason(ticket.id, null);
}

/** For the earlier card of a ticket that was converted again. */
export const convertedAgainComment = (ticketId: string, card: Omit<EarlierCard, 'state'>): string =>
  `Support ticket \`${ticketId}\` was converted again. New card: ${nameCard(card)}.`;

/** For a card whose ticket a person linked to another one. */
export const ticketMovedComment = (ticketId: string, card: Omit<EarlierCard, 'state'>): string =>
  `Support ticket \`${ticketId}\` was moved to another card: ${nameCard(card)}.`;

/**
 * Link both sides. A card names one ticket, so one that already names another
 * keeps it, and only the ticket points at the card. A card the Hub filed from a
 * ticket can name only that one: a session a person starts on the card gets the
 * comments and files of the ticket it names.
 */
export function linkTicketToCard(
  stmts: Pick<Stmts, 'claimKanbanCardForSupportTicket'>,
  ticket: Pick<SupportTicketRow, 'id' | 'wont_do_reason'>,
  card: Pick<KanbanCardRow, 'id' | 'board_id' | 'source_type' | 'source_id' | 'source_meta'>,
): void {
  if (!hasUnreviewedReport(card) || card.source_id === ticket.id) {
    stmts.claimKanbanCardForSupportTicket.run(
      ticket.id,
      ticket.id,
      card.id,
      card.board_id,
      ticket.id,
    );
  }
  markTicketConverted(ticket, card.id);
}

/** Attribute the ticket's session replay to the card. A failure is only logged. */
export async function linkTicketReplayToCard(
  stmts: Stmts,
  ticket: Pick<SupportTicketRow, 'id' | 'project_id' | 'replay_ref'>,
  cardId: string,
): Promise<void> {
  if (!ticket.replay_ref) return;
  try {
    await linkReplay(stmts, ticket.replay_ref, {
      projectId: ticket.project_id,
      supportTicketId: ticket.id,
      cardId,
    });
  } catch (err) {
    console.error('[SupportTickets] Failed to link replay:', (err as Error).message);
  }
}

/**
 * Whether nobody has looked at the ticket behind the card: the Hub filed the card
 * from a public report by itself. A session that no person starts then works from
 * the card text alone, without the reporter's files, comments and replay.
 */
export function hasUnreviewedReport(
  card: Pick<KanbanCardRow, 'source_type' | 'source_meta'>,
): boolean {
  return signalSourceOfCard(card.source_type, parseSourceMeta(card.source_meta)) === 'bug_report';
}
