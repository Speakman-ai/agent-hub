import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type supertest from 'supertest';
import { beforeAll, expect, it, vi } from 'vitest';
import { getRequest } from '../test/helpers.js';
import type { KanbanCardRow, SupportTicketRow } from '../types.js';
import type { Send } from './always-ask.js';
import { seedTicketReleases, TICKET_RELEASE_PROJECTS } from './ticket-releases.js';

const A = 'reporter-a@example.com';
const B = 'reporter-b@example.com';
const C = 'reporter-c@example.com';

let agent: supertest.Agent;
const send: Send = async <T>(method: string, url: string, json?: unknown) => {
  const req = agent[method.toLowerCase() as 'get' | 'post' | 'put'](url);
  const res = await (json === undefined ? req : req.send(json as object));
  if (res.status >= 300) throw new Error(`${method} ${url}: ${res.status} ${res.text}`);
  return res.body as T;
};

const suffix = `-${Date.now()}`;
const projects = TICKET_RELEASE_PROJECTS.map((p) => ({ ...p, id: p.id + suffix }));
const seed = () =>
  seedTicketReleases({
    send,
    dataDir: mkdtempSync(path.join(os.tmpdir(), 'seed-ticket-releases-')),
    projects,
  });

beforeAll(async () => {
  agent = await getRequest();
  await seed();
  await seed();
}, 120_000);

interface Detail {
  deployment: { status: string };
  releaseItems: Array<{ card: { title: string }; supportTicket: { subject: string } | null }>;
}

async function open(id: string) {
  const base = `/api/projects/${id}${suffix}`;
  const { deployments } = await send<{ deployments: Array<{ id: string }> }>(
    'GET',
    `${base}/deployments`,
  );
  expect(deployments).toHaveLength(1);
  const url = `${base}/deployments/${deployments[0]!.id}`;
  const detail = () => send<Detail>('GET', url);
  const { cards } = await send<{ cards: KanbanCardRow[] }>('GET', `${base}/board`);
  const card = (start: string) => cards.find((c) => c.title.startsWith(start))!.id;
  const tickets = () =>
    send<SupportTicketRow[]>('GET', `${base}/support-tickets?status=new,converted`);
  const ticket = async (email: string) =>
    (await tickets()).find((t) => t.reporter_email === email)!;
  return {
    detail,
    ticket,
    link: async () =>
      send('POST', `${base}/support-tickets/${(await ticket(A)).id}/link-card`, {
        cardId: card('Restore'),
      }),
    deleteCard: () => agent.delete(`${base}/board/cards/${card('Keep')}`).expect(200),
    /** Who is told once the deployment is approved. */
    approve: async () => {
      expect((await detail()).deployment.status).toBe('awaiting_approval');
      await send('POST', `${url}/approve`, {});
      await vi.waitFor(async () => expect((await detail()).deployment.status).toBe('success'), {
        timeout: 20_000,
        interval: 50,
      });
      const { recipients } = await send<{ recipients: Array<{ recipient_email: string }> }>(
        'GET',
        `${url}/notification-recipients`,
      );
      return recipients.map((r) => r.recipient_email).sort();
    },
  };
}

it('records the release before the ticket is moved, with a duplicate on the card', async () => {
  const s = await open('ticket-release-moved');
  expect((await s.detail()).releaseItems).toMatchObject([
    {
      card: { title: 'Keep the basket when Home is pressed' },
      supportTicket: { subject: 'My basket is empty after pressing Home' },
    },
  ]);
  expect(await s.ticket(A)).toMatchObject({ status: 'new' });
  expect(await s.ticket(B)).toMatchObject({ status: 'converted' });
  await s.link();
  expect(await s.approve()).toEqual([B]);
}, 30_000);

it('has a second card whose ticket stays', async () => {
  const s = await open('ticket-release-badge');
  await s.link();
  expect(await s.approve()).toEqual([C]);
  expect((await s.ticket(A)).released_to_prod_at).toBeNull();
  expect((await s.ticket(C)).released_to_prod_at).toBeTruthy();
}, 30_000);

it('has a card to delete', async () => {
  const s = await open('ticket-release-card-deleted');
  await s.deleteCard();
  expect(await s.approve()).toEqual([A]);
  expect((await s.ticket(A)).released_to_prod_at).toBeTruthy();
}, 30_000);

it('has a card to delete and another to link the ticket to', async () => {
  const s = await open('ticket-release-deleted-then-linked');
  await s.deleteCard();
  await s.link();
  expect(await s.approve()).toEqual([]);
  expect((await s.ticket(A)).released_to_prod_at).toBeNull();
}, 30_000);

it('ships both cards in one release', async () => {
  const s = await open('ticket-release-same-release');
  await s.link();
  expect(await s.approve()).toEqual([A]);
  expect((await s.ticket(A)).released_to_prod_at).toBeTruthy();
}, 30_000);
