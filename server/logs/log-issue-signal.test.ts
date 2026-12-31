/** Log issues filing signal cards, from an ingest request to the board, through the real core. */
import '../test/setup.js';
import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../per-user-cli-spawn.js', async (original) => ({
  ...(await original<typeof import('../per-user-cli-spawn.js')>()),
  assertEngineCredsOrThrow: vi.fn(),
}));

import { getStmts } from '../db.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import { getSessionOwner } from '../session-ownership.js';
import type { SignalCardDeps } from '../signals/signal-cards.js';
import * as signalCards from '../signals/signal-cards.js';
import createBoardRoutes from '../routes/board.js';
import { createAgent, createProject, getRequest } from '../test/helpers.js';
import type { ChatMessage, KanbanCardRow, SessionRow } from '../types.js';
import { createUser } from '../users-store.js';
import { signalSettings, type SignalSettings } from '../../shared/utils/signals.js';
import type { LogIssueSignalCard } from '../../shared/utils/logIssueSignal.js';
import { startLogIssueSignals } from './log-issue-signal.js';
import { subscribeLogIssueActivity } from './log-issue-activity.js';
import { getIssue } from './log-issues-store.js';
import { createLogSource } from './log-sources-store.js';
import { flushLogWriteQueue, resetLogWriteQueueForTests } from './log-write-queue.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let request: supertest.Agent;
let deps: SignalCardDeps;
let ownerId: string;
let signals: ReturnType<typeof startLogIssueSignals>;
const chat = vi.fn<(ws: unknown, message: ChatMessage) => Promise<void>>();
const file = vi.spyOn(signalCards, 'fileSignalCard');

beforeAll(async () => {
  request = await getRequest();
  const { routeDeps } = await import('../index.js');
  // The routes start sessions through this object too.
  routeDeps.handleChat = chat;
  deps = { ...routeDeps, handleChat: chat };
  ownerId = createUser({
    username: `log-signals-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(ownerId, getActiveOrgId(), 'User');
}, 60_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2099, 5, 1, 12) });
  resetLogWriteQueueForTests(); // It keeps the clock it was made with.
  chat.mockReset().mockResolvedValue(undefined);
  file.mockClear();
  signals = startLogIssueSignals(deps);
});
afterEach(() => {
  signals.stop();
  vi.useRealTimers();
});

const CARDS = { fileCards: true, autoCreateSessions: false, buildLevel: 'manual' as const };

interface Issue {
  id: string;
  status: string;
  eventCount: number;
  signalCard: LogIssueSignalCard | null;
}

async function setup(logIssues: SignalSettings['sources']['logIssues'] = CARDS) {
  const projectId = (await createProject()).id as string;
  await createAgent({ projectId, role: 'dev', name: 'Dev' });
  const project = findProject(projectId)!;
  const none = signalSettings(null);
  project.signals = {
    ...none,
    sources: { ...none.sources, logIssues },
    sessionOwnerUserId: ownerId,
  };
  const { token } = createLogSource(
    { projectId, name: 'api', serviceName: 'checkout', environment: 'production' },
    Date.now(),
  );
  const base = `/api/projects/${projectId}/logs/issues`;
  const errors = async (count: number, over: Record<string, unknown> = {}, each: object[] = []) => {
    const { release = '1.0.0', ...rest } = over;
    const records = Array.from({ length: count }, (_, i) => ({
      timeUnixMillis: Date.now(),
      severityText: 'ERROR',
      body: 'Payment failed',
      attributes: { 'exception.type': 'PaymentError' },
      resource: release ? { 'service.version': release } : {},
      ...rest,
      ...each[i],
    }));
    const res = await request
      .post('/api/logs/ingest')
      .set('Authorization', `Bearer ${token}`)
      .send({ records });
    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(count);
    flushLogWriteQueue();
    await signals.settled();
  };
  const issues = async () => (await request.get(base).expect(200)).body.issues as Issue[];
  const issue = async () => (await issues())[0]!;
  const cards = async () =>
    (await request.get(`/api/projects/${projectId}/board`).expect(200)).body as {
      cards: Array<KanbanCardRow & { signal_source: string | null }>;
      columns: Array<{ id: string; name: string }>;
    };
  const move = async (cardId: string, name: string) => {
    const column = (await cards()).columns.find((c) => c.name === name)!;
    getStmts().moveKanbanCard.run(column.id, 0, cardId);
  };
  const act = async (action: 'resolve' | 'ignore' | 'reopen') =>
    request.post(`${base}/${(await issue()).id}/${action}`).expect(200);
  const fix = async (body = {}) => request.post(`${base}/${(await issue()).id}/fix`).send(body);
  /** One error an hour, long enough to have a usual rate. */
  const usualRate = async (hours = 3) => {
    for (let i = 0; i < hours; i++) {
      await errors(1);
      pass(HOUR);
    }
  };
  return { projectId, project, base, errors, issues, issue, cards, move, act, fix, usualRate };
}

const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
/** Without the note that the session has no worktree, which comes whenever that failed. */
const comments = (cardId: string) =>
  (getStmts().getKanbanCardComments.all(cardId) as Array<{ content: string }>)
    .map((c) => c.content)
    .filter((content) => !content.includes('Worktree creation failed'));

describe('a new log issue', () => {
  it('files one card with its evidence, however many records follow', async () => {
    const { errors, issue, cards } = await setup();
    await errors(3, { body: 'Payment 4711 failed' });
    await errors(2, { body: 'Payment 4712 failed' });
    pass(MINUTE);
    await errors(40, { body: 'Payment 4713 failed' });

    const { signalCard, id } = await issue();
    expect(signalCard).toMatchObject({ cardState: 'open', cardColumn: 'To Do', sessionId: null });
    const filed = (await cards()).cards;
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({
      id: signalCard!.cardId,
      signal_source: 'log_issue',
      source_id: id,
      assignee: null,
      title: expect.stringMatching(/^Log issue: PaymentError/),
    });
    const text = filed[0]!.description!;
    expect(text).toContain('Payment 4711 failed');
    expect(text).toContain('- Seen 3 times');
    expect(text).toContain('- First seen: 2099-06-01 12:00 UTC');
    expect(text).toContain('- Last seen: 2099-06-01 12:00 UTC');
    expect(text).toContain('- Release: `1.0.0`');
    expect(text).toContain('- Environment: `production`');
    expect(chat).not.toHaveBeenCalled();
  });

  it('names the file of the app the error came from', async () => {
    const { errors } = await setup();
    const from = async (type: string, ...stack: string[]) => {
      const attributes = { 'exception.type': type, 'exception.stacktrace': stack.join('\n') };
      await errors(1, { attributes });
      return file.mock.calls.at(-1)![1].evidence.path;
    };
    expect(
      await from(
        'NodeError',
        'NodeError: x at 10:30',
        '    at run (node:internal/process:9:1)',
        '    at call (/app/node_modules/lib/index.js:3:9)',
        '    at pay (/app/src/checkout/pay.ts:41:7)',
      ),
    ).toBe('/app/src/checkout/pay.ts');
    expect(await from('PyError', 'Traceback', '  File "shop/pay.py", line 4, in pay')).toBe(
      'shop/pay.py',
    );
    expect(await from('BareError', 'BareError: no frames')).toBeNull();
  });

  it('calls the core once, not for each record or batch', async () => {
    const { errors } = await setup();
    for (let i = 0; i < 10; i++) await errors(30);
    expect(file).toHaveBeenCalledTimes(1);
  });

  it('quotes the latest different records, cut short, and no other field of them', async () => {
    const { errors, cards } = await setup();
    const attributes = {
      'exception.type': 'OrderError',
      'exception.stacktrace': 'OrderError\n at order (src/order.ts:1)\n a\n b\n c\n deep-frame',
      'http.request.header.x-shop': 'header-value',
    };
    const orders = [1, 1, 2, 3, 4].map((n) => ({
      body: `Order ${n} failed ${'x '.repeat(5000)}`,
      attributes,
    }));
    await errors(orders.length, {}, orders);
    const text = (await cards()).cards[0]!.description!;
    expect(text.match(/2099-06-01T12:00:00.000Z ERROR Order \d/g)).toEqual(
      [4, 3, 2].map((n) => `2099-06-01T12:00:00.000Z ERROR Order ${n}`),
    );
    expect(text).toContain('src/order.ts:1');
    expect(text).not.toMatch(/deep-frame|header-value/);
    expect(text.length).toBeLessThan(5000);
  });

  it('files nothing below error level until an error arrives', async () => {
    const { errors, issues, cards } = await setup();
    await errors(1, { severityText: 'WARN', severityNumber: 13 });
    expect((await issues())[0]).toMatchObject({ signalCard: null });
    expect((await cards()).cards).toEqual([]);
    await errors(1);
    expect((await cards()).cards).toHaveLength(1);
  });

  it('files nothing while the source is off, also not later for the same issue', async () => {
    const { project, errors, cards } = await setup({ ...CARDS, fileCards: false });
    await errors(1);
    project.signals!.sources.logIssues = CARDS;
    pass(HOUR);
    await errors(1);
    expect((await cards()).cards).toEqual([]);
  });

  it("starts a session at the source's build level, for the session owner", async () => {
    const { errors, issue } = await setup({
      ...CARDS,
      autoCreateSessions: true,
      buildLevel: 'push',
    });
    await errors(1);
    const { signalCard } = await issue();
    expect(signalCard!.cardColumn).toBe('In Progress');
    const session = getStmts().getSession.get(signalCard!.sessionId) as SessionRow;
    expect(session.finalize_automation).toBe('push');
    expect(getSessionOwner(session.id)).toBe(ownerId);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('is tried again with a later error when the daily limit held it', async () => {
    const { project, errors, issues, cards } = await setup();
    project.signals!.cardsPerDay = 1;
    await errors(1);
    await errors(1, { body: 'Stock is empty', attributes: {} });
    const held = (await issues()).find((i) => i.signalCard?.cardId === null)!;
    expect(held.signalCard!.heldReason).toBe('daily_limit');
    project.signals!.cardsPerDay = 5;
    await errors(1, { body: 'Stock is empty', attributes: {} });
    expect((await cards()).cards).toHaveLength(1);
    pass(11 * MINUTE);
    await errors(1, { body: 'Stock is empty', attributes: {} });
    expect((await cards()).cards).toHaveLength(2);
  });

  it('is ingested when filing fails, and filed with a later error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { errors, issue, cards } = await setup();
    file.mockRejectedValueOnce(new Error('database is locked'));
    await errors(2);
    expect(await issue()).toMatchObject({ eventCount: 2, signalCard: null });
    pass(11 * MINUTE);
    await errors(1);
    expect((await cards()).cards).toHaveLength(1);
  });

  it('is left alone by a second Hub', async () => {
    const { errors, cards } = await setup();
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    await errors(1);
    vi.unstubAllEnvs();
    expect((await cards()).cards).toEqual([]);
  });
});

describe('a spike', () => {
  it('comments on the open card, once while it lasts', async () => {
    const { errors, issue, cards, usualRate } = await setup();
    await usualRate();
    await errors(19);
    const cardId = (await issue()).signalCard!.cardId!;
    expect(comments(cardId)).toEqual([]);
    await errors(5);
    await errors(200);
    expect((await cards()).cards).toHaveLength(1);
    const [comment, ...more] = comments(cardId);
    expect(more).toEqual([]);
    expect(comment).toContain('Seen again: 27 times in total');
    expect(comment).toContain('24 errors in the last 10 minutes, usually less than 1.');
  });

  it('files a new card after the first one is done', async () => {
    const { errors, issue, cards, move, usualRate } = await setup();
    await usualRate();
    const first = (await issue()).signalCard!.cardId!;
    await move(first, 'Done');
    await errors(1);
    expect((await cards()).cards).toHaveLength(1);
    await errors(30);
    const { signalCard } = await issue();
    expect(signalCard).toMatchObject({ cardState: 'open' });
    expect(signalCard!.cardId).not.toBe(first);
    expect(comments(first)[0]).toContain('The problem came back');
  });

  it('files a card for an issue that has none yet', async () => {
    const { project, errors, cards, usualRate } = await setup({ ...CARDS, fileCards: false });
    await usualRate();
    project.signals!.sources.logIssues = CARDS;
    await errors(25);
    expect((await cards()).cards).toHaveLength(1);
  });

  it("is measured against the issue's usual rate and the project's threshold", async () => {
    const busy = await setup();
    for (let i = 0; i < 18; i++) {
      await busy.errors(30);
      pass(10 * MINUTE);
    }
    file.mockClear();
    await busy.errors(100);
    expect(file).not.toHaveBeenCalled();
    await busy.errors(100);
    expect(file).toHaveBeenCalledTimes(1);

    const strict = await setup();
    const url = `/api/projects/${strict.projectId}/logs/settings`;
    expect((await request.get(url).expect(200)).body).toEqual({ spikeThreshold: 20 });
    await request.patch(url).send({ spikeThreshold: 0 }).expect(400);
    await request.patch(url).send({ spikeThreshold: 5 }).expect(200);
    await strict.usualRate();
    file.mockClear();
    await strict.errors(4);
    expect(file).not.toHaveBeenCalled();
    await strict.errors(1);
    expect(file).toHaveBeenCalledTimes(1);
  });
});

describe('an issue someone dealt with', () => {
  it('files nothing while it is ignored, also when it spikes', async () => {
    const { project, errors, act, usualRate } = await setup({ ...CARDS, fileCards: false });
    await usualRate();
    await act('ignore');
    project.signals!.sources.logIssues = CARDS;
    file.mockClear();
    await errors(50);
    expect(file).not.toHaveBeenCalled();
  });

  it('says on the card that it was resolved, one by one or in bulk', async () => {
    const one = await setup();
    await one.errors(1);
    await one.act('resolve');
    const cardOf = async (p: typeof one) => (await p.issue()).signalCard!;
    expect(comments((await cardOf(one)).cardId!)[0]).toContain('Log issue resolved');
    expect((await cardOf(one)).cardState).toBe('open');

    const bulk = await setup();
    await bulk.errors(1);
    const { id, signalCard } = await bulk.issue();
    await request
      .post(`${bulk.base}/bulk-status`)
      .send({ issueIds: [id], status: 'resolved' })
      .expect(200);
    expect(comments(signalCard!.cardId!)).toHaveLength(1);
  });

  it('files nothing for the builds it was resolved in, and files when a later one has it', async () => {
    const { errors, issue, move, act, usualRate } = await setup();
    await usualRate(1);
    await errors(1, { release: '1.1.0' });
    const first = (await issue()).signalCard!.cardId!;
    await move(first, 'Done');
    await act('resolve');
    pass(3 * HOUR);
    file.mockClear();
    await errors(50, { release: '1.1.0' });
    await errors(50, { release: '1.0.0' });
    await errors(1, { release: '0.9.0' });
    expect(file).not.toHaveBeenCalled();

    pass(MINUTE);
    await errors(1, { release: '1.2.0' });
    expect(file).toHaveBeenCalledTimes(1);
    const { signalCard } = await issue();
    expect(signalCard!.cardId).not.toBe(first);
    const card = getStmts().getKanbanCard.get(signalCard!.cardId) as KanbanCardRow;
    expect(card.description).toContain('It came back after the issue was resolved.');
    expect(card.description).toContain('- Release: `1.2.0`');
  });

  it('knows a build it was resolved in by its commit when the release is missing', async () => {
    const { projectId, errors, issue, cards, move, act, usualRate } = await setup({
      ...CARDS,
      autoCreateSessions: true,
    });
    const build = (release: string | null, commit: string) => ({
      resource: { ...(release && { 'service.version': release }), 'git.commit.sha': commit },
    });
    await errors(1, build('1.0.0', 'abc'));
    pass(HOUR);
    await usualRate();
    const first = (await issue()).signalCard!.cardId!;
    await move(first, 'Done');
    await act('resolve');
    pass(HOUR);
    const news: unknown[] = [];
    const unsubscribe = subscribeLogIssueActivity((batch) =>
      news.push(...batch.map((a) => a.signal).filter(Boolean)),
    );
    file.mockClear();
    chat.mockClear();

    await errors(1, build(null, 'abc'));
    await errors(50, build(null, 'abc'));
    expect(getIssue(projectId, (await issue()).id)!.resolved_in).not.toBeNull();
    expect(news).toEqual([]);
    expect(file).not.toHaveBeenCalled();
    expect((await cards()).cards).toHaveLength(1);
    expect(chat).not.toHaveBeenCalled();

    await errors(1, build('1.1.0', 'def'));
    unsubscribe();
    expect(news).toEqual(['returned']);
    expect((await cards()).cards).toHaveLength(2);
    expect((await issue()).signalCard!.cardId).not.toBe(first);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('counts an error without a release as a return, unless it is from before', async () => {
    const { errors, act } = await setup();
    await errors(1, { release: null });
    const before = Date.now();
    pass(MINUTE);
    await act('resolve');
    file.mockClear();
    pass(MINUTE);
    await errors(1, { release: null, timeUnixMillis: before });
    expect(file).not.toHaveBeenCalled();
    await errors(1, { release: null });
    expect(file).toHaveBeenCalledTimes(1);
  });
});

describe('Fix', () => {
  it("opens the session of the issue's card", async () => {
    const { errors, issue, cards, fix } = await setup({ ...CARDS, autoCreateSessions: true });
    await errors(1);
    const { signalCard } = await issue();
    const res = await fix();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      outcome: 'signal_card_session_opened',
      reused: true,
      cardId: signalCard!.cardId,
      sessionId: signalCard!.sessionId,
    });
    expect((await cards()).cards).toHaveLength(1);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('starts one session on a card that has none, for two people who click at once', async () => {
    const { errors, issue, cards, fix } = await setup();
    await errors(1);
    const cardId = (await issue()).signalCard!.cardId;
    const [a, b] = await Promise.all([fix(), fix()]);
    expect([a.body.outcome, b.body.outcome].sort()).toEqual([
      'signal_card_session_opened',
      'signal_card_session_started',
    ]);
    expect(a.body.sessionId).toBe(b.body.sessionId);
    expect(a.body.cardId).toBe(cardId);
    expect(a.body.issue.signalCard).toMatchObject({ cardId, sessionId: a.body.sessionId });
    expect((await cards()).cards).toHaveLength(1);
    expect(chat).toHaveBeenCalledTimes(1);

    const another = await fix({ startAnother: true });
    expect(another.body).toMatchObject({ outcome: 'signal_card_session_started', cardId });
    expect(another.body.sessionId).not.toBe(a.body.sessionId);
    expect((await cards()).cards).toHaveLength(1);
  });

  it('makes its own card without an open signal card, and a spike then goes on that card', async () => {
    const { project, errors, issue, cards, fix, usualRate } = await setup({
      ...CARDS,
      fileCards: false,
    });
    await usualRate();
    const res = await fix();
    expect(res.body).toMatchObject({ outcome: 'created', reused: false });
    project.signals!.sources.logIssues = CARDS;
    await errors(30);
    expect((await cards()).cards.map((c) => c.id)).toEqual([res.body.cardId]);
    expect((await issue()).signalCard).toBeNull();
    expect(comments(res.body.cardId)).toEqual([
      expect.stringContaining('30 errors in the last 10 minutes'),
    ]);
  });
});

it('a board move and an assignment announce themselves and change the card of the issue', async () => {
  const { projectId, project, errors, issue, cards } = await setup();
  await errors(1);
  const { cardId } = (await issue()).signalCard!;
  const { routeDeps } = await import('../index.js');
  const broadcast = vi.fn();
  const app = express().use(express.json());
  app.use(createBoardRoutes({ ...routeDeps, handleChat: chat, broadcast }));
  const card = `/api/projects/${projectId}/board/cards/${cardId}`;
  const announced = () =>
    broadcast.mock.calls.some(([e]) => e.type === 'kanban_update' && e.projectId === projectId);

  const assigned = await supertest(app)
    .post(`${card}/assign`)
    .send({ agentId: project.agents.find((a) => a.role === 'dev')!.id })
    .expect(200);
  expect(announced()).toBe(true);
  expect((await issue()).signalCard).toMatchObject({
    ...{ cardColumn: 'In Progress', cardState: 'open', sessionId: assigned.body.sessionId },
  });

  broadcast.mockClear();
  const done = (await cards()).columns.find((c) => c.name === 'Done')!;
  await supertest(app)
    .post(`${card}/move`)
    .send({ columnId: done.id, column_id: done.id, position: 0 })
    .expect(200);
  expect(announced()).toBe(true);
  expect((await issue()).signalCard).toMatchObject({ cardColumn: 'Done', cardState: 'done' });
});
