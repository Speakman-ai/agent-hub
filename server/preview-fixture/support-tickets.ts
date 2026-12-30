/**
 * Support tickets the investigation has judged: one whose card the Hub filed, a
 * repeat of it linked to the same card, and a question that filed nothing.
 */
import type { AssignCardDeps } from '../kanban-assign.js';
import { investigateSupportTicket } from '../support-ticket-investigation.js';
import { createSupportTicket } from '../support-tickets-store.js';

const TICKETS = [
  {
    subject: 'My basket is empty again',
    body: 'I put two things in the basket, went back to the start page, and the basket was empty.',
    answer: {
      summary: 'The basket is emptied when the start page opens',
      verdict: 'reproducible_defect',
      repro_steps: ['Put two items in the basket', 'Press Home', 'Open the basket'],
      suspected_area: 'the basket state of the start page',
      severity_assessment: 'agree, customers lose their order',
    },
  },
  {
    subject: 'Lost my order',
    body: 'Everything I had picked was gone after I pressed Home.',
    answer: {
      summary: 'Picked items are gone after pressing Home',
      verdict: 'reproducible_defect',
      repro_steps: ['Pick an item', 'Press Home'],
      // The newest earlier ticket.
      duplicate_of: 'T1',
    },
  },
  {
    subject: 'Can I pay in cash?',
    body: 'I only see card payment. Is there a way to pay in cash?',
    answer: { summary: 'Asks whether the kiosk takes cash', verdict: 'question' },
  },
];

export async function seedFixtureInvestigatedTickets(
  projectId: string,
  deps: AssignCardDeps,
): Promise<void> {
  for (const { subject, body, answer } of TICKETS) {
    const ticket = createSupportTicket({ projectId, type: 'bug', subject, body });
    await investigateSupportTicket(ticket.id, {
      config: deps.config,
      runner: async () => JSON.stringify(answer),
      signals: { ...deps, mayRun: () => true },
    });
  }
}
