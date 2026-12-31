/**
 * Agents creating and starting epics, through the real routes: what each level
 * of the self-running option allows when no person is behind the turn, and
 * that a project created without the option is unchanged.
 */
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startEpicAsAgent } from '../epic-session-planning.js';
import { answerApprovalRequest, __resetApprovalWaitersForTests } from '../approval-requests.js';
import { getApprovalRequest, listApprovalRequestsForUser } from '../approvals-store.js';
import {
  dispatchBackgroundAgentSession,
  initBackgroundAgentSessionHook,
  resetBackgroundAgentSessionHook,
} from '../background-agent-session.js';
import config from '../config.js';
import { getDb, getStmts } from '../db.js';
import { getEpicManager } from '../epic-manager.js';
import { createMembership } from '../memberships-store.js';
import { lastMessageFromPerson, markMessageFromPerson } from '../message-person.js';
import { getActiveOrgId, setActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import { createUser } from '../users-store.js';
import type { ChatMessage, SessionRow } from '../types.js';
import { withEverythingRefused } from './autonomy.js';
import { createAgent, createCard, createProject, getRequest } from './helpers.js';

const caller = vi.hoisted(() => ({ userId: '' }));

vi.mock('../session-ownership.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../session-ownership.js')>();
  return { ...real, resolveOwnerUserId: () => caller.userId, userOwnsSession: () => true };
});

let request: supertest.Agent;
let owner: string;

function user(name: string): string {
  const { id } = createUser({
    username: `${name}-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  });
  createMembership(id, getActiveOrgId(), 'Admin');
  return id;
}

beforeAll(async () => {
  request = await getRequest();
  caller.userId = user('member');
  owner = user('owner');
}, 60_000);

beforeEach(() => {
  vi.spyOn(getEpicManager()!, 'kickoff').mockReturnValue(null);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetBackgroundAgentSessionHook();
  __resetApprovalWaitersForTests();
});

type Level = 'supervised' | 'self_running' | 'off' | 'none';

async function project(level: Level) {
  const autonomy =
    level === 'none'
      ? {}
      : {
          autonomy: {
            level: level === 'off' ? undefined : level,
            modelSpend: { dailyUsd: 50 },
          },
        };
  const projectId = (await createProject(autonomy as never)).id as string;
  const agent = await createAgent({ projectId, role: 'dev', name: 'Builder' });
  const option = findProject(projectId)!.autonomy;
  if (option) {
    option.ownerUserId = owner;
    option.enabled = level !== 'off';
  }
  return { projectId, agentId: agent.id as string, board: `/api/projects/${projectId}/board` };
}
type P = Awaited<ReturnType<typeof project>>;

let messages = 0;
/** A user message whose turn has started, as `handleChat` stores it. */
function say(p: P, sessionId: string, byPerson: boolean, content = 'Go on'): string {
  const id = `msg-${++messages}`;
  getStmts().addMessage.run(id, sessionId, 'user', content, ...Array(7).fill(null));
  if (byPerson) markMessageFromPerson(findProject(p.projectId)!, id);
  return id;
}

/** A session a background agent's schedule opened in Epic mode. */
function backgroundSession(p: P): string {
  initBackgroundAgentSessionHook({
    stmts: getStmts(),
    config,
    broadcast: () => {},
    handleChat: async (_ws: unknown, msg: ChatMessage) => {
      say(p, msg.sessionId, msg._sentByPerson === true, msg.content);
    },
  });
  return dispatchBackgroundAgentSession(findProject(p.projectId)!, {
    id: 'bg',
    name: 'Planner',
    prompt: 'Plan the next epic',
    ownerUserId: caller.userId,
    sessionAgentId: p.agentId,
    sessionMode: 'scoping',
    runAsSession: true,
  } as never).sessionId;
}

const as = (sessionId: string) => ({ 'x-agent-hub-session-id': sessionId });

const createEpic = (p: P, headers: Record<string, string>, name = 'Checkout') =>
  request.post(`${p.board}/epics`).set(headers).send({ name });

/** An epic with one phase and one ticket, planned in `sessionId`. */
async function planned(p: P, sessionId: string, name = 'Checkout') {
  const epicId = (await createEpic(p, {}, name).expect(200)).body.id as string;
  const phaseId = (await request.post(`${p.board}/phases`).send({ epicId, name: 'P' }).expect(200))
    .body.id as string;
  await createCard(p.projectId, { title: 'Cart', epicId, phaseId } as never);
  getStmts().updateSessionLinkedEpic.run(epicId, sessionId);
  return { epicId, phaseId };
}
const start = (sessionId: string, headers: Record<string, string> = as(sessionId)) =>
  request.post(`/api/sessions/${sessionId}/start-epic`).set(headers).send({});

const planning = (sessionId: string) =>
  (getStmts().getSession.get(sessionId) as SessionRow).epic_planning !== 0;
const running = (epicId: string) =>
  !!getDb()
    .prepare('SELECT 1 FROM kanban_phases WHERE epic_id = ? AND autonomous_running = 1')
    .get(epicId);
async function startedBy(p: P, epicId: string) {
  const { body } = await request.get(`${p.board}/epics`).expect(200);
  return (body as Array<{ id: string; started_by?: unknown }>).find((e) => e.id === epicId)!
    .started_by;
}

describe('the option turned off', () => {
  it('refuses create and every way to start to an agent no person is behind', async () => {
    const p = await project('off');
    const sessionId = backgroundSession(p);
    const created = await createEpic(p, as(sessionId)).expect(403);
    expect(created.body.code).toBe('person_required');

    const { epicId, phaseId } = await planned(p, sessionId);
    const refused = await start(sessionId).expect(403);
    expect(refused.body.code).toBe('person_required');
    const others = [
      request.post(`${p.board}/phases/${phaseId}/run`).set(as(sessionId)).send({}),
      request.put(`${p.board}/epics/${epicId}`).set(as(sessionId)).send({ autonomous: 1 }),
      request
        .post(`${p.board}/epics/${epicId}/session-planning`)
        .set(as(sessionId))
        .send({ sessionId, planning: false }),
    ];
    for (const other of others) expect((await other.expect(403)).body.code).toBe('person_required');
    expect(running(epicId)).toBe(false);
    expect(planning(sessionId)).toBe(true);
  });
});

describe('a project created without the option', () => {
  it('lets a background agent create and start epics, and records nothing', async () => {
    const p = await project('none');
    const first = backgroundSession(p);
    const second = backgroundSession(p);
    await withEverythingRefused(async () => {
      await createEpic(p, as(first)).expect(200);
      for (const sessionId of [first, second]) {
        const { epicId } = await planned(p, sessionId);
        const res = await start(sessionId).expect(200);
        expect(res.body.planning).toBe(false);
        expect(running(epicId)).toBe(true);
        expect(await startedBy(p, epicId)).toBeUndefined();
      }
    });
    expect(
      getDb().prepare('SELECT metadata FROM messages WHERE session_id = ?').all(first),
    ).toEqual([{ metadata: null }]);
    markMessageFromPerson(findProject(p.projectId)!, say(p, first, false));
    expect(lastMessageFromPerson(first)).toBe(false);
  });
});

describe('supervised', () => {
  async function asked() {
    const p = await project('supervised');
    const sessionId = backgroundSession(p);
    await createEpic(p, as(sessionId)).expect(200);
    const epic = await planned(p, sessionId);
    const res = await start(sessionId).expect(202);
    expect(res.body).toMatchObject({
      status: 'waiting_for_approval',
      code: 'plan_approval_required',
    });
    return { p, sessionId, ...epic, approvalId: res.body.approvalId as string };
  }

  it('asks the project owner once, and starts the epic when they allow it', async () => {
    const { p, sessionId, epicId, approvalId } = await asked();
    expect(getApprovalRequest(approvalId)).toMatchObject({
      userId: owner,
      sessionId,
      status: 'pending',
      action: 'start epic',
      target: 'Checkout',
    });
    expect((await start(sessionId).expect(202)).body.approvalId).toBe(approvalId);
    expect(running(epicId)).toBe(false);
    expect(planning(sessionId)).toBe(true);
    expect(await startedBy(p, epicId)).toBeUndefined();

    answerApprovalRequest(approvalId, 'allow_once', owner);
    await vi.waitFor(() => expect(running(epicId)).toBe(true));
    expect(planning(sessionId)).toBe(false);
    expect(await startedBy(p, epicId)).toMatchObject({
      agent: { id: p.agentId, name: 'Builder' },
      person: { id: owner },
    });
  });

  it('asks in the organization of the epic when another becomes active while it starts', async () => {
    const p = await project('supervised');
    const sessionId = backgroundSession(p);
    await planned(p, sessionId);
    // A person's chat may start it, and the plan still needs its approval.
    say(p, sessionId, true);
    const home = getActiveOrgId();
    vi.spyOn(getEpicManager()!, 'kickoff').mockImplementation(() => {
      setActiveOrgId('another-org');
      return null;
    });
    try {
      await start(sessionId).expect(200);
      expect(getActiveOrgId()).toBe('another-org');
    } finally {
      setActiveOrgId(home);
    }
    expect(listApprovalRequestsForUser(owner, { sessionId })).toEqual([
      expect.objectContaining({ status: 'pending', orgId: home }),
    ]);
  });

  it('leaves the epic in planning when they deny it, and may ask again', async () => {
    const { sessionId, epicId, approvalId } = await asked();
    answerApprovalRequest(approvalId, 'deny', owner);
    await vi.waitFor(() =>
      expect(
        getDb()
          .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'system'")
          .all(sessionId),
      ).toEqual([{ content: expect.stringContaining('was denied') }]),
    );
    expect(running(epicId)).toBe(false);
    expect((await start(sessionId).expect(202)).body.approvalId).not.toBe(approvalId);
  });

  it('withdraws the request when a person starts the epic', async () => {
    const { p, sessionId, epicId, approvalId } = await asked();
    await start(sessionId, {}).expect(200);
    expect(running(epicId)).toBe(true);
    expect(getApprovalRequest(approvalId)).toMatchObject({ status: 'cancelled' });
    expect(await startedBy(p, epicId)).toMatchObject({
      agent: null,
      person: { id: caller.userId },
    });
  });

  it('points Run phase and turning the epic on to the approval', async () => {
    const p = await project('supervised');
    const sessionId = backgroundSession(p);
    const { epicId, phaseId } = await planned(p, sessionId);
    for (const res of [
      await request.post(`${p.board}/phases/${phaseId}/run`).set(as(sessionId)).send({}),
      await request.put(`${p.board}/epics/${epicId}`).set(as(sessionId)).send({ autonomous: 1 }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('plan_approval_required');
    }
    expect(running(epicId)).toBe(false);
  });
});

describe('self_running', () => {
  it('starts one agent epic at a time, until it is stopped or complete', async () => {
    const p = await project('self_running');
    const first = backgroundSession(p);
    await createEpic(p, as(first)).expect(200);
    const one = await planned(p, first, 'One');
    await start(first).expect(200);
    expect(running(one.epicId)).toBe(true);
    expect(await startedBy(p, one.epicId)).toEqual({
      agent: { id: p.agentId, name: 'Builder' },
      person: null,
    });

    const second = backgroundSession(p);
    const two = await planned(p, second, 'Two');
    const refused = await start(second).expect(409);
    expect(refused.body.code).toBe('agent_epic_already_running');
    expect(running(two.epicId)).toBe(false);
    expect(planning(second)).toBe(true);

    await request.post(`${p.board}/phases/${one.phaseId}/stop`).send({}).expect(200);
    await start(second).expect(200);
    expect(running(two.epicId)).toBe(true);
  });

  it('does not count an epic a person started', async () => {
    const p = await project('self_running');
    const first = backgroundSession(p);
    await planned(p, first, 'One');
    await start(first, {}).expect(200);
    const second = backgroundSession(p);
    await planned(p, second, 'Two');
    await start(second).expect(200);
  });

  it('gives the reason automatic work is held', async () => {
    const p = await project('self_running');
    const sessionId = backgroundSession(p);
    await planned(p, sessionId);
    findProject(p.projectId)!.autonomy!.paused = true;
    expect((await start(sessionId).expect(409)).body.code).toBe('project_paused');
    expect((await createEpic(p, as(sessionId)).expect(409)).body.code).toBe('project_paused');
    findProject(p.projectId)!.autonomy!.paused = false;
    await withEverythingRefused(async () => {
      expect((await start(sessionId).expect(409)).body.code).toBe('test_refused');
    });
  });

  it('gives server callers the same answer', async () => {
    const p = await project('self_running');
    const deps = {
      stmts: getStmts(),
      broadcast: vi.fn(),
      findProject,
      agentProjectId: () => p.projectId,
    };
    const run = async (name: string) => {
      const sessionId = backgroundSession(p);
      const { epicId } = await planned(p, sessionId, name);
      return startEpicAsAgent(deps, {
        ...{ projectId: p.projectId, epicId, sessionId, ownerUserId: owner },
      });
    };
    expect(await run('One')).toMatchObject({ ok: true });
    expect(await run('Two')).toMatchObject({ ok: false, code: 'agent_epic_already_running' });
  });
});

describe('a person behind the turn', () => {
  it.each(['off', 'supervised', 'self_running', 'none'] as const)(
    'pressing Start epic starts it at once (%s)',
    async (level) => {
      const p = await project(level);
      const sessionId = backgroundSession(p);
      const { epicId } = await planned(p, sessionId);
      await start(sessionId, {}).expect(200);
      expect(running(epicId)).toBe(true);
    },
  );

  it.each(['off', 'supervised', 'self_running', 'none'] as const)(
    'planning and starting from a chat the person is writing in works (%s)',
    async (level) => {
      const p = await project(level);
      if (level === 'self_running') {
        const other = backgroundSession(p);
        await planned(p, other, 'Agent epic');
        await start(other).expect(200);
      }
      const sessionId = backgroundSession(p);
      say(p, sessionId, true, 'Plan a checkout and start it');
      await createEpic(p, as(sessionId)).expect(200);
      const { epicId } = await planned(p, sessionId);
      await start(sessionId).expect(200);
      expect(running(epicId)).toBe(true);
      // Its cards still wait for the plan's approval, so the owner is asked.
      const waiting = listApprovalRequestsForUser(owner, { status: 'pending', sessionId });
      expect(waiting).toHaveLength(level === 'supervised' ? 1 : 0);
    },
  );

  it('ends with the next message nobody sent', async () => {
    const p = await project('off');
    const sessionId = backgroundSession(p);
    say(p, sessionId, true);
    say(p, sessionId, false);
    await createEpic(p, as(sessionId)).expect(403);
  });

  it('does not count a message still waiting in the queue', async () => {
    const p = await project('off');
    const sessionId = backgroundSession(p);
    const id = say(p, sessionId, true);
    getStmts().enqueueMessage.run(id, sessionId, p.agentId, 'Go on', null, 0, 0);
    await createEpic(p, as(sessionId)).expect(403);
    getStmts().dequeueMessage.run(id);
    await createEpic(p, as(sessionId)).expect(200);
  });

  it('is the person whose prompt opened the session', async () => {
    const p = await project('off');
    backgroundSession(p);
    const { sessionId } = dispatchBackgroundAgentSession(
      findProject(p.projectId)!,
      {
        ...{ id: 'fwd', name: 'Forward', prompt: 'Plan it', ownerUserId: caller.userId },
        ...{ sessionAgentId: p.agentId, sessionMode: 'scoping', runAsSession: true },
      } as never,
      { sentByPerson: true },
    );
    await createEpic(p, as(sessionId)).expect(200);
  });
});
