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
  expect(of('Cache rebuilt')).toMatchObject({ cardId: null, heldReason: 'daily_limit' });
  const cpu = of('Web server CPU high');
  expect(cpu).toMatchObject({ source: 'infra_alert', count: 2, cardState: 'open' });
  expect(cpu).toMatchObject({ sessionId: null, resolvedAt: null });
  const rules = (await agent.get(`/api/projects/${projectId}/infra/alert-rules`).expect(200)).body
    .rules as Array<{ name: string; fileCard: boolean }>;
  expect(rules.map((r) => [r.name, r.fileCard]).sort()).toEqual([
    ['Web server CPU high', true],
    ['Web server network quiet', false],
  ]);
});
