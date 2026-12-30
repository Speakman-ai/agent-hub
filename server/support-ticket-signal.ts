/**
 * What a finished investigation of a support ticket does on the board.
 *
 * The reports come from a public form, and a card may start a session that
 * writes code. So nothing is filed from the intake: only from the verdict of the
 * investigation, and only when it says "reproducible defect" and gives the steps.
 *
 *   - reproducible defect: a signal card, whose source id is the ticket;
 *   - a repeat of an earlier ticket: a comment on the card of that ticket, if it
 *     has one, and never a new card;
 *   - anything else: nothing.
 *
 * Whether the project files cards, the daily limit and the session start are
 * decided in `fileSignalCard`. A ticket is one report, so one that has a card
 * never counts again. One without (held, off, or a failure) is offered again by
 * the next investigation of it; nothing does so by itself.
 */
import { randomUUID } from 'crypto';
import { hubJobMayRun } from './hub-jobs.js';
import { isColumnCancelled, isColumnDone } from './kanban-blockers.js';
import { recurrenceComment } from './signals/signal-card-body.js';
import {
  fileSignalCard,
  getSignalCard,
  resolveSignal,
  SIGNAL_COMMENT_INTERVAL_MS,
  type SignalCardDeps,
  type SignalEvidence,
} from './signals/signal-cards.js';
import {
  hasUnreviewedReport,
  linkTicketReplayToCard,
  linkTicketToCard,
} from './support-ticket-convert.js';
import { listSupportTicketAttachments } from './support-ticket-attachments.js';
import { serializeSupportTicketForBroadcast } from './support-ticket-serialization.js';
import {
  countUnreadSupportTickets,
  getSupportTicket,
  SUPPORT_TICKET_OPEN_STATUSES,
  ticketsOfCard,
} from './support-tickets-store.js';
import type {
  KanbanCardRow,
  KanbanColumnRow,
  Stmts,
  SupportTicketRow,
  SupportTicketVerdict,
} from './types.js';
import { signalSettings } from '../shared/utils/signals.js';

/** The investigation's own words and judgement. Written by a model that read untrusted text. */
export interface TicketFindings {
  summary: string | null;
  verdict: SupportTicketVerdict | null;
  /** Id of an earlier ticket of the same project. */
  duplicateOf: string | null;
  reproSteps: string[];
  suspectedArea: string | null;
  severityAssessment: string | null;
}

const COMMENT_AUTHOR = 'Agent Hub signals';
const MAX_TITLE = 120;
/** So many words in a row from the report make a title the reporter's, not the investigation's. */
const QUOTED_WORDS = 8;
/** The card cuts each sample at 1000 characters. */
const QUOTE_CHARS = 900;
const MAX_QUOTES = 4;

const signalRef = (projectId: string, ticketId: string) => ({
  projectId,
  source: 'bug_report' as const,
  sourceId: ticketId,
});

const isOpenTicket = (ticket: SupportTicketRow): boolean =>
  (SUPPORT_TICKET_OPEN_STATUSES as readonly string[]).includes(ticket.status);

function isOpenCard(stmts: Stmts, card: KanbanCardRow): boolean {
  const column = stmts.getKanbanColumn.get(card.column_id) as KanbanColumnRow | undefined;
  return !isColumnDone(column?.name) && !isColumnCancelled(column?.name);
}

const cardById = (stmts: Stmts, id: string | null | undefined): KanbanCardRow | null =>
  (id ? (stmts.getKanbanCard.get(id) as KanbanCardRow | undefined) : undefined) ?? null;

/**
 * The card that stands for the ticket now: an open one whatever the status of the
 * ticket, and a done or cancelled one only while the ticket is `converted`. Once a
 * person reopened or closed the ticket such a card cannot take new work, so a
 * convert makes a new one that names it. A signal card whose link was not written
 * yet counts.
 */
export function cardOfTicket(stmts: Stmts, ticket: SupportTicketRow): KanbanCardRow | null {
  const linked = cardById(stmts, ticket.converted_card_id);
  if (linked && (ticket.status === 'converted' || isOpenCard(stmts, linked))) return linked;
  const signal = getSignalCard(signalRef(ticket.project_id, ticket.id));
  return signal?.cardState === 'open' ? cardById(stmts, signal.cardId) : null;
}

/** For a ticket without a card that stands for it: the done or cancelled one it had. */
export function earlierCardOfTicket(
  stmts: Stmts,
  ticket: SupportTicketRow,
): (KanbanCardRow & { state: 'done' | 'cancelled' }) | null {
  const card =
    cardById(stmts, ticket.converted_card_id) ??
    cardById(stmts, getSignalCard(signalRef(ticket.project_id, ticket.id))?.cardId);
  if (!card) return null;
  const column = stmts.getKanbanColumn.get(card.column_id) as KanbanColumnRow | undefined;
  return { ...card, state: isColumnDone(column?.name) ? 'done' : 'cancelled' };
}

/** Never rejects: the investigation is stored whatever happens to the card. */
export async function reportInvestigatedTicket(
  deps: SignalCardDeps,
  ticketId: string,
  findings: TicketFindings,
): Promise<void> {
  try {
    await report(deps, ticketId, findings);
  } catch (err) {
    warn(ticketId, err);
  }
}

async function report(
  deps: SignalCardDeps,
  ticketId: string,
  findings: TicketFindings,
): Promise<void> {
  const { stmts } = deps;
  const ticket = getSupportTicket(ticketId);
  // Closed by a person while the investigation ran, or already on the board.
  if (!ticket || !isOpenTicket(ticket)) return;
  // Feature requests have an approval of their own.
  if (ticket.type === 'feature_request' || findings.verdict === 'spam') return;
  const own = cardOfTicket(stmts, ticket);
  if (own) return link(deps, ticket, own);

  if (!findings.duplicateOf) {
    if (findings.verdict === 'reproducible_defect' && findings.reproSteps.length > 0) {
      await file(deps, ticket, ticket.id, findings);
    }
    return;
  }
  // A duplicate never makes a card. Without an open one to join, it stays in the
  // queue for a person.
  const original = originalCard(stmts, ticket, findings.duplicateOf);
  if (!original) return;
  const open = isOpenCard(stmts, original);
  if (open && hasUnreviewedReport(original) && original.source_id) {
    await file(deps, ticket, original.source_id, findings);
    return;
  }
  if (!commentsAllowed(deps, ticket.project_id)) return;
  commentOnCard(deps, ticket, original, findings);
  if (open) link(deps, ticket, original);
}

function originalCard(
  stmts: Stmts,
  ticket: SupportTicketRow,
  originalId: string,
): KanbanCardRow | null {
  const original = getSupportTicket(originalId);
  if (!original || original.project_id !== ticket.project_id) return null;
  return (
    cardById(stmts, original.converted_card_id) ??
    cardById(stmts, getSignalCard(signalRef(ticket.project_id, original.id))?.cardId)
  );
}

async function file(
  deps: SignalCardDeps,
  ticket: SupportTicketRow,
  sourceId: string,
  findings: TicketFindings,
): Promise<void> {
  const ref = signalRef(ticket.project_id, sourceId);
  const linkTo = (cardId: string | null | undefined): void => {
    const card = cardById(deps.stmts, cardId);
    const fresh = getSupportTicket(ticket.id);
    // A person may have closed or converted the ticket while the session started.
    if (card && fresh && isOpenTicket(fresh)) link(deps, fresh, card);
  };
  // Whether an open card of the signal stands for this ticket too. After a
  // failure that is sure only for the ticket's own signal: its card may have been
  // filed before the session start failed.
  let onCard = sourceId === ticket.id;
  try {
    const { outcome } = await fileSignalCard(
      deps,
      {
        ...ref,
        title: cardTitle(ticket, findings),
        evidence: ticketEvidence(ticket, findings),
      },
      linkTo,
    );
    onCard = outcome !== 'held' && outcome !== 'off';
  } finally {
    const signal = onCard ? getSignalCard(ref) : null;
    if (signal?.cardState === 'open') linkTo(signal.cardId);
  }
}

function link(deps: SignalCardDeps, ticket: SupportTicketRow, card: KanbanCardRow): void {
  linkTicketToCard(deps.stmts, ticket, card);
  void linkTicketReplayToCard(deps.stmts, ticket, card.id);
  deps.broadcast({ type: 'kanban_update', projectId: ticket.project_id });
  deps.broadcast({
    type: 'support_ticket_updated',
    projectId: ticket.project_id,
    unreadCount: countUnreadSupportTickets(ticket.project_id),
    ticket: serializeSupportTicketForBroadcast(getSupportTicket(ticket.id) ?? ticket),
  });
}

/** What the core asks before it writes, for a card the core does not know. */
function commentsAllowed(deps: SignalCardDeps, projectId: string): boolean {
  return (
    (deps.mayRun ? deps.mayRun() : hubJobMayRun('signal-cards')) &&
    signalSettings(deps.findProject(projectId)).sources.bugReports.fileCards
  );
}

/**
 * At most once an hour, as on a signal card, because the reports come from a
 * public form. Once per ticket: one left in the queue may be investigated again.
 */
function commentOnCard(
  deps: SignalCardDeps,
  ticket: SupportTicketRow,
  card: KanbanCardRow,
  findings: TicketFindings,
): void {
  const now = (deps.now ?? Date.now)();
  const comments = deps.stmts.getKanbanCardComments.all(card.id) as Array<{
    author: string;
    content: string;
    created_at: string;
  }>;
  if (comments.some((c) => c.author === COMMENT_AUTHOR && c.content.includes(ticket.id))) return;
  const last = Math.max(
    0,
    ...comments
      .filter((c) => c.author === COMMENT_AUTHOR)
      .map((c) => Date.parse(`${c.created_at.replace(' ', 'T')}Z`)),
  );
  if (now - last < SIGNAL_COMMENT_INTERVAL_MS) return;
  const others = ticketsOfCard(ticket.project_id, card.id).filter((t) => t.id !== ticket.id);
  deps.stmts.createKanbanCardComment.run(
    randomUUID(),
    card.id,
    COMMENT_AUTHOR,
    recurrenceComment(ticketEvidence(ticket, findings), others.length + 1, now),
  );
  deps.broadcast({ type: 'kanban_update', projectId: ticket.project_id });
}

/** A person closed the ticket. A duplicate says nothing about its original's card. */
export function reportTicketClosed(
  deps: Pick<SignalCardDeps, 'stmts' | 'broadcast' | 'now' | 'mayRun'>,
  ticket: SupportTicketRow,
): void {
  try {
    resolveSignal(deps, {
      ...signalRef(ticket.project_id, ticket.id),
      note:
        ticket.status === 'wont_do'
          ? `The support ticket was closed as "Won't do": ${ticket.wont_do_reason ?? ''}`
          : 'The support ticket was closed as done.',
    });
  } catch (err) {
    warn(ticket.id, err);
  }
}

const warn = (ticketId: string, err: unknown): void =>
  console.warn(
    `[support-ticket-signal] ticket ${ticketId}:`,
    err instanceof Error ? err.message : String(err),
  );

const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The investigation's summary, unless it repeats the report word for word. */
function cardTitle(ticket: SupportTicketRow, findings: TicketFindings): string {
  const summary = (findings.summary ?? '').replace(/\s+/g, ' ').trim();
  const title = words(summary);
  const report = ` ${words(`${ticket.subject} ${ticket.body}`).join(' ')} `;
  const quoted = title.some(
    (_, i) =>
      i + QUOTED_WORDS <= title.length &&
      report.includes(` ${title.slice(i, i + QUOTED_WORDS).join(' ')} `),
  );
  if (title.length === 0 || quoted) return `Defect in support ticket ${ticket.id.slice(0, 8)}`;
  return summary.slice(0, MAX_TITLE);
}

/** The two voices never share a block: the investigation's is first, the reporter's are the samples. */
function ticketEvidence(ticket: SupportTicketRow, findings: TicketFindings): SignalEvidence {
  const files = listSupportTicketAttachments(ticket.id).length + (ticket.screenshot_ref ? 1 : 0);
  return {
    whatHappened: [
      "The Hub's investigation wrote this and the steps to reproduce from the report alone. It did not run them.",
      '',
      `Summary: ${findings.summary ?? 'none'}`,
      ...(findings.suspectedArea ? [`Suspected area: ${findings.suspectedArea}`] : []),
      ...(findings.severityAssessment ? [`Severity: ${findings.severityAssessment}`] : []),
      '',
      `Support ticket: ${ticket.id} (${ticket.type}, reported as ${ticket.severity})`,
      ...(files > 0
        ? [
            `The reporter attached ${files} ${files === 1 ? 'file' : 'files'}. A person can open them on the ticket, on the Customer Issues page. A session the Hub starts by itself does not get them.`,
          ]
        : []),
      ...(ticket.replay_ref ? ['The ticket has a session replay, on the same page.'] : []),
    ].join('\n'),
    firstSeen: `${ticket.created_at.replace(' ', 'T')}Z`,
    samples: reporterQuotes(ticket),
    reproSteps: findings.reproSteps,
  };
}

function reporterQuotes(ticket: SupportTicketRow): string[] {
  const report = [ticket.subject, ticket.body].filter((part) => part.trim()).join('\n\n');
  const parts = Array.from({ length: Math.ceil(report.length / QUOTE_CHARS) }, (_, i) =>
    report.slice(i * QUOTE_CHARS, (i + 1) * QUOTE_CHARS),
  );
  return parts.slice(0, MAX_QUOTES).map((part, i) => {
    const of = parts.length > 1 ? `, part ${i + 1} of ${parts.length}` : '';
    return `The reporter's words, not checked${of}:\n${part}`;
  });
}
