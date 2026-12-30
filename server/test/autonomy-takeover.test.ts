/**
 * A person takes over a self-running project whose owner is gone, through the
 * real app: who may, what moves to them, and that held work starts again.
 */
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initAlwaysAsk,
  MAX_TELL_TRIES,
  requirePersonFor,
  sweepWaitingApprovals,
} from '../always-ask.js';
import { initAlwaysAskAgent } from '../always-ask-agent.js';
import { requestEpicStartApproval } from '../agent-epic-start.js';
import { __resetApprovalWaitersForTests, answerApprovalRequest } from '../approval-requests.js';
import {
  getApprovalRequest,
  insertApprovalRequest,
  listApprovalRequestsForUser,
} from '../approvals-store.js';
import { createApiKey } from '../api-keys-store.js';
import { runAutonomousLoop } from '../autonomous.js';
import config from '../config.js';
import { getStmts } from '../db.js';
import { initDeployPersonApproval } from '../deploy/deploy-person-approval.js';
import { createDeployment, getDeployment } from '../deploy/deployment-store.js';
import { setPendingEpicStartApproval } from '../epic-plan-approval.js';
import { getEpicManager } from '../epic-manager.js';
import { dispatchBackgroundCustomAgent } from '../heartbeat.js';
import { createMembership, deleteMembership } from '../memberships-store.js';
import { markMessageFromPerson } from '../message-person.js';
import * as notificationsStore from '../notifications-store.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { automaticWorkRefusal } from '../project-autonomy.js';
import * as projectModel from '../project-model.js';
import { addProjectMember, removeProjectMember } from '../project-members-store.js';
import { getSessionOwner, setSessionOwner } from '../session-ownership.js';
import type { KanbanEpicRow, MessageRow, Project, SessionRow } from '../types.js';
import { createUser, getUserById } from '../users-store.js';
import { createAgent, createCard, createProject, getRequest } from './helpers.js';

const mocks = vi.hoisted(() => ({ dispatchSession: vi.fn() }));
vi.mock('../background-agent-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../background-agent-session.js')>()),
  dispatchBackgroundAgentSession: mocks.dispatchSession,
}));

const { findProject } = projectModel;
const { listNotifications } = notificationsStore;
const SECRET = 'takeover-secret';
const GATEWAY = 'x-agent-hub-gateway-caller';
const GONE = 'deleted-user';

let request: supertest.Agent;
let originalApiKey: string | null;
let seq = 0;

function user(role: 'User' | 'Admin') {
  const { id } = createUser({
    username: `takeover-${role}-${++seq}-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  });
  createMembership(id, getActiveOrgId(), role);
  return { id, key: createApiKey(id, `key-${seq}`).token };
}
let admin: ReturnType<typeof user>;
let member: ReturnType<typeof user>;

beforeAll(async () => {
  request = await getRequest();
  originalApiKey = config.apiKey;
  admin = user('Admin');
  member = user('User');
}, 60_000);
beforeEach(() => {
  initAlwaysAsk({ broadcast: () => {}, findProject });
  mocks.dispatchSession.mockReset().mockReturnValue({ sessionId: 's', skippedSkills: [] });
});
afterEach(() => {
  config.apiKey = originalApiKey;
  __resetApprovalWaitersForTests();
  vi.restoreAllMocks();
});

async function project(ownerUserId: string | null, over = {}): Promise<Project> {
  const { id } = await createProject({
    autonomy: { level: 'self_running', modelSpend: { dailyUsd: 50 }, ...over },
    visibility: 'shared',
  } as never);
  const p = findProject(id as string)!;
  p.autonomy!.ownerUserId = ownerUserId;
  return p;
}

const person = (key: string) => ({ 'x-api-key': key, [GATEWAY]: 'person' });
const takeOver = (id: string, headers: Record<string, string>, body?: object) => {
  config.apiKey = SECRET;
  return request.post(`/api/projects/${id}/autonomy/take-over`).set(headers).send(body);
};
const read = async (id: string, key: string) => {
  config.apiKey = SECRET;
  const res = await request.get(`/api/projects/${id}/autonomy`).set(person(key)).expect(200);
  return res.body;
};

describe('who may take over', () => {
  it('lets an Admin make themselves the owner, and records it', async () => {
    const p = await project(GONE);
    expect(automaticWorkRefusal(p, 'epic')).toBe('autonomy_owner_missing');
    expect(await read(p.id, admin.key)).toMatchObject({
      ownerProblem: 'autonomy_owner_missing',
      canTakeOver: true,
    });
    const res = await takeOver(p.id, person(admin.key)).expect(200);
    expect(res.body.autonomy).toMatchObject({
      ownerUserId: admin.id,
      ownerChanges: [{ fromUserId: GONE, toUserId: admin.id, at: expect.any(String) }],
    });
    expect(automaticWorkRefusal(findProject(p.id)!, 'epic')).toBeNull();
    expect(await read(p.id, admin.key)).toMatchObject({
      ownerProblem: null,
      canTakeOver: false,
      stop: null,
      ownerName: getUserById(admin.id)!.username,
    });

    const again = await takeOver(p.id, person(admin.key), { ownerUserId: admin.id }).expect(200);
    expect(again.body.autonomy.ownerChanges).toHaveLength(1);
  });

  it('refuses every agent, a bare API key and a User', async () => {
    const p = await project(GONE);
    const refused: Array<[Record<string, string>, string]> = [
      [{ 'x-api-key': SECRET }, 'autonomy_requires_person'],
      [{ 'x-api-key': admin.key, [GATEWAY]: 'agent' }, 'autonomy_requires_person'],
      [{ 'x-api-key': admin.key }, 'autonomy_requires_person'],
      [
        { ...person(admin.key), 'x-agent-hub-session-id': 'some-session' },
        'autonomy_requires_person',
      ],
      [person(member.key), 'autonomy_requires_admin'],
    ];
    for (const [headers, code] of refused) {
      const res = await takeOver(p.id, headers);
      expect([res.status, res.body.code]).toEqual([403, code]);
    }
    expect(p.autonomy!.ownerUserId).toBe(GONE);
    expect(await read(p.id, member.key)).toMatchObject({
      ownerProblem: 'autonomy_owner_missing',
      canTakeOver: false,
    });
  });

  it('refuses to name anyone else', async () => {
    const p = await project(GONE);
    const res = await takeOver(p.id, person(admin.key), { ownerUserId: member.id }).expect(400);
    expect(res.body.code).toBe('autonomy_owner_self_only');
    await takeOver(p.id, person(admin.key), { userId: member.id }).expect(400);
    expect(p.autonomy!.ownerUserId).toBe(GONE);
  });

  it('refuses someone automatic work could not run as', async () => {
    const p = await project(GONE);
    addProjectMember(p.id, member.id, null);
    const outsider = await takeOver(p.id, person(admin.key));
    expect(outsider.status).toBe(404);
    expect(p.autonomy!.ownerUserId).toBe(GONE);
    addProjectMember(p.id, admin.id, null);
    await takeOver(p.id, person(admin.key)).expect(200);
  });

  it('answers 409 on a project created without the option and changes nothing', async () => {
    const { id } = await createProject({ visibility: 'shared' } as never);
    const before = structuredClone(findProject(id as string));
    const res = await takeOver(id as string, person(admin.key)).expect(409);
    expect(res.body.code).toBe('autonomy_only_at_creation');
    expect(findProject(id as string)).toEqual(before);
  });
});

describe('the previous owner', () => {
  const told = (userId: string, p: Project) =>
    listNotifications(userId).items.filter(
      (n) => n.projectId === p.id && n.title.includes('took over'),
    );

  it('is told once while they can still open the project', async () => {
    const p = await project(member.id);
    await takeOver(p.id, person(admin.key)).expect(200);
    await takeOver(p.id, person(admin.key)).expect(200);
    await vi.waitFor(() => expect(told(member.id, p)).toHaveLength(1));
  });

  it('is not told once they lost access', async () => {
    const left = user('User');
    const p = await project(left.id);
    deleteMembership(left.id, getActiveOrgId());
    expect(await read(p.id, admin.key)).toMatchObject({ ownerProblem: 'autonomy_owner_no_access' });
    await takeOver(p.id, person(admin.key)).expect(200);
    await new Promise((resolve) => setImmediate(resolve));
    expect(told(left.id, p)).toEqual([]);
  });
});

describe('what waits for the previous owner', () => {
  const deploy = (p: Project, trigger: string, triggeredBy = p.autonomy!.ownerUserId) =>
    createDeployment({
      projectId: p.id,
      environment: 'production',
      ref: 'a'.repeat(40),
      status: 'awaiting_approval',
      trigger,
      triggeredBy,
    } as never).id;
  const ask = (p: Project, waiting: { type: string; ref: string }, sessionId?: string) => {
    const asked = requirePersonFor(p, 'purchase', {
      target: 'example.com',
      evidence: 'Costs $12.',
      askedBy: 'a test',
      waiting,
      ...(sessionId && {
        agent: { id: 'builder', name: 'Builder' },
        session: { id: sessionId, name: 'Launch' },
      }),
    });
    return (asked as { approvalId: string }).approvalId;
  };

  it('moves its approvals and the deploys behind them, with a notice, and leaves other projects alone', async () => {
    const left = user('User');
    const p = await project(left.id);
    const other = await project(left.id);
    const automatic = deploy(p, 'schedule');
    const byHand = deploy(p, 'manual');
    const agents = deploy(p, 'manual');
    const id = ask(p, { type: 'deployment', ref: agents });
    const elsewhere = ask(other, { type: 'test_work', ref: 'x' });
    deleteMembership(left.id, getActiveOrgId());

    await takeOver(p.id, person(admin.key)).expect(200);
    expect(getApprovalRequest(id)).toMatchObject({ status: 'pending', userId: admin.id });
    expect(getApprovalRequest(elsewhere)!.userId).toBe(left.id);
    expect([automatic, byHand, agents].map((d) => getDeployment(d)!.triggered_by)).toEqual([
      admin.id,
      left.id,
      admin.id,
    ]);
    expect(
      listNotifications(admin.id).items.find((n) => n.sourceKey === `approval_requested:${id}`),
    ).toMatchObject({ route: `#/deployments/${p.id}` });
    expect(listApprovalRequestsForUser(left.id, { status: 'pending' }).map((a) => a.id)).toEqual([
      elsewhere,
    ]);
    const answered = await request
      .post(`/api/me/approvals/${id}/answer`)
      .set(person(admin.key))
      .send({ decision: 'deny' });
    expect(answered.status).toBe(200);
  });

  it.each([
    ['another person', () => member.id],
    ['nobody', () => null],
  ])("moves an agent's deploy that would have run as %s", async (_name, initiator) => {
    const p = await project(GONE);
    const asked = deploy(p, 'manual', initiator());
    const notAsked = deploy(p, 'manual', initiator());
    ask(p, { type: 'deployment', ref: asked });
    await takeOver(p.id, person(admin.key)).expect(200);
    expect(getDeployment(asked)!.triggered_by).toBe(admin.id);
    expect(getDeployment(notAsked)!.triggered_by).toBe(initiator());
  });

  it.each([
    ['gone, so the session runs as the new one', true],
    ['still here, and keeps their chat', false],
  ])('a session that asked, with an owner %s', async (_name, gone) => {
    const left = user('User');
    const p = await project(left.id);
    const agent = await createAgent({ projectId: p.id, role: 'dev' });
    const sessionId = `takeover-session-${seq}`;
    getStmts().createSession.run(
      ...[sessionId, agent.id, 'Launch', 'claude-code', 'auto', 1, 0, 1],
    );
    const owner = () => (getStmts().getSession.get(sessionId) as SessionRow).owner_user_id;
    setSessionOwner(sessionId, left.id);
    const id = ask(p, { type: 'session', ref: sessionId }, sessionId);
    if (gone) deleteMembership(left.id, getActiveOrgId());
    await takeOver(p.id, person(admin.key)).expect(200);
    expect(getApprovalRequest(id)!.userId).toBe(admin.id);
    expect(owner()).toBe(gone ? admin.id : left.id);
  });

  it.each([
    ['the owner, who can still answer it', true],
    ['someone who is not the owner', false],
  ])('leaves a request raised in the own chat of %s', async (_name, isOwner) => {
    const p = await project(member.id);
    const asker = isOwner ? member.id : user('User').id;
    const agent = await createAgent({ projectId: p.id, role: 'dev' });
    const sessionId = `own-chat-${++seq}`;
    getStmts().createSession.run(...[sessionId, agent.id, 'Mine', 'claude-code', 'auto', 1, 0, 1]);
    getStmts().addMessage.run(`${sessionId}-m`, sessionId, 'user', 'Go', ...Array(7).fill(null));
    markMessageFromPerson(p, `${sessionId}-m`);
    // The computer it ran on disconnected while the person was being asked.
    const { id } = insertApprovalRequest({
      ...{ sessionId, userId: asker, agentId: agent.id as string, projectId: p.id },
      ...{ profileId: null, action: 'send', target: 'x', domain: null, details: '' },
      ...{ requestedAt: Date.now(), expiresAt: Date.now() + 60_000, askKind: 'outside_message' },
      waiting: { type: 'session', ref: sessionId },
      orgId: getActiveOrgId(),
    });
    await takeOver(p.id, person(admin.key)).expect(200);
    expect(getApprovalRequest(id)!.userId).toBe(asker);
  });

  it("moves an agent's request to start an epic", async () => {
    const p = await project(GONE, { level: 'supervised' });
    const start = vi.fn(async (_approver: string) => ({ ok: true }) as const);
    const { approvalId } = requestEpicStartApproval(
      { stmts: getStmts(), broadcast: () => {} },
      {
        project: p,
        epic: { id: `epic-${p.id}`, name: 'Checkout' } as KanbanEpicRow,
        session: { id: 'planner', agent_id: 'builder', name: 'Plan' } as SessionRow,
        agent: { agentId: 'builder', sessionId: 'planner' },
        fallbackOwnerUserId: member.id,
        start,
      },
    );
    expect(getApprovalRequest(approvalId)!.userId).toBe(GONE);
    await takeOver(p.id, person(admin.key)).expect(200);
    await request
      .post(`/api/me/approvals/${approvalId}/answer`)
      .set(person(admin.key))
      .send({ decision: 'allow_once' })
      .expect(200);
    await vi.waitFor(() => expect(start).toHaveBeenCalledWith(admin.id));
    setPendingEpicStartApproval(`epic-${p.id}`, null);
  });

  it.each([
    ['at once', false],
    ['on a later sweep when the inbox could not be written', true],
  ])(
    'tells the owner once, %s, when an epic they approved does not start',
    async (_when, inboxFails) => {
      const p = await project(admin.id, { level: 'supervised' });
      const agent = await createAgent({ projectId: p.id, role: 'dev' });
      const sessionId = `planner-${++seq}`;
      getStmts().createSession.run(
        ...[sessionId, agent.id, 'Plan', 'claude-code', 'auto', 1, 0, 1],
      );
      const start = vi.fn(async () => {
        throw new Error('database is locked');
      });
      const { approvalId } = requestEpicStartApproval(
        { stmts: getStmts(), broadcast: () => {} },
        {
          project: p,
          epic: { id: `epic-${p.id}`, name: 'Checkout' } as KanbanEpicRow,
          session: getStmts().getSession.get(sessionId) as SessionRow,
          agent: { agentId: agent.id as string, sessionId },
          fallbackOwnerUserId: admin.id,
          start,
        },
      );
      config.apiKey = SECRET;
      if (inboxFails) {
        vi.spyOn(notificationsStore, 'insertNotification').mockImplementationOnce(() => {
          throw new Error('database is locked');
        });
      }
      await request
        .post(`/api/me/approvals/${approvalId}/answer`)
        .set(person(admin.key))
        .send({ decision: 'allow_once' })
        .expect(200);
      const notices = () =>
        listNotifications(admin.id).items.filter((n) => n.sourceKey.endsWith(approvalId));
      const notes = () =>
        (getStmts().getMessages.all(sessionId) as MessageRow[]).map((m) => m.content);
      await vi.waitFor(() =>
        expect(notes()).toEqual(['"Checkout" was approved but did not start: database is locked']),
      );
      if (inboxFails) expect(notices()).toEqual([]);
      await sweepWaitingApprovals();
      await sweepWaitingApprovals();
      expect(notices()).toEqual([
        expect.objectContaining({
          body: expect.stringContaining('The epic did not start: database is locked.'),
        }),
      ]);
      expect(start).toHaveBeenCalledTimes(1);
    },
  );
});

describe('an answer the waiting work has not heard', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const woken: Array<{ runsAs: string | null; content: string }> = [];
  let busy = false;
  let stop: Array<() => void> = [];
  beforeEach(() => {
    // Requests of the tests above would be denied and told by the sweeps here.
    getOrgsDb().prepare('DELETE FROM approval_requests').run();
    woken.length = 0;
    busy = false;
    stop = [
      initAlwaysAskAgent({
        findProject,
        getSession: (id) => getStmts().getSession.get(id) as SessionRow | undefined,
        isSessionBusy: () => busy,
        isSessionFinalizing: () => false,
        isAwaitingUser: () => false,
        dispatchChat: (msg) => {
          const runsAs = getSessionOwner(msg.sessionId!);
          // A deleted account has no sign-ins to start a CLI with.
          if (!runsAs || !getUserById(runsAs)) throw new Error('no credentials');
          woken.push({ runsAs, content: msg.content });
          msg._onUserMessagePersisted(true);
        },
        postNote: () => {},
      }),
      initDeployPersonApproval({ broadcast: () => {}, findProject } as never),
    ];
  });
  afterEach(() => stop.forEach((s) => s()));

  async function session(p: Project, ownerUserId: string) {
    const agent = await createAgent({ projectId: p.id, role: 'dev' });
    const id = `unheard-${++seq}`;
    getStmts().createSession.run(...[id, agent.id, 'Launch', 'claude-code', 'auto', 1, 0, 1]);
    setSessionOwner(id, ownerUserId);
    return id;
  }
  const ask = (p: Project, waiting: { type: string; ref: string }, target = 'example.com') => {
    const asked = requirePersonFor(p, 'purchase', {
      ...{ target, evidence: 'Costs $12.', askedBy: 'a test', waiting },
      session: waiting.type === 'session' ? { id: waiting.ref, name: 'Launch' } : null,
    });
    return (asked as { approvalId: string }).approvalId;
  };
  const sweeps = async (n: number) => {
    for (let i = 0; i < n; i++) await sweepWaitingApprovals();
  };
  const told = (p: Project, userId: string) =>
    listNotifications(userId).items.filter(
      (n) => n.projectId === p.id && n.sourceKey.startsWith('approval_undelivered'),
    );

  it('expired during a long outage: wakes the session once as the new owner and stays denied', async () => {
    const p = await project(GONE);
    const s = await session(p, GONE);
    const id = ask(p, { type: 'session', ref: s });
    const second = ask(p, { type: 'session', ref: s }, 'example.org');
    const open = ask(p, { type: 'test_work', ref: 'open' });
    getOrgsDb()
      .prepare('UPDATE approval_requests SET expires_at = ? WHERE id = ?')
      .run(Date.now() + 2 * DAY, open);
    await sweepWaitingApprovals(Date.now() + DAY + 1000);
    await sweeps(2 * MAX_TELL_TRIES);
    const denied = getApprovalRequest(id)!;
    expect(denied).toMatchObject({ status: 'denied', resolution: 'timeout' });
    expect(woken).toEqual([]);

    await takeOver(p.id, person(admin.key)).expect(200);
    expect(getApprovalRequest(id)).toEqual(denied);
    const pending = listApprovalRequestsForUser(admin.id, { status: 'pending' });
    expect(pending.filter((a) => a.projectId === p.id).map((a) => a.id)).toEqual([open]);
    expect(
      listNotifications(admin.id).items.filter((n) => n.sourceKey === `approval_requested:${id}`),
    ).toEqual([]);

    await takeOver(p.id, person(admin.key)).expect(200);
    await sweeps(3);
    expect(woken).toHaveLength(2);
    for (const target of ['example.com', 'example.org']) {
      expect(woken.filter((w) => w.content.includes(target))).toEqual([
        { runsAs: admin.id, content: expect.stringContaining('within 24 hours') },
      ]);
    }
    expect(getApprovalRequest(second)!.status).toBe('denied');
    const notes = (getStmts().getMessages.all(s) as MessageRow[]).filter((m) =>
      m.content.includes('took over'),
    );
    expect(notes).toHaveLength(1);
    expect(told(p, admin.id)).toEqual([]);
  });

  it.each(['allow_once', 'deny'] as const)(
    'given by the previous owner (%s): waits for the takeover without failing, and is kept',
    async (decision) => {
      const left = user('User');
      const p = await project(left.id);
      const s = await session(p, left.id);
      const id = ask(p, { type: 'session', ref: s });
      busy = true;
      answerApprovalRequest(id, decision, left.id);
      await sweeps(1);
      deleteMembership(left.id, getActiveOrgId());
      busy = false;
      await sweeps(2 * MAX_TELL_TRIES);
      expect(woken).toEqual([]);

      await takeOver(p.id, person(admin.key)).expect(200);
      await sweeps(2);
      expect(woken).toEqual([
        {
          runsAs: admin.id,
          content: expect.stringContaining(
            decision === 'deny' ? 'A person denied' : 'A person allowed',
          ),
        },
      ]);
      expect(getApprovalRequest(id)).toMatchObject({ resolution: decision, resolvedBy: left.id });
      expect(told(p, admin.id)).toEqual([]);
    },
  );

  it('moves on again when the new owner leaves before the session could be woken', async () => {
    const p = await project(GONE);
    const s = await session(p, GONE);
    ask(p, { type: 'session', ref: s });
    await sweepWaitingApprovals(Date.now() + DAY + 1000);
    const between = user('Admin');
    await takeOver(p.id, person(between.key)).expect(200);
    busy = true;
    await sweeps(1);
    deleteMembership(between.id, getActiveOrgId());
    busy = false;
    await sweeps(1);
    expect(woken).toEqual([]);
    await takeOver(p.id, person(admin.key)).expect(200);
    await sweeps(2);
    expect(woken.map((w) => w.runsAs)).toEqual([admin.id]);
  });

  it("wakes another person's session as them, without waiting for a takeover", async () => {
    const p = await project(member.id);
    const s = await session(p, admin.id);
    const id = ask(p, { type: 'session', ref: s });
    busy = true;
    answerApprovalRequest(id, 'allow_once', member.id);
    p.autonomy!.ownerUserId = GONE;
    busy = false;
    await vi.waitFor(async () => {
      await sweeps(1);
      expect(woken.map((w) => w.runsAs)).toEqual([admin.id]);
    });
  });

  it('allowed, on a deploy that did not start: it waits and then runs as the new owner', async () => {
    const left = user('User');
    const p = await project(left.id);
    const deployment = createDeployment({
      ...{ projectId: p.id, environment: 'production', ref: 'a'.repeat(40) },
      ...{ status: 'awaiting_approval', trigger: 'push', triggeredBy: left.id },
    } as never).id;
    const id = ask(p, { type: 'deployment', ref: deployment });
    deleteMembership(left.id, getActiveOrgId());
    answerApprovalRequest(id, 'allow_once', left.id);
    await sweeps(2 * MAX_TELL_TRIES);
    expect(getDeployment(deployment)).toMatchObject({ status: 'awaiting_approval' });
    stop.pop()!();

    await takeOver(p.id, person(admin.key)).expect(200);
    expect(getDeployment(deployment)!.triggered_by).toBe(admin.id);
    expect(getApprovalRequest(id)).toMatchObject({ status: 'allowed', resolvedBy: left.id });
  });
});

describe('work held because of the owner', () => {
  it('offers the cards of a running epic again, and releases held manager wakes', async () => {
    vi.spyOn(getEpicManager()!, 'kickoff').mockReturnValue(null);
    const p = await project(admin.id);
    await createAgent({ projectId: p.id, role: 'dev' });
    const board = `/api/projects/${p.id}/board`;
    const post = async (path: string, body: object) => {
      config.apiKey = SECRET;
      const res = await request.post(`${board}${path}`).set(person(admin.key)).send(body);
      expect(res.status).toBe(200);
      return res.body as Record<string, string>;
    };
    const epicId = (await post('/epics', { name: 'Shop', description: '', color: '#6366F1' })).id;
    const phaseId = (await post('/phases', { epicId, name: 'One', description: '' })).id;
    p.autonomy!.ownerUserId = GONE;
    config.apiKey = originalApiKey;
    const card = await createCard(p.id, { title: 'Cart', epicId, phaseId } as never);
    await post(`/phases/${phaseId}/run`, {});
    const offered = () => getEpicManager()!.isOffered(card.id as string);
    await runAutonomousLoop(p.id);
    expect(offered()).toBe(false);

    const release = vi.spyOn(getEpicManager()!, 'releaseHeldWakes');
    await takeOver(p.id, person(admin.key)).expect(200);
    expect(release).toHaveBeenCalledWith(p.id);
    await vi.waitFor(() => expect(offered()).toBe(true));
  });

  it('runs a scheduled background agent again, as the new owner', async () => {
    const p = await project(member.id);
    addProjectMember(p.id, admin.id, null);
    addProjectMember(p.id, member.id, null);
    removeProjectMember(p.id, member.id);
    p.backgroundAgents = {
      custom: [
        { id: 'nightly', name: 'Nightly', enabled: true, prompt: 'Look', runAsSession: true },
      ],
    } as typeof p.backgroundAgents;
    const tick = () => dispatchBackgroundCustomAgent(p.id, 'nightly');
    expect(await tick()).toMatchObject({ status: 'skipped', reason: 'autonomy_owner_no_access' });
    await takeOver(p.id, person(admin.key)).expect(200);
    expect(await tick()).toMatchObject({ status: 'session' });
    expect(JSON.stringify(mocks.dispatchSession.mock.calls)).toContain(admin.id);
  });
});
