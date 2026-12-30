import type supertest from 'supertest';
import { beforeAll, expect, it, vi } from 'vitest';

vi.mock('../per-user-cli-spawn.js', async (original) => ({
  ...(await original<typeof import('../per-user-cli-spawn.js')>()),
  assertEngineCredsOrThrow: vi.fn(),
}));

import { getStmts } from '../db.js';
import type { AssignCardDeps } from '../kanban-assign.js';
import { getRequest } from '../test/helpers.js';
import { SIGNAL_HELD_REASONS, type SignalList } from '../../shared/utils/signals.js';
import type { LogIssueSignalCard } from '../../shared/utils/logIssueSignal.js';
import type { HubRequest } from './seed.js';
import { seedFixtureSignals } from './signals.js';

let agent: supertest.Agent;
let deps: AssignCardDeps;
const request: HubRequest = async (method, url, body) => {
  const req = agent[method.toLowerCase() as 'get' | 'post'](url);
  const res = await (body && 'json' in body ? req.send(body.json as object) : req);
  return { status: res.status, body: res.body };
};
beforeAll(async () => {
  agent = await getRequest();
  deps = (await import('../index.js')).routeDeps;
}, 60_000);

it('leaves a project with a signal in every state, once', async () => {
  const projectId = `kiosk-${Date.now()}`;
  const seed = () => seedFixtureSignals({ request, cwd: '/tmp', deps, projectId });
  expect(await seed()).toBe(true);
  expect(await seed()).toBe(false);

  const { signals } = (await agent.get(`/api/projects/${projectId}/signals`).expect(200))
    .body as SignalList;
  const held = signals.flatMap((s) => (s.heldReason ? [s.heldReason] : []));
  expect(held.sort()).toEqual([...SIGNAL_HELD_REASONS].sort());
  const of = (title: string) => signals.find((s) => s.title.includes(title))!;
  expect(of('Payment provider')).toMatchObject({ cardState: 'open', cardColumn: 'In Progress' });
  expect(of('Payment provider').sessionId).toBeTruthy();
  expect(of('wrong time')).toMatchObject({ cardColumn: 'To Do', sessionId: null });
  expect(of('after midnight')).toMatchObject({ count: 4, resolvedAt: expect.any(String) });
  expect(getStmts().getKanbanCardComments.all(of('after midnight').cardId)).toHaveLength(4);
  expect(of('falls back to English').previousCardId).toBeTruthy();
  expect(of('too green')).toMatchObject({ cardState: 'cancelled', heldReason: 'card_cancelled' });
  const cpu = of('Web server CPU high');
  expect(cpu).toMatchObject({ source: 'infra_alert', count: 2, cardState: 'open' });
  expect(cpu).toMatchObject({ sessionId: null, resolvedAt: null });
  const rules = (await agent.get(`/api/projects/${projectId}/infra/alert-rules`).expect(200)).body
    .rules as Array<{ name: string; fileCard: boolean }>;
  expect(rules.map((r) => [r.name, r.fileCard]).sort()).toEqual([
    ['Web server CPU high', true],
    ['Web server network quiet', false],
  ]);
  expect(of('cache could not')).toMatchObject({ cardId: null, heldReason: 'daily_limit' });

  const { issues } = (await agent.get(`/api/projects/${projectId}/logs/issues`).expect(200))
    .body as {
    issues: Array<{
      id: string;
      title: string;
      status: string;
      eventCount: number;
      signalCard: LogIssueSignalCard | null;
    }>;
  };
  expect(issues).toHaveLength(14);
  const cardOf = (title: string) => issues.find((i) => i.title.includes(title))!.signalCard!;
  expect(cardOf('Payment provider')).toMatchObject({ sessionId: of('Payment provider').sessionId });
  const spiking = cardOf('Inventory sync');
  expect(spiking).toMatchObject({ cardColumn: 'To Do', sessionId: null, heldReason: null });
  expect(getStmts().getKanbanCardComments.all(spiking.cardId)).toEqual([
    expect.objectContaining({ content: expect.stringContaining('25 errors in the last 10') }),
  ]);

  expect(issues.find((i) => i.title.includes('Analytics beacon'))).toMatchObject({
    ...{ status: 'ignored', eventCount: 28, signalCard: null },
  });
  expect(issues.find((i) => i.title.includes('Receipt printer'))!.eventCount).toBe(28);
  const printer = cardOf('Receipt printer');
  expect(printer).toMatchObject({ cardState: 'open', cardColumn: 'To Do' });
  expect(signals.filter((s) => s.title.includes('Receipt printer'))).toHaveLength(1);
  expect(getStmts().getKanbanCardComments.all(printer.cardId)).toEqual([
    expect.objectContaining({ content: expect.stringContaining('Log issue resolved at') }),
  ]);

  const seenAgain = (cardId: string | null) =>
    (getStmts().getKanbanCardComments.all(cardId) as Array<{ content: string }>).flatMap(
      (c) => /^Seen again: (.*) in total/.exec(c.content)?.[1] ?? [],
    );
  const text = (cardId: string | null) =>
    (getStmts().getKanbanCard.get(cardId) as { description: string }).description;
  for (const [title, count, times, again] of [
    ['Card reader did not answer', 37, '37 times', 1],
    ['not accepted by the kitchen', 37, '37 times', 2],
    ['Coupon could not', 38, '38 times', 1],
    ['Barcode scanner', 1, '1 time', 1],
  ] as const) {
    const { cardId, count: counted, cardState, heldReason } = of(title);
    expect({ title, counted, cardState, heldReason }).toEqual({
      ...{ title, counted: count, cardState: 'open', heldReason: null },
    });
    expect(issues.find((i) => i.title.includes(title))!.eventCount).toBe(count);
    expect(text(cardId)).toContain(`- Seen ${times}\n`);
    expect(seenAgain(cardId)).toEqual(Array(again).fill(times));
  }
  const firstCoupon = of('Coupon could not').previousCardId;
  expect(text(firstCoupon)).toContain('- Seen 37 times\n');
  const { cards, columns } = (await agent.get(`/api/projects/${projectId}/board`).expect(200))
    .body as {
    cards: Array<{ id: string; column_id: string }>;
    columns: Array<{ id: string; name: string }>;
  };
  expect(cards.find((c) => c.id === firstCoupon)!.column_id).toBe(
    columns.find((c) => c.name === 'Done')!.id,
  );

  for (const [title, ...builds] of [
    ['Cash drawer', '2.14.0 3f9c1d2', 'null 3f9c1d2'],
    ['Loyalty points', '2.14.0 8b27e4f', '2.15.0 8b27e4f'],
    ['Ticket layout', 'null d41a7c6', 'null d41a7c6'],
  ] as const) {
    const { id, eventCount, signalCard } = issues.find((i) => i.title.includes(title))!;
    expect({ title, eventCount, state: signalCard?.cardState }).toEqual({
      ...{ title, eventCount: 28, state: 'done' },
    });
    expect(signals.filter((s) => s.title.includes(title))).toHaveLength(1);
    expect(of(title).previousCardId).toBeNull();
    expect(getStmts().getKanbanCardComments.all(signalCard!.cardId)).toEqual([]);
    const { releases } = (
      await agent.get(`/api/projects/${projectId}/logs/issues/${id}`).expect(200)
    ).body as { releases: Array<{ release: string | null; commitSha: string }> };
    expect(releases.map((r) => `${r.release} ${r.commitSha.slice(0, 7)}`).sort()).toEqual(builds);
  }

  const tickets = (
    await agent.get(`/api/projects/${projectId}/support-tickets?status=new,converted`).expect(200)
  ).body as Array<{ subject: string; ai_verdict: string; converted_card: object | null }>;
  const ticket = (subject: string) => tickets.find((t) => t.subject.includes(subject))!;
  const basket = ticket('basket is empty').converted_card;
  expect(basket).toMatchObject({ signal_source: 'bug_report' });
  expect(ticket('Lost my order').converted_card).toEqual(basket);
  expect(ticket('pay in cash')).toMatchObject({ ai_verdict: 'question', converted_card: null });
  expect(of('basket is emptied').count).toBe(2);
});
