/** Filing cards from signals and starting their sessions, on the app's own database and routes. */
import '../test/setup.js';
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../per-user-cli-spawn.js', async (original) => ({
  ...(await original<typeof import('../per-user-cli-spawn.js')>()),
  assertEngineCredsOrThrow: vi.fn(),
}));

import { getStmts } from '../db.js';
import { publishLogIssueActivity } from '../logs/log-issue-activity.js';
import { startLogIssueSignals } from '../logs/log-issue-signal.js';
import { createLogSource } from '../logs/log-sources-store.js';
import { flushLogWriteQueue } from '../logs/log-write-queue.js';
import { assignKanbanCard } from '../kanban-assign.js';
import { getSessionOwner } from '../session-ownership.js';
import { createMembership, deleteMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import { assertEngineCredsOrThrow } from '../per-user-cli-spawn.js';
import { findProject } from '../project-model.js';
import { autonomy, withEverythingRefused } from '../test/autonomy.js';
import { createAgent, createProject, getRequest } from '../test/helpers.js';
import type { ChatMessage, KanbanCardRow, SessionRow } from '../types.js';
import { createUser } from '../users-store.js';
import {
  signalSettings,
  type SignalList,
  type SignalSettings,
  type SignalSource,
} from '../../shared/utils/signals.js';
import { FINALIZE_AUTOMATION_LEVELS } from '../../shared/utils/sessionLabels.js';
import {
  fileSignalCard,
  getSignalCard,
  resolveSignal,
  type SignalCardDeps,
  type SignalEvidence,
} from './signal-cards.js';
import { sweepWaitingSignalSessions } from './signal-sessions.js';

const HOUR = 3_600_000;
const NOON = Date.UTC(2099, 5, 1, 12);

let request: supertest.Agent;
let deps: SignalCardDeps;
let ownerId: string;
let now = NOON;
const chat = vi.fn<(ws: unknown, message: ChatMessage) => Promise<void>>();
const broadcast = vi.fn();

beforeAll(async () => {
  request = await getRequest();
  const { routeDeps } = await import('../index.js');
  deps = { ...routeDeps, handleChat: chat, broadcast, now: () => now };
  ownerId = createUser({
    username: `signals-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(ownerId, getActiveOrgId(), 'User');
}, 60_000);

beforeEach(() => {
  now = NOON;
  chat.mockReset().mockResolvedValue(undefined);
  broadcast.mockReset();
  vi.mocked(assertEngineCredsOrThrow).mockReset();
});
afterEach(() => vi.unstubAllEnvs());

const ON = { fileCards: true, autoCreateSessions: true, buildLevel: 'manual' as const };
const CARDS_ONLY = { ...ON, autoCreateSessions: false };

async function setup(
  source: SignalSettings['sources']['logIssues'] = CARDS_ONLY,
  over: Partial<SignalSettings> = {},
) {
  const projectId = (await createProject()).id as string;
  await createAgent({ projectId, role: 'dev', name: 'Dev' });
  const project = findProject(projectId)!;
  project.signals = {
    ...signalSettings(null),
    sources: { logIssues: source, bugReports: source, infraAlerts: source },
    sessionOwnerUserId: ownerId,
    ...over,
  };
  await request
    .post(`/api/projects/${projectId}/board/columns`)
    .send({ name: 'Cancelled' })
    .expect((r) => expect(r.status).toBeLessThan(300));
  const file = (sourceId = 'a', evidence: Partial<SignalEvidence> = {}, kind?: SignalSource) =>
    fileSignalCard(deps, {
      projectId,
      source: kind ?? 'log_issue',
      sourceId,
      title: `Problem ${sourceId}`,
      evidence: { whatHappened: 'It broke', ...evidence },
    });
  const board = async () =>
    (await request.get(`/api/projects/${projectId}/board`).expect(200)).body as {
      cards: Array<KanbanCardRow & { signal_source: string | null }>;
      columns: Array<{ id: string; name: string }>;
    };
  const move = async (cardId: string, name: string) => {
    const column = (await board()).columns.find((c) => c.name === name)!;
    getStmts().moveKanbanCard.run(column.id, 0, cardId);
  };
  const signals = async (query = '') =>
    (await request.get(`/api/projects/${projectId}/signals${query}`).expect(200))
      .body as SignalList;
  return { projectId, project, file, board, move, signals };
}

const card = (id: string | null) => getStmts().getKanbanCard.get(id) as KanbanCardRow;
const session = (id: string | null) => getStmts().getSession.get(id) as SessionRow;
const comments = (id: string | null) =>
  (getStmts().getKanbanCardComments.all(id) as Array<{ author: string; content: string }>).filter(
    (c) => c.author === 'Agent Hub signals',
  );

describe('fileSignalCard', () => {
  it('does nothing while the source files no cards, or in a second Hub', async () => {
    const { project, file, signals } = await setup();
    project.signals = signalSettings(null);
    expect(await file()).toMatchObject({ outcome: 'off', cardId: null });
    project.signals = {
      ...project.signals,
      sources: { ...project.signals.sources, logIssues: ON },
    };
    expect(await file('a', {}, 'bug_report')).toMatchObject({ outcome: 'off' });
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    expect(await file()).toMatchObject({ outcome: 'off' });
    expect((await signals()).total).toBe(0);
  });

  it('files one unassigned card in To Do, and starts nothing when sessions are off', async () => {
    const { projectId, file, board } = await setup();
    const filed = await file('a', { environment: 'production' });
    expect(filed).toMatchObject({ outcome: 'filed', sessionId: null, heldReason: null });
    const { cards, columns } = await board();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      id: filed.cardId,
      title: 'Log issue: Problem a',
      assignee: null,
      session_id: null,
      column_id: columns.find((c) => c.name === 'To Do')!.id,
      source_type: 'signal',
      source_id: 'a',
      signal_source: 'log_issue',
    });
    expect(cards[0]!.description).toContain('Environment: `production`');
    expect(chat).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledWith({ type: 'signals_updated', projectId });
  });

  it('tells its caller of a new card before anyone else, and of no other', async () => {
    const { projectId, move } = await setup(ON);
    const seen: Array<string | null> = [];
    const file = () =>
      fileSignalCard(
        deps,
        {
          projectId,
          source: 'log_issue',
          sourceId: 'a',
          title: 'A',
          evidence: { whatHappened: 'x' },
        },
        (cardId) => {
          expect(card(cardId).session_id).toBeNull();
          expect(broadcast).not.toHaveBeenCalled();
          seen.push(cardId);
        },
      );
    const first = await file();
    expect(first.sessionId).toBeTruthy();
    await file();
    expect(seen).toEqual([first.cardId]);
    await move(first.cardId!, 'Done');
    broadcast.mockReset();
    const again = await file();
    expect(again.outcome).toBe('refiled');
    expect(seen).toEqual([first.cardId, again.cardId]);
  });

  it('files once for occurrences at the same moment', async () => {
    const { file, board } = await setup();
    const results = await Promise.all([file(), file(), file()]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['commented', 'commented', 'filed']);
    expect(new Set(results.map((r) => r.cardId)).size).toBe(1);
    expect((await board()).cards).toHaveLength(1);
  });

  it('keeps projects and sources apart', async () => {
    const one = await setup();
    const two = await setup();
    const results = [
      await one.file('a'),
      await one.file('a', {}, 'infra_alert'),
      await two.file('a'),
    ];
    expect(results.map((r) => r.outcome)).toEqual(['filed', 'filed', 'filed']);
  });

  it('comments on the open card at most once an hour and counts every occurrence', async () => {
    const { file, signals } = await setup();
    const { cardId } = await file();
    for (let i = 0; i < 20; i++) {
      expect(await file()).toMatchObject({ outcome: 'commented', cardId });
      now += 60_000;
    }
    expect(comments(cardId)).toHaveLength(1);
    now += HOUR;
    await file('a', { count: 500 });
    expect(comments(cardId).map((c) => c.content.split('.')[0])).toEqual([
      expect.stringMatching(/^Seen again: 2 times in total/),
      expect.stringMatching(/^Seen again: 500 times in total/),
    ]);
    expect((await signals()).signals[0]).toMatchObject({
      count: 500,
      firstSeen: new Date(NOON).toISOString(),
      lastSeen: new Date(now).toISOString(),
    });
  });

  it('files a new card linked to the earlier one after it is done', async () => {
    const { file, move, signals } = await setup();
    const first = await file();
    await move(first.cardId!, 'Done');
    const second = await file();
    expect(second.outcome).toBe('refiled');
    expect(second.cardId).not.toBe(first.cardId);
    expect(card(second.cardId).description).toContain(first.cardId);
    expect(comments(first.cardId).at(-1)!.content).toContain(second.cardId);
    const list = await signals();
    expect(list.signals).toHaveLength(1);
    expect(list.signals[0]).toMatchObject({
      cardId: second.cardId,
      previousCardId: first.cardId,
      cardState: 'open',
    });
    expect(await file()).toMatchObject({ outcome: 'commented', cardId: second.cardId });
  });

  it.each(['cancelled', 'deleted'])('leaves a %s card alone for a day', async (how) => {
    const { file, move, board, signals } = await setup();
    now = Date.now();
    const first = await file();
    if (how === 'cancelled') await move(first.cardId!, 'Cancelled');
    else getStmts().deleteKanbanCard.run(first.cardId);
    const cardId = how === 'cancelled' ? first.cardId : null;
    now += 23 * HOUR;
    expect(await file()).toMatchObject({ outcome: 'held', heldReason: 'card_cancelled', cardId });
    expect((await signals('?held=true')).signals[0]).toMatchObject({ count: 2, cardId });
    now += 2 * HOUR;
    expect(await file()).toMatchObject({ outcome: 'refiled', heldReason: null });
    expect((await board()).cards).toHaveLength(how === 'cancelled' ? 2 : 1);
  });

  it.each([
    ['cancelled', 'Cancelled', {}],
    ['done', 'Done', { cardsPerDay: 1 }],
  ])('lists a reopened %s card as not held, in every filter', async (_, column, limits) => {
    const { file, move, signals } = await setup(CARDS_ONLY, limits);
    now = Date.now();
    const { cardId } = await file();
    await move(cardId!, column);
    expect((await file()).outcome).toBe('held');
    expect((await signals('?held=true')).total).toBe(1);
    expect((await signals('?held=false')).total).toBe(0);

    await move(cardId!, 'To Do');
    expect(await signals('?held=true')).toMatchObject({ signals: [], total: 0 });
    expect(await signals('?held=false')).toMatchObject({
      signals: [{ cardId, cardState: 'open', heldReason: null }],
      total: 1,
    });
  });

  it('records signals past the daily limit, and files them on a later occurrence', async () => {
    const { file, board, signals } = await setup(CARDS_ONLY, { cardsPerDay: 2 });
    await file('a');
    await file('b', {}, 'infra_alert');
    expect(await file('c')).toEqual({
      outcome: 'held',
      cardId: null,
      sessionId: null,
      heldReason: 'daily_limit',
    });
    expect(await file('a')).toMatchObject({ outcome: 'commented' });
    now = Date.UTC(2099, 5, 2, 0, 1);
    await sweepWaitingSignalSessions(deps);
    expect((await board()).cards).toHaveLength(2);
    expect(await file('c')).toMatchObject({ outcome: 'filed', heldReason: null });
    expect((await signals()).signals[0]).toMatchObject({ sourceId: 'c', count: 2 });
  });

  it('groups cards in the epic, unless that epic is running', async () => {
    const { projectId, project, file } = await setup();
    const epic = (
      await request.post(`/api/projects/${projectId}/board/epics`).send({ name: 'Production' })
    ).body as { id: string };
    project.signals!.epicId = epic.id;
    const grouped = card((await file('a')).cardId);
    expect(grouped.epic_id).toBe(epic.id);
    expect(grouped.phase_id).toBeTruthy();
    const { getDb } = await import('../db.js');
    getDb().prepare('UPDATE kanban_epics SET autonomous = 1 WHERE id = ?').run(epic.id);
    expect(card((await file('b')).cardId).epic_id).toBeNull();
    getDb().prepare('UPDATE kanban_epics SET autonomous = 0 WHERE id = ?').run(epic.id);
  });

  it('forgets the signals of a deleted project', async () => {
    const { projectId, project, file } = await setup();
    await file();
    deleteProjectScopedRows(getStmts(), project);
    expect(getSignalCard({ projectId, source: 'log_issue', sourceId: 'a' })).toBeNull();
  });
});

describe('the count of a signal', () => {
  it.each<[string, Array<number | null | undefined>, number]>([
    ['the same total again', [37, 37, 37], 37],
    ['a growing total', [1, 5, 37], 37],
    ['an older total after a newer one', [37, 12, 36], 37],
    ['no total', [undefined, null, undefined], 3],
    ['a fraction', [37, 37.9, 38.2], 38],
    ['totals that cannot be right', [0, -4, NaN, Infinity, 0.5, 1e300], 6],
    ['an invalid total after a valid one', [37, 0], 38],
    ['calls without a total before one that includes them', [undefined, undefined, 2], 2],
    ['a call without a total between two totals', [37, undefined, 38], 38],
  ])('with %s', async (_, reported, expected) => {
    const { file, signals } = await setup();
    let cardId: string | null = null;
    for (const count of reported) {
      cardId = (await file('a', { count })).cardId;
      now += 2 * HOUR;
    }
    expect((await signals()).signals[0]!.count).toBe(expected);
    expect(comments(cardId).at(-1)!.content).toContain(`Seen again: ${expected} times in total`);
  });

  it('is written in the singular for one occurrence reported twice', async () => {
    const { file } = await setup();
    await file('a', { count: 1 });
    const { cardId } = await file('a', { count: 1 });
    expect(card(cardId).description).toContain('- Seen 1 time\n');
    expect(comments(cardId)[0]!.content).toContain('Seen again: 1 time in total');
  });

  it('follows the same rule while no card is filed, and on the card filed later', async () => {
    const { file, signals } = await setup(CARDS_ONLY, { cardsPerDay: 1 });
    await file('other');
    for (const count of [37, 37, 12]) {
      expect(await file('a', { count })).toMatchObject({ outcome: 'held' });
    }
    expect((await signals('?held=true')).signals[0]).toMatchObject({ sourceId: 'a', count: 37 });
    now += 24 * HOUR;
    const { outcome, cardId } = await file('a', { count: 37 });
    expect(outcome).toBe('filed');
    expect(card(cardId).description).toContain('- Seen 37 times');
  });

  it('goes on from the earlier card when the problem comes back', async () => {
    const { file, move, signals } = await setup();
    await move((await file('a', { count: 37 })).cardId!, 'Done');
    const { outcome, cardId } = await file('a', { count: 38 });
    expect(outcome).toBe('refiled');
    expect(card(cardId).description).toContain('- Seen 38 times');
    await file('a', { count: 38 });
    expect(comments(cardId)[0]!.content).toContain('Seen again: 38 times in total');
    expect((await signals()).signals[0]!.count).toBe(38);
  });

  it("is a log issue's own event count, also when the issue is handed over twice", async () => {
    const { projectId, signals } = await setup();
    const { token } = createLogSource(
      { projectId, name: 'api', serviceName: 'checkout', environment: 'production' },
      Date.now(),
    );
    const listener = startLogIssueSignals(deps);
    try {
      const records = Array.from({ length: 3 }, () => ({
        timeUnixMillis: Date.now(),
        severityText: 'ERROR',
        body: 'Payment failed',
      }));
      await request
        .post('/api/logs/ingest')
        .set('Authorization', `Bearer ${token}`)
        .send({ records })
        .expect(200);
      flushLogWriteQueue();
      await listener.settled();
      const issue = async () =>
        (await request.get(`/api/projects/${projectId}/logs/issues`).expect(200)).body
          .issues[0] as { id: string; eventCount: number };
      const { id: issueId, eventCount } = await issue();
      expect(eventCount).toBe(3);

      publishLogIssueActivity([{ projectId, issueId, signal: 'returned' }]);
      await listener.settled();
      const signal = (await signals()).signals[0]!;
      expect(signal).toMatchObject({ sourceId: issueId, count: 3 });
      expect(card(signal.cardId).description).toContain('- Seen 3 times');
      expect(comments(signal.cardId).map((c) => c.content)).toEqual([
        expect.stringContaining('Seen again: 3 times in total'),
      ]);
    } finally {
      listener.stop();
    }
  });
});

describe('resolveSignal', () => {
  it('comments on the open card, once, and never closes it', async () => {
    const { projectId, file, move } = await setup();
    const ref = { projectId, source: 'log_issue' as const, sourceId: 'a' };
    expect(resolveSignal(deps, ref)).toEqual({ cardId: null, commented: false });
    const { cardId } = await file();
    expect(resolveSignal(deps, { ...ref, note: 'Back to normal' })).toEqual({
      cardId,
      commented: true,
    });
    expect(resolveSignal(deps, ref)).toEqual({ cardId, commented: false });
    expect(comments(cardId).at(-1)!.content).toContain('Back to normal');
    expect(getSignalCard(ref)).toMatchObject({ cardState: 'open', resolvedAt: expect.any(String) });

    // It flaps: the card says so once, not on every change.
    for (let i = 0; i < 5; i++) {
      now += 60_000;
      await file();
      expect(getSignalCard(ref)!.resolvedAt).toBeNull();
      now += 60_000;
      resolveSignal(deps, ref);
    }
    expect(comments(cardId)).toHaveLength(2);
    await move(cardId!, 'Done');
    expect(resolveSignal(deps, ref)).toEqual({ cardId: null, commented: false });
  });
});

describe('sessions of signal cards', () => {
  it.each(FINALIZE_AUTOMATION_LEVELS)(
    'start as an assignment would, owned by the chosen user, at build level %s',
    async (buildLevel) => {
      const { project, file, signals } = await setup({ ...ON, buildLevel });
      // Assigning a card by hand would then run at Auto Merge.
      project.githubWorkflow = { ...project.githubWorkflow, autoMerge: true };
      const { outcome, cardId, sessionId, heldReason } = await file();
      expect({ outcome, heldReason }).toEqual({ outcome: 'filed', heldReason: null });
      expect(session(sessionId)).toMatchObject({
        finalize_automation: buildLevel,
        auto_ship_on_complete: buildLevel === 'push' || buildLevel === 'merge' ? 1 : 0,
      });
      expect(getSessionOwner(sessionId!)).toBe(ownerId);
      expect(card(cardId)).toMatchObject({
        session_id: sessionId,
        assignee: 'Dev',
        assigned_user_id: ownerId,
      });
      expect(chat).toHaveBeenCalledTimes(1);
      expect(chat.mock.calls[0]![1].content).toContain('It broke');
      expect((await signals()).signals[0]).toMatchObject({ sessionId, cardColumn: 'In Progress' });

      expect(await file()).toMatchObject({ outcome: 'commented', sessionId });
      await sweepWaitingSignalSessions(deps);
      expect(chat).toHaveBeenCalledTimes(1);
    },
  );

  it('wait for a free place and start oldest first', async () => {
    const { file, move, signals } = await setup(ON, { maxSessions: 2 });
    const results = [];
    for (const id of ['a', 'b', 'c', 'd']) results.push(await file(id));
    expect(results.map((r) => r.heldReason)).toEqual([
      null,
      null,
      'session_limit',
      'session_limit',
    ]);
    expect(card(results[2]!.cardId)).toMatchObject({ assignee: null, session_id: null });
    expect((await signals('?held=true')).total).toBe(2);
    await sweepWaitingSignalSessions(deps);
    expect(chat).toHaveBeenCalledTimes(2);

    await move(results[0]!.cardId!, 'Done');
    await sweepWaitingSignalSessions(deps);
    expect(card(results[2]!.cardId).session_id).toBeTruthy();
    expect(card(results[3]!.cardId).session_id).toBeNull();

    getStmts().softDeleteSession.run(results[1]!.sessionId);
    await sweepWaitingSignalSessions(deps);
    expect(card(results[3]!.cardId).session_id).toBeTruthy();
    expect((await signals('?held=true')).total).toBe(0);
  });

  it('never exceed the limit when many signals arrive together', async () => {
    const { file } = await setup(ON, { maxSessions: 1 });
    const results = await Promise.all(['a', 'b', 'c'].map((id) => file(id)));
    expect(results.filter((r) => r.sessionId)).toHaveLength(1);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('are listed only while they are on the card', async () => {
    const { projectId, file, signals } = await setup(ON);
    const { cardId, sessionId } = await file();
    const listed = async () => (await signals()).signals[0]!.sessionId;
    expect(await listed()).toBe(sessionId);

    const url = `/api/projects/${projectId}/board/cards/${cardId}`;
    await request.post(`${url}/unassign`).send({}).expect(200);
    expect(card(cardId).session_id).toBeNull();
    expect(await listed()).toBeNull();

    const agentId = findProject(projectId)!.agents.find((a) => a.name === 'Dev')!.id;
    const assigned = await assignKanbanCard(deps, {
      card: card(cardId),
      projectId,
      agentId,
      ownerUserId: ownerId,
    });
    const second = assigned.ok ? assigned.sessionId : null;
    expect(second).toBeTruthy();
    expect(second).not.toBe(sessionId);
    expect(await listed()).toBe(second);
    expect(await file()).toMatchObject({ outcome: 'commented', sessionId: second });
  });

  it('wait while the owner cannot open the project', async () => {
    const { file } = await setup(ON);
    deleteMembership(ownerId, getActiveOrgId());
    const held = await file();
    createMembership(ownerId, getActiveOrgId(), 'User');
    expect(held).toMatchObject({ outcome: 'filed', heldReason: 'missing_owner', sessionId: null });
    expect(card(held.cardId)).toMatchObject({ assignee: null, session_id: null });
    expect(chat).not.toHaveBeenCalled();
    await sweepWaitingSignalSessions(deps);
    expect(getSessionOwner(card(held.cardId).session_id!)).toBe(ownerId);
  });

  it('wait while automatic work is paused or refused', async () => {
    const { project, file, signals } = await setup(ON);
    project.autonomy = autonomy({ ownerUserId: ownerId, paused: true });
    const { cardId, heldReason } = await file();
    expect(heldReason).toBe('project_paused');
    project.autonomy = autonomy({ ownerUserId: ownerId });
    await withEverythingRefused(() => sweepWaitingSignalSessions(deps));
    expect((await signals()).signals[0]).toMatchObject({
      heldReason: 'automatic_work',
      heldDetail: 'test_refused',
    });
    expect(chat).not.toHaveBeenCalled();
    await sweepWaitingSignalSessions(deps);
    expect(card(cardId).session_id).toBeTruthy();
  });

  it('are not started once a person took the card or turned sessions off', async () => {
    const { project, file, move, signals } = await setup(ON, { maxSessions: 1 });
    await file('a');
    const taken = await file('b');
    await move(taken.cardId!, 'In Progress');
    project.signals!.maxSessions = 5;
    await sweepWaitingSignalSessions(deps);
    project.signals!.maxSessions = 1;
    const off = await file('c');
    project.signals!.sources.logIssues = CARDS_ONLY;
    await sweepWaitingSignalSessions(deps);
    project.signals = { ...project.signals!, maxSessions: 5 };
    project.signals.sources.logIssues = ON;
    await sweepWaitingSignalSessions(deps);
    expect(card(taken.cardId).session_id).toBeNull();
    expect(card(off.cardId).session_id).toBeNull();
    expect((await signals('?held=true')).total).toBe(0);
  });

  it('are tried again after a refused start, but not after a session failed to start', async () => {
    const { file, signals } = await setup(ON);
    vi.mocked(assertEngineCredsOrThrow).mockImplementationOnce(() => {
      throw new Error('no login');
    });
    const { cardId, heldReason } = await file();
    expect(heldReason).toBe('start_failed');
    chat.mockRejectedValueOnce(new Error('no worktree'));
    await sweepWaitingSignalSessions(deps);
    await vi.waitFor(() =>
      expect(card(cardId)).toMatchObject({ session_id: null, assignee: null }),
    );
    expect((await signals()).signals[0]).toMatchObject({
      heldReason: 'start_failed',
      heldDetail: 'no worktree',
      sessionId: null,
    });
    await sweepWaitingSignalSessions(deps);
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/projects/:projectId/signals', () => {
  it('pages through the signals, last seen first', async () => {
    const { projectId, file, signals } = await setup();
    for (const id of ['a', 'b', 'c']) {
      await file(id, {}, id === 'b' ? 'bug_report' : 'log_issue');
      now += 1000;
    }
    const first = await signals('?limit=2');
    expect(first.signals.map((s) => s.sourceId)).toEqual(['c', 'b']);
    expect(first.total).toBe(3);
    const second = await signals(`?limit=2&cursor=${first.nextCursor}`);
    expect(second.signals.map((s) => s.sourceId)).toEqual(['a']);
    expect(second.nextCursor).toBeNull();
    expect((await signals('?source=bug_report')).signals.map((s) => s.sourceId)).toEqual(['b']);
    for (const query of ['cursor=zzz', 'limit=0', 'source=email']) {
      await request.get(`/api/projects/${projectId}/signals?${query}`).expect(400);
    }
    await request.get('/api/projects/no-such-project/signals').expect(404);
  });
});
