/**
 * The supervised level through the real app: an epic an agent started waits,
 * and the same epic is offered to its manager once a person starts it.
 */
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRequest, createProject, createAgent, createCard } from './helpers.js';
import { runAutonomousLoop, startAutonomousPhase } from '../autonomous.js';
import { getDb, getStmts } from '../db.js';
import { getEpicManager } from '../epic-manager.js';
import { startEpicFromAnswer } from '../epic-session-planning.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { __resetAutomaticWorkLog } from '../project-autonomy.js';
import { findProject } from '../project-model.js';
import { createUser } from '../users-store.js';
import type { KanbanEpicRow, SessionRow } from '../types.js';

const caller = vi.hoisted(() => ({ userId: '' }));

vi.mock('../session-ownership.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../session-ownership.js')>();
  // An agent's key resolves to the user it acts for, so both callers get this.
  return { ...real, resolveOwnerUserId: () => caller.userId, userOwnsSession: () => true };
});

const AS_AGENT = { 'x-agent-hub-session-id': 'agent-session' };

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
  caller.userId = createUser({
    username: `approver-${Date.now()}@example.com`,
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(caller.userId, getActiveOrgId(), 'Admin');
}, 60_000);

beforeEach(() => {
  __resetAutomaticWorkLog();
  vi.spyOn(getEpicManager()!, 'kickoff').mockReturnValue(null);
});
afterEach(() => vi.restoreAllMocks());

/** An epic with one phase and one ready card, planned in an Epic mode session. */
async function plannedEpic(autonomy?: { level: 'supervised' | 'self_running' }) {
  const option = autonomy && { ...autonomy, modelSpend: { dailyUsd: 50 } };
  const projectId = (await createProject((option ? { autonomy: option } : {}) as never))
    .id as string;
  await createAgent({ projectId, role: 'dev' });
  const board = `/api/projects/${projectId}/board`;
  const post = async (path: string, body: object) =>
    (await request.post(`${board}${path}`).send(body).expect(200)).body as Record<string, string>;
  const epicId = (await post('/epics', { name: 'Checkout', description: '', color: '#6366F1' })).id;
  const { sessionId } = await post(`/epics/${epicId}/scope`, {});
  const phaseId = (await post('/phases', { epicId, name: 'Phase 1', description: '' })).id;
  const card = await createCard(projectId, { title: 'Cart', epicId, phaseId } as never);
  const start = (headers: Record<string, string> = {}, status = 200) =>
    request
      .post(`${board}/epics/${epicId}/session-planning`)
      .set(headers)
      .send({ sessionId, planning: false })
      .expect(status);
  /** Running since before its plan needed approval. */
  const startedByAgentEarlier = () =>
    startAutonomousPhase(projectId, phaseId, caller.userId, {
      managerSessionId: sessionId,
      startedByAgent: { agentId: null, sessionId: null },
    });
  const offered = async () => {
    await runAutonomousLoop(projectId);
    return getEpicManager()!.isOffered(card.id as string);
  };
  return { projectId, board, epicId, sessionId, phaseId, start, startedByAgentEarlier, offered };
}

const approvals = (epicId: string) =>
  getDb()
    .prepare(
      'SELECT approved_by FROM epic_plan_approvals WHERE epic_id = ? AND approved_by IS NOT NULL',
    )
    .all(epicId);

describe('a supervised project', () => {
  it('offers nothing of an epic an agent started, says why once, and offers it after a person starts it', async () => {
    const log = vi.spyOn(console, 'log');
    const epic = await plannedEpic({ level: 'supervised' });
    await epic.startedByAgentEarlier();
    expect(await epic.offered()).toBe(false);
    expect(await epic.offered()).toBe(false);
    const reasons = log.mock.calls.filter((c) => String(c[0]).includes('plan_approval_required'));
    expect(reasons).toHaveLength(1);

    await epic.start();
    expect(approvals(epic.epicId)).toEqual([{ approved_by: caller.userId }]);
    expect(await epic.offered()).toBe(true);
  });

  it.each([
    ['Run phase', 'post', (e: { phaseId: string }) => `/phases/${e.phaseId}/run`, {}],
    [
      'turning the epic on',
      'put',
      (e: { epicId: string }) => `/epics/${e.epicId}`,
      { autonomous: 1 },
    ],
  ] as const)('counts %s as approval only from a person', async (_name, verb, path, body) => {
    const epic = await plannedEpic({ level: 'supervised' });
    await request.put(`${epic.board}/phases/${epic.phaseId}`).send({ autonomous: 1 }).expect(200);
    expect(approvals(epic.epicId)).toEqual([]);
    const press = (headers: Record<string, string>, status: number) =>
      request[verb](`${epic.board}${path(epic)}`)
        .set(headers)
        .send(body)
        .expect(status);
    await press(AS_AGENT, 409);
    expect(approvals(epic.epicId)).toEqual([]);
    await press({}, 200);
    expect(approvals(epic.epicId)).toHaveLength(1);
  });

  it('counts a person answering "Start the epic", not a turn the Hub sent', async () => {
    const epic = await plannedEpic({ level: 'supervised' });
    const answer = (startedByPerson: boolean) =>
      startEpicFromAnswer(
        {
          stmts: getStmts(),
          broadcast: vi.fn(),
          findProject,
          agentProjectId: () => epic.projectId,
        },
        {
          session: getStmts().getSession.get(epic.sessionId) as SessionRow,
          projectId: epic.projectId,
          content: [
            '```agenthub:ask:answer',
            JSON.stringify({ askId: 's', answers: { 'Start the epic?': 'Start the epic' } }),
            '```',
          ].join('\n'),
          ownerUserId: caller.userId,
          startedByPerson,
        },
      );
    expect(await answer(false)).toMatchObject({ started: false });
    expect(approvals(epic.epicId)).toEqual([]);
    expect(await answer(true)).toEqual({ started: true });
    expect(approvals(epic.epicId)).toHaveLength(1);
  });

  it('needs a new approval after the epic goes back to planning', async () => {
    const epic = await plannedEpic({ level: 'supervised' });
    await epic.start();
    await request
      .post(`${epic.board}/epics/${epic.epicId}/session-planning`)
      .send({ sessionId: epic.sessionId, planning: true })
      .expect(200);
    await epic.start(AS_AGENT, 202);
    expect(await epic.offered()).toBe(false);
  });
});

describe('projects that need no approval', () => {
  it('a self-running project offers an epic an agent started', async () => {
    const epic = await plannedEpic({ level: 'self_running' });
    await epic.start(AS_AGENT);
    expect(await epic.offered()).toBe(true);
  });

  it('a project without the option does too, and stores no approval', async () => {
    const epic = await plannedEpic();
    await epic.start(AS_AGENT);
    expect(await epic.offered()).toBe(true);
    await epic.start();
    expect(approvals(epic.epicId)).toEqual([]);
  });

  it('a supervised project with the option turned off offers one an agent had started', async () => {
    const epic = await plannedEpic({ level: 'supervised' });
    await epic.startedByAgentEarlier();
    await request
      .patch(`/api/projects/${epic.projectId}`)
      .send({ autonomy: { enabled: false } })
      .expect(200);
    expect(await epic.offered()).toBe(true);
  });
});

describe('an epic someone other than the project owner starts', () => {
  let projectOwner = '';
  afterEach(() => {
    caller.userId = projectOwner;
  });

  /** The epic was planned in the starter's own chat. */
  async function startedByAnother(autonomy?: { level: 'self_running' }) {
    projectOwner = caller.userId;
    const epic = await plannedEpic(autonomy);
    // An open test install stores no creator.
    const option = findProject(epic.projectId)!.autonomy;
    if (option) option.ownerUserId = projectOwner;
    const starter = createUser({
      username: `starter-${epic.projectId}@example.com`,
      passwordHash: 'h',
      createdAt: '2026-01-01T00:00:00Z',
    }).id;
    caller.userId = starter;
    getDb()
      .prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?')
      .run(starter, epic.sessionId);
    return { epic, starter };
  }
  const session = (id: string) => getStmts().getSession.get(id) as SessionRow;

  it.each([
    ['opens a manager for the project owner and leaves the planning chat alone', true],
    ['uses the planning chat without the option', false],
  ])('Run phase %s', async (_name, selfRunning) => {
    const { epic, starter } = await startedByAnother(
      selfRunning ? { level: 'self_running' } : undefined,
    );
    await request.put(`${epic.board}/phases/${epic.phaseId}`).send({ autonomous: 1 }).expect(200);
    await request.post(`${epic.board}/phases/${epic.phaseId}/run`).expect(200);
    const { manager_session_id } = getStmts().getKanbanEpic.get(epic.epicId) as KanbanEpicRow;
    const manager = session(manager_session_id!);
    expect(manager.owner_user_id).toBe(selfRunning ? projectOwner : starter);
    expect(manager.id === epic.sessionId).toBe(!selfRunning);
    expect(session(epic.sessionId).owner_user_id).toBe(starter);
  });

  it("refuses to run it from a chat on the starter's machine", async () => {
    const { epic } = await startedByAnother({ level: 'self_running' });
    getStmts().setSessionDesktopRunner.run('machine-1', 'Laptop', epic.sessionId);
    const res = await request
      .post(`${epic.board}/epics/${epic.epicId}/session-planning`)
      .send({ sessionId: epic.sessionId, planning: false })
      .expect(400);
    expect(res.body.error).toContain('runs as the person named in its Autonomy settings');
  });
});
