/**
 * Projects with a production deployment that waits for approval and has already
 * recorded what it ships: a card nobody finished, with the support ticket it is
 * for. No page records release items while a deployment waits, so this does.
 *
 * Moving the ticket, deleting the card and approving use a project up, so each
 * thing to try has its own.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ensureDeploymentReleaseItem } from '../deploy/deployment-store.js';
import {
  convertSupportTicketToCard,
  createSupportTicket,
  updateSupportTicketStatus,
} from '../support-tickets-store.js';
import type { Send } from './always-ask.js';
import { createCheckout } from './bulk/create-hub.js';

interface SeedTicket {
  subject: string;
  reporterEmail: string;
  /** Status New again, still on its card. */
  reopened?: boolean;
}

interface SeedCard {
  title: string;
  inRelease: boolean;
  /** The release item names the first one, the others are its duplicates. */
  tickets?: SeedTicket[];
}

export interface TicketReleaseProject {
  id: string;
  name: string;
  cards: SeedCard[];
}

const CARD_X = 'Keep the basket when Home is pressed';
const CARD_Y = 'Restore the basket after a restart';

const TICKET_A: SeedTicket = {
  subject: 'My basket is empty after pressing Home',
  reporterEmail: 'reporter-a@example.com',
};
const REOPENED_A: SeedTicket = { ...TICKET_A, reopened: true };

export const TICKET_RELEASE_PROJECTS: readonly TicketReleaseProject[] = [
  {
    id: 'ticket-release-moved',
    name: 'Ticket release (moved, with a duplicate)',
    cards: [
      {
        title: CARD_X,
        inRelease: true,
        tickets: [
          REOPENED_A,
          { subject: 'Lost everything I had picked', reporterEmail: 'reporter-b@example.com' },
        ],
      },
      { title: CARD_Y, inRelease: false },
    ],
  },
  {
    id: 'ticket-release-badge',
    name: 'Ticket release (moved, Released badge)',
    cards: [
      { title: CARD_X, inRelease: true, tickets: [REOPENED_A] },
      {
        title: 'Print the receipt in the chosen language',
        inRelease: true,
        tickets: [{ subject: 'My receipt is in German', reporterEmail: 'reporter-c@example.com' }],
      },
      { title: CARD_Y, inRelease: false },
    ],
  },
  {
    id: 'ticket-release-card-deleted',
    name: 'Ticket release (card to delete)',
    cards: [{ title: CARD_X, inRelease: true, tickets: [TICKET_A] }],
  },
  {
    id: 'ticket-release-deleted-then-linked',
    name: 'Ticket release (card to delete, then link)',
    cards: [
      { title: CARD_X, inRelease: true, tickets: [REOPENED_A] },
      { title: CARD_Y, inRelease: false },
    ],
  },
  {
    id: 'ticket-release-same-release',
    name: 'Ticket release (moved within the release)',
    cards: [
      { title: CARD_X, inRelease: true, tickets: [REOPENED_A] },
      { title: CARD_Y, inRelease: true },
    ],
  },
];

/** Leaves a project alone when an earlier boot added it. */
export async function seedTicketReleases(opts: {
  send: Send;
  dataDir: string;
  projects?: readonly TicketReleaseProject[];
}): Promise<void> {
  const { send } = opts;
  const known = new Set(
    (await send<Array<{ id: string }>>('GET', '/api/projects')).map((project) => project.id),
  );
  for (const { id: projectId, name, cards } of opts.projects ?? TICKET_RELEASE_PROJECTS) {
    if (known.has(projectId)) continue;
    const base = `/api/projects/${projectId}`;
    const cwd = path.join(opts.dataDir, 'fixture-checkouts', projectId);
    if (!existsSync(path.join(cwd, '.git'))) createCheckout(cwd, name);
    await send('POST', '/api/projects', {
      ...{ id: projectId, name, color: '#14B8A6', icon: '🎫', cwd },
      commands: { install: 'true' },
    });
    await send('PUT', `${base}/deploy/settings`, {
      environments: {
        production: {
          approval: true,
          'runs-on': 'host',
          steps: [{ name: 'Publish the start page', run: 'echo published' }],
        },
      },
    });

    const { columns } = await send<{ columns: Array<{ id: string; name: string }> }>(
      'GET',
      `${base}/board`,
    );
    const columnId = columns.find((column) => column.name === 'In Progress')!.id;
    const shipped: string[] = [];
    for (const { title, inRelease, tickets = [] } of cards) {
      const card = await send<{ id: string }>('POST', `${base}/board/cards`, { title, columnId });
      if (inRelease) shipped.push(card.id);
      for (const [n, { subject, reporterEmail, reopened }] of tickets.entries()) {
        const body = `${subject}. It happened twice today.`;
        const ticket = createSupportTicket({
          projectId,
          type: 'bug',
          subject,
          body,
          reporterEmail,
        });
        if (n === 0) {
          await send('POST', `${base}/support-tickets/${ticket.id}/link-card`, { cardId: card.id });
        } else {
          // The route links one ticket to a card; the Hub links duplicates like this.
          convertSupportTicketToCard(ticket.id, card.id);
        }
        if (reopened) updateSupportTicketStatus(ticket.id, 'new');
      }
    }

    const { deployment } = await send<{ deployment: { id: string } }>(
      'POST',
      `${base}/deployments`,
      { environment: 'production', ref: 'main' },
    );
    for (const cardId of shipped) {
      ensureDeploymentReleaseItem({ deploymentId: deployment.id, cardId });
    }
  }
}
