/**
 * A person turning an orchestrated epic (or one of its phases) on starts the
 * epic's Orchestrate manager through the real app: real SQLite, the real
 * EpicManager lookup, and the real launch-settings store.
 */
import type supertest from 'supertest';
import { describe, it, expect, beforeAll, beforeEach, vi, type MockInstance } from 'vitest';
import { getRequest, createProject, createAgent, createSession, createCard } from './helpers.js';
import { getDb, getStmts } from '../db.js';
import { findProject } from '../project-model.js';
import { epicSpend } from '../project-spend.js';
import { startEpicFromAnswer } from '../epic-session-planning.js';
import { getEpicManager, type EpicManager } from '../epic-manager.js';
import { OrchestrateLaunchStore } from '../orchestrate-launch-store.js';

const OPERATOR = 'operator-user';

const ownership = vi.hoisted(() => ({ callerOwnsSession: true, globalKey: false }));
const startup = vi.hoisted(() => ({ fail: false }));

// Lets a test make the phase start reject midway, after it has already
// written some rows, the way a real refusal can.
vi.mock('../autonomous.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../autonomous.js')>();
  return {
    ...real,
    startAutonomousPhase: async (...args: Parameters<typeof real.startAutonomousPhase>) => {
      if (!startup.fail) return real.startAutonomousPhase(...args);
      const [, phaseId, operator, opts] = args;
      const { getStmts: stmts } = await import('../db.js');
      stmts().setPhaseAutonomousEnabledBy.run(operator, phaseId);
      stmts().setPhaseAutonomousRunning.run(1, phaseId);
      if (opts?.managerSessionId) stmts().setSessionEpicPlanning.run(0, opts.managerSessionId);
      throw new Error('Phase "Earlier" must complete before "Phase 1" can run.');
    },
  };
});

vi.mock('../session-ownership.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../session-ownership.js')>();
  return {
    ...real,
    // The global API key carries no user.
    resolveOwnerUserId: () => (ownership.globalKey ? null : OPERATOR),
    // Another member of the project is calling when this is false.
    userOwnsSession: () => ownership.callerOwnsSession,
  };
});

let request: supertest.Agent;
let kickoff: MockInstance<EpicManager['kickoff']>;

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

beforeEach(() => {
  const manager = getEpicManager();
  if (!manager) throw new Error('epic manager not attached');
  // Kickoff briefs the manager over chat; the session state is what's under test.
  kickoff = vi.spyOn(manager, 'kickoff').mockReturnValue(null);
  kickoff.mockClear();
  ownership.callerOwnsSession = true;
  ownership.globalKey = false;
  startup.fail = false;
});

async function projectWithDev(): Promise<{ projectId: string; agentId: string }> {
  const projectId = (await createProject()).id as string;
  const agentId = (await createAgent({ projectId, role: 'dev' })).id as string;
  return { projectId, agentId };
}

async function createEpic(projectId: string, name: string): Promise<string> {
  const res = await request
    .post(`/api/projects/${projectId}/board/epics`)
    .send({ name, description: '', color: '#6366F1' })
    .expect(200);
  return (res.body as { id: string }).id;
}

function epicRow(epicId: string): { manager_session_id: string | null; autonomous: number } {
  return getDb()
    .prepare('SELECT manager_session_id, autonomous FROM kanban_epics WHERE id = ?')
    .get(epicId) as { manager_session_id: string | null; autonomous: number };
}

function orchestrateSessions(epicId: string): Array<{
  id: string;
  agent_id: string;
  owner_user_id: string | null;
  session_mode: string;
}> {
  return getDb()
    .prepare(
      "SELECT id, agent_id, owner_user_id, session_mode FROM sessions WHERE linked_epic_id = ? AND session_mode = 'orchestrate' AND deleted_at IS NULL",
    )
    .all(epicId) as Array<{
    id: string;
    agent_id: string;
    owner_user_id: string | null;
    session_mode: string;
  }>;
}

function expectStartedManager(epicId: string, agentId: string): string {
  const sessions = orchestrateSessions(epicId);
  expect(sessions).toHaveLength(1);
  const [session] = sessions;
  expect(session.agent_id).toBe(agentId);
  expect(session.owner_user_id).toBe(OPERATOR);
  expect(epicRow(epicId).manager_session_id).toBe(session.id);
  expect(new OrchestrateLaunchStore(getDb()).getSettings(session.id)).toMatchObject({
    mode: 'manual',
    autoStart: true,
  });
  expect(getEpicManager()!.hasLiveManager(epicId)).toBe(true);
  return session.id;
}

/** An Epic mode session for the epic, with one phase to start. */
async function scopedEpic(
  projectId: string,
  name: string,
): Promise<{ epicId: string; sessionId: string; phaseId: string }> {
  const epicId = await createEpic(projectId, name);
  const scoped = await request
    .post(`/api/projects/${projectId}/board/epics/${epicId}/scope`)
    .send({})
    .expect(200);
  const sessionId = (scoped.body as { sessionId: string }).sessionId;
  const phaseRes = await request
    .post(`/api/projects/${projectId}/board/phases`)
    .send({ epicId, name: 'Phase 1', description: '' })
    .expect(200);
  return { epicId, sessionId, phaseId: (phaseRes.body as { id: string }).id };
}

function sessionRow(sessionId: string): {
  session_mode: string;
  epic_planning: number | null;
  linked_epic_id: string | null;
} {
  return getDb()
    .prepare('SELECT session_mode, epic_planning, linked_epic_id FROM sessions WHERE id = ?')
    .get(sessionId) as {
    session_mode: string;
    epic_planning: number | null;
    linked_epic_id: string | null;
  };
}

function phaseRow(phaseId: string): { autonomous: number; autonomous_running: number } {
  return getDb()
    .prepare('SELECT autonomous, autonomous_running FROM kanban_phases WHERE id = ?')
    .get(phaseId) as { autonomous: number; autonomous_running: number };
}

const START_ANSWER = [
  '```agenthub:ask:answer',
  JSON.stringify({ askId: 'start-epic', answers: { 'Start the epic?': 'Start the epic' } }),
  '```',
].join('\n');

describe('starting the epic manager', () => {
  it('turns planning off in the Epic mode session instead of opening another chat', async () => {
    const { projectId } = await projectWithDev();
    const epicId = await createEpic(projectId, 'Planning epic');
    const scoped = await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/scope`)
      .send({})
      .expect(200);
    const sessionId = (scoped.body as { sessionId: string }).sessionId;
    const phaseRes = await request
      .post(`/api/projects/${projectId}/board/phases`)
      .send({ epicId, name: 'Phase 1', description: '' })
      .expect(200);
    const phaseId = (phaseRes.body as { id: string }).id;
    const sessionsBefore = (
      getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }
    ).n;

    const started = await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/session-planning`)
      .send({ sessionId, planning: false })
      .expect(200);

    expect(started.body).toMatchObject({ planning: false, phaseId });
    expect(
      (started.body as { session: { id: string; session_mode: string; epic_planning: number } })
        .session,
    ).toMatchObject({
      id: sessionId,
      session_mode: 'scoping',
      epic_planning: 0,
    });
    expect(epicRow(epicId).manager_session_id).toBe(sessionId);
    expect(orchestrateSessions(epicId)).toEqual([]);
    expect(getEpicManager()!.hasLiveManager(epicId)).toBe(true);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(
      sessionsBefore,
    );
    const phase = getDb()
      .prepare('SELECT autonomous_running FROM kanban_phases WHERE id = ?')
      .get(phaseId) as { autonomous_running: number };
    expect(phase.autonomous_running).toBe(1);

    const planning = await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/session-planning`)
      .send({ sessionId, planning: true })
      .expect(200);
    expect(
      (planning.body as { session: { session_mode: string; epic_planning: number } }).session,
    ).toMatchObject({
      id: sessionId,
      session_mode: 'scoping',
      epic_planning: 1,
    });
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(
      sessionsBefore,
    );
  });

  it('lets an agent on the global API key start the epic as its session owner', async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId } = await scopedEpic(projectId, 'Global key epic');
    ownership.globalKey = true;

    await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/session-planning`)
      .send({ sessionId, planning: false })
      .expect(200);
    expect(epicRow(epicId).manager_session_id).toBe(sessionId);
  });

  it('refuses the global API key when the session has no owner', async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId } = await scopedEpic(projectId, 'Ownerless epic');
    getDb().prepare('UPDATE sessions SET owner_user_id = NULL WHERE id = ?').run(sessionId);
    ownership.globalKey = true;

    await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/session-planning`)
      .send({ sessionId, planning: false })
      .expect(401);
    expect(epicRow(epicId).manager_session_id).toBeNull();
  });

  it("refuses to change another user's Epic mode session", async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId, phaseId } = await scopedEpic(projectId, 'Foreign session');
    const phaseBefore = phaseRow(phaseId);
    ownership.callerOwnsSession = false;

    await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/session-planning`)
      .send({ sessionId, planning: false })
      .expect(404);

    expect(sessionRow(sessionId)).toMatchObject({ session_mode: 'scoping', epic_planning: 1 });
    expect(epicRow(epicId).manager_session_id).toBeNull();
    expect(phaseRow(phaseId)).toEqual(phaseBefore);
    expect(phaseBefore.autonomous_running).toBe(0);
    expect(kickoff).not.toHaveBeenCalled();
  });

  it('refuses to hand an epic with a live manager to another Epic mode session', async () => {
    const { projectId, agentId } = await projectWithDev();
    const epicId = await createEpic(projectId, 'Managed epic');
    // Nobody is planning yet, so turning the epic on opens an Orchestrate manager.
    await request
      .put(`/api/projects/${projectId}/board/epics/${epicId}`)
      .send({ autonomous: 1 })
      .expect(200);
    const managerId = expectStartedManager(epicId, agentId);
    const scoped = await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/scope`)
      .send({})
      .expect(200);
    const sessionId = (scoped.body as { sessionId: string }).sessionId;
    const phaseRes = await request
      .post(`/api/projects/${projectId}/board/phases`)
      .send({ epicId, name: 'Phase 1', description: '' })
      .expect(200);
    const phaseId = (phaseRes.body as { id: string }).id;
    expect(managerId).not.toBe(sessionId);
    const phaseBefore = phaseRow(phaseId);

    const res = await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/session-planning`)
      .send({ sessionId, planning: false })
      .expect(409);

    expect((res.body as { code: string }).code).toBe('epic_manager_exists');
    expect(epicRow(epicId).manager_session_id).toBe(managerId);
    expect(sessionRow(sessionId)).toMatchObject({ session_mode: 'scoping', epic_planning: 1 });
    expect(phaseRow(phaseId)).toEqual(phaseBefore);
  });

  it('turns planning back off in the session that already manages the epic', async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId } = await scopedEpic(projectId, 'Resume epic');
    const url = `/api/projects/${projectId}/board/epics/${epicId}/session-planning`;
    await request.post(url).send({ sessionId, planning: false }).expect(200);
    await request.post(url).send({ sessionId, planning: true }).expect(200);
    expect(epicRow(epicId).manager_session_id).toBe(sessionId);

    const resumed = await request.post(url).send({ sessionId, planning: false }).expect(200);

    expect(resumed.body).toMatchObject({ planning: false });
    expect(sessionRow(sessionId)).toMatchObject({ session_mode: 'scoping', epic_planning: 0 });
    expect(epicRow(epicId).manager_session_id).toBe(sessionId);

    // A repeat while this session is the live manager keeps it as the manager.
    expect(getEpicManager()!.hasLiveManager(epicId)).toBe(true);
    const repeat = await request.post(url).send({ sessionId, planning: false }).expect(200);
    expect(repeat.body).toMatchObject({ planning: false });
    expect(sessionRow(sessionId).epic_planning).toBe(0);
    expect(epicRow(epicId).manager_session_id).toBe(sessionId);
  });

  it('starts the epic from a "Start the epic" chat answer sent by any client', async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId, phaseId } = await scopedEpic(projectId, 'Answered epic');
    const session = getStmts().getSession.get(sessionId) as import('../types.js').SessionRow;
    const deps = {
      stmts: getStmts(),
      broadcast: vi.fn(),
      findProject,
      agentProjectId: () => projectId,
    };

    const keep = await startEpicFromAnswer(deps, {
      session,
      projectId,
      content: START_ANSWER.replace('"Start the epic"}', '"Keep planning"}'),
      ownerUserId: OPERATOR,
    });
    expect(keep).toBeNull();
    expect(sessionRow(sessionId).epic_planning).toBe(1);

    const outcome = await startEpicFromAnswer(deps, {
      session,
      projectId,
      content: START_ANSWER,
      ownerUserId: OPERATOR,
    });

    expect(outcome).toEqual({ started: true });
    expect(sessionRow(sessionId)).toMatchObject({ session_mode: 'scoping', epic_planning: 0 });
    expect(epicRow(epicId).manager_session_id).toBe(sessionId);
    expect(phaseRow(phaseId).autonomous_running).toBe(1);
    expect(deps.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session-updated',
        session: expect.objectContaining({ id: sessionId, epic_planning: 0 }),
      }),
    );
  });

  it('starts the linked epic from the Start epic card with only the session id', async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId, phaseId } = await scopedEpic(projectId, 'Card epic');

    const res = await request.post(`/api/sessions/${sessionId}/start-epic`).send({}).expect(200);

    expect(res.body).toMatchObject({ planning: false, phaseId });
    expect(sessionRow(sessionId)).toMatchObject({ session_mode: 'scoping', epic_planning: 0 });
    expect(epicRow(epicId).manager_session_id).toBe(sessionId);
    expect(phaseRow(phaseId).autonomous_running).toBe(1);
  });

  it('refuses the Start epic card for a session with no epic or another owner', async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId } = await scopedEpic(projectId, 'Card refusals');

    ownership.callerOwnsSession = false;
    await request.post(`/api/sessions/${sessionId}/start-epic`).send({}).expect(404);
    expect(sessionRow(sessionId).epic_planning).toBe(1);
    expect(epicRow(epicId).manager_session_id).toBeNull();

    ownership.callerOwnsSession = true;
    getDb().prepare('UPDATE sessions SET linked_epic_id = NULL WHERE id = ?').run(sessionId);
    const res = await request.post(`/api/sessions/${sessionId}/start-epic`).send({}).expect(400);
    expect((res.body as { code: string }).code).toBe('no_linked_epic');
    expect(epicRow(epicId).manager_session_id).toBeNull();
  });

  it('keeps a running worker on the manager rail across planning off, on, off', async () => {
    const { projectId, agentId } = await projectWithDev();
    const { epicId, sessionId } = await scopedEpic(projectId, 'Worker epic');
    const url = `/api/projects/${projectId}/board/epics/${epicId}/session-planning`;
    await request.post(url).send({ sessionId, planning: false }).expect(200);

    const worker = (await createSession({ agentId, name: 'Worker' })).id as string;
    const card = (await createCard(projectId, { title: 'Worker card', epicId })).id as string;
    getDb()
      .prepare('UPDATE kanban_cards SET session_id = ?, epic_id = ? WHERE id = ?')
      .run(worker, epicId, card);
    getDb()
      .prepare('UPDATE sessions SET spawned_from_session_id = ? WHERE id = ?')
      .run(sessionId, worker);
    const parentOf = () =>
      (
        getDb()
          .prepare('SELECT spawned_from_session_id AS p FROM sessions WHERE id = ?')
          .get(worker) as { p: string | null }
      ).p;

    await request.post(url).send({ sessionId, planning: true }).expect(200);
    expect(parentOf()).toBe(sessionId);

    await request.post(url).send({ sessionId, planning: false }).expect(200);
    expect(parentOf()).toBe(sessionId);
  });

  it('keeps workers while planning unless the parent is itself a worker, and frees them when it leaves Epic mode', async () => {
    const { agentId } = await projectWithDev();
    const parent = (await createSession({ agentId, name: 'Parent' })).id as string;
    const worker = (await createSession({ agentId, name: 'Worker' })).id as string;
    const db = getDb();
    db.prepare(
      "UPDATE sessions SET session_mode = 'orchestrate', epic_planning = NULL WHERE id = ?",
    ).run(parent);
    db.prepare('UPDATE sessions SET spawned_from_session_id = ? WHERE id = ?').run(parent, worker);

    const setMode = (mode: string) =>
      db.prepare('UPDATE sessions SET session_mode = ? WHERE id = ?').run(mode, parent);
    const setParent = (id: string, parentId: string) =>
      db.prepare('UPDATE sessions SET spawned_from_session_id = ? WHERE id = ?').run(parentId, id);
    const parentOfWorker = () =>
      (
        db
          .prepare('SELECT spawned_from_session_id AS p FROM sessions WHERE id = ?')
          .get(worker) as { p: string | null }
      ).p;

    setMode('scoping');
    expect(parentOfWorker()).toBe(parent);
    setMode('chat');
    expect(parentOfWorker()).toBeNull();

    // While planning, a nested chat shows its own parent's list, not its workers.
    const top = (await createSession({ agentId, name: 'Top' })).id as string;
    setMode('orchestrate');
    setParent(worker, parent);
    setParent(parent, top);
    setMode('scoping');
    expect(parentOfWorker()).toBeNull();
  });

  it("makes the owner's session on their machine the epic's manager", async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId } = await scopedEpic(projectId, 'Machine epic');
    getDb()
      .prepare(
        "UPDATE sessions SET runner_kind = 'desktop', runner_machine_id = 'mac-1', owner_user_id = ? WHERE id = ?",
      )
      .run(OPERATOR, sessionId);

    await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/session-planning`)
      .send({ sessionId, planning: false })
      .expect(200);

    expect(sessionRow(sessionId)).toMatchObject({ session_mode: 'scoping', epic_planning: 0 });
    expect(epicRow(epicId).manager_session_id).toBe(sessionId);
  });

  it('refuses to start the epic on a machine for someone other than its owner', async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId, phaseId } = await scopedEpic(projectId, 'Machine epic other');
    getDb()
      .prepare(
        "UPDATE sessions SET runner_kind = 'desktop', runner_machine_id = 'mac-1', owner_user_id = 'bob' WHERE id = ?",
      )
      .run(sessionId);
    const phaseBefore = phaseRow(phaseId);

    const res = await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/session-planning`)
      .send({ sessionId, planning: false })
      .expect(400);

    expect(res.body).toMatchObject({
      code: 'desktop_run_session',
      error:
        "Only this session's owner can start the epic here: the session runs on their machine.",
    });
    expect(sessionRow(sessionId)).toMatchObject({ session_mode: 'scoping', epic_planning: 1 });
    expect(epicRow(epicId).manager_session_id).toBeNull();
    expect(phaseRow(phaseId)).toEqual(phaseBefore);
  });

  it("adopts the operator's planning session on their machine when the epic is turned on", async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId } = await scopedEpic(projectId, 'Machine planned epic');
    getDb()
      .prepare(
        "UPDATE sessions SET runner_kind = 'desktop', runner_machine_id = 'mac-1', owner_user_id = ? WHERE id = ?",
      )
      .run(OPERATOR, sessionId);

    await request
      .put(`/api/projects/${projectId}/board/epics/${epicId}`)
      .send({ autonomous: 1 })
      .expect(200);

    expect(orchestrateSessions(epicId)).toEqual([]);
    expect(epicRow(epicId).manager_session_id).toBe(sessionId);
    expect(sessionRow(sessionId)).toMatchObject({ session_mode: 'scoping', epic_planning: 0 });
  });

  it('refuses to start the epic from a chat that left Epic mode', async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId, phaseId } = await scopedEpic(projectId, 'Left epic');
    // The mode picker changes session_mode and leaves epic_planning behind.
    getDb().prepare("UPDATE sessions SET session_mode = 'chat' WHERE id = ?").run(sessionId);
    const phaseBefore = phaseRow(phaseId);
    const sessionsBefore = (
      getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }
    ).n;

    const res = await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/session-planning`)
      .send({ sessionId, planning: false })
      .expect(400);

    expect((res.body as { code: string }).code).toBe('not_epic_mode');
    expect(sessionRow(sessionId)).toMatchObject({ session_mode: 'chat', epic_planning: 1 });
    expect(epicRow(epicId).manager_session_id).toBeNull();
    expect(orchestrateSessions(epicId)).toEqual([]);
    expect(phaseRow(phaseId)).toEqual(phaseBefore);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(
      sessionsBefore,
    );

    const session = getStmts().getSession.get(sessionId) as import('../types.js').SessionRow;
    const outcome = await startEpicFromAnswer(
      { stmts: getStmts(), broadcast: vi.fn(), findProject, agentProjectId: () => projectId },
      { session, projectId, content: START_ANSWER, ownerUserId: OPERATOR },
    );
    expect(outcome).toBeNull();
    expect(epicRow(epicId).manager_session_id).toBeNull();
  });

  it('leaves the session and phase unchanged when the phase start is refused', async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId, phaseId } = await scopedEpic(projectId, 'Refused epic');
    getDb()
      .prepare('UPDATE kanban_phases SET autonomous = 0, autonomous_enabled_by = NULL WHERE id = ?')
      .run(phaseId);
    const phaseSnapshot = () =>
      getDb()
        .prepare(
          'SELECT autonomous, autonomous_running, autonomous_enabled_by FROM kanban_phases WHERE id = ?',
        )
        .get(phaseId);
    const phaseBefore = phaseSnapshot();
    const sessionBefore = sessionRow(sessionId);
    startup.fail = true;

    const res = await request
      .post(`/api/projects/${projectId}/board/epics/${epicId}/session-planning`)
      .send({ sessionId, planning: false })
      .expect(400);

    expect((res.body as { error: string }).error).toContain('must complete before');
    expect(phaseSnapshot()).toEqual(phaseBefore);
    expect(phaseBefore).toMatchObject({ autonomous: 0, autonomous_enabled_by: null });
    expect(sessionRow(sessionId)).toEqual(sessionBefore);
    expect(epicRow(epicId).manager_session_id).toBeNull();
  });

  it('does not keep planning spend on an epic whose start was refused', async () => {
    const { projectId, agentId } = await projectWithDev();
    const epicId = await createEpic(projectId, 'Refused start spend');
    await request
      .post(`/api/projects/${projectId}/board/phases`)
      .send({ epicId, name: 'Phase 1' })
      .expect(200);
    const sessionId = (await createSession({ agentId })).id as string;
    getStmts().updateSessionMode.run('scoping', sessionId);
    getDb()
      .prepare(
        `INSERT INTO model_spend_turns
           (turn_id, project_id, session_id, agent_id, engine, cost_usd)
         VALUES (?, ?, ?, ?, 'claude-code', 2)`,
      )
      .run(`turn-${sessionId}`, projectId, sessionId, agentId);
    const start = () =>
      request
        .post(`/api/projects/${projectId}/board/epics/${epicId}/session-planning`)
        .send({ sessionId, planning: false });

    startup.fail = true;
    await start().expect(400);
    expect(epicSpend(getDb(), epicId).total_usd).toBe(0);

    startup.fail = false;
    await start().expect(200);
    expect(epicSpend(getDb(), epicId).total_usd).toBe(2);
  });

  it("turning an epic on adopts the operator's own Epic mode chat", async () => {
    const { projectId } = await projectWithDev();
    const { epicId, sessionId } = await scopedEpic(projectId, 'Own planning chat');

    await request
      .put(`/api/projects/${projectId}/board/epics/${epicId}`)
      .send({ autonomous: 1 })
      .expect(200);

    expect(epicRow(epicId).manager_session_id).toBe(sessionId);
    expect(sessionRow(sessionId)).toMatchObject({ session_mode: 'scoping', epic_planning: 0 });
    expect(orchestrateSessions(epicId)).toEqual([]);
  });

  it("starting an epic or phase never adopts another member's Epic mode chat", async () => {
    const { projectId, agentId } = await projectWithDev();
    const { epicId, sessionId, phaseId } = await scopedEpic(projectId, 'Shared epic');
    getDb()
      .prepare('UPDATE sessions SET owner_user_id = ? WHERE id = ?')
      .run('other-user', sessionId);
    const before = sessionRow(sessionId);

    await request
      .put(`/api/projects/${projectId}/board/phases/${phaseId}`)
      .send({ autonomous: 1 })
      .expect(200);
    await request.post(`/api/projects/${projectId}/board/phases/${phaseId}/run`).expect(200);

    const managerId = expectStartedManager(epicId, agentId);
    expect(managerId).not.toBe(sessionId);
    expect(sessionRow(sessionId)).toEqual(before);
    expect(
      (
        getDb()
          .prepare('SELECT COUNT(*) AS n FROM sessions WHERE spawned_from_session_id = ?')
          .get(sessionId) as { n: number }
      ).n,
    ).toBe(0);

    await request
      .put(`/api/projects/${projectId}/board/epics/${epicId}`)
      .send({ autonomous: 1 })
      .expect(200);
    expect(epicRow(epicId).manager_session_id).toBe(managerId);
    expect(sessionRow(sessionId)).toEqual(before);
  });

  it('turning an epic on creates one manager and reuses it on the next start', async () => {
    const { projectId, agentId } = await projectWithDev();
    const epicId = await createEpic(projectId, 'Enable Epic');
    const put = (autonomous: number) =>
      request
        .put(`/api/projects/${projectId}/board/epics/${epicId}`)
        .send({ autonomous })
        .expect(200);

    await put(1);
    const managerId = expectStartedManager(epicId, agentId);
    expect(kickoff).toHaveBeenCalledTimes(1);

    await put(0);
    await put(1);
    expect(expectStartedManager(epicId, agentId)).toBe(managerId);
    expect(kickoff).toHaveBeenCalledTimes(2);
  });

  it('running a phase creates one manager and reuses it on the next run', async () => {
    const { projectId, agentId } = await projectWithDev();
    const epicId = await createEpic(projectId, 'Phase Epic');
    const phaseRes = await request
      .post(`/api/projects/${projectId}/board/phases`)
      .send({ epicId, name: 'Phase 1', description: '' })
      .expect(200);
    const phaseId = (phaseRes.body as { id: string }).id;
    await request
      .put(`/api/projects/${projectId}/board/phases/${phaseId}`)
      .send({ autonomous: 1 })
      .expect(200);

    await request.post(`/api/projects/${projectId}/board/phases/${phaseId}/run`).expect(200);
    const managerId = expectStartedManager(epicId, agentId);

    await request.post(`/api/projects/${projectId}/board/phases/${phaseId}/stop`).expect(200);
    await request.post(`/api/projects/${projectId}/board/phases/${phaseId}/run`).expect(200);
    expect(expectStartedManager(epicId, agentId)).toBe(managerId);
    expect(kickoff).toHaveBeenCalledTimes(2);
  });

  it('refuses to turn on an epic from another project through this project URL', async () => {
    const own = await projectWithDev();
    const foreign = await projectWithDev();
    const foreignEpic = await createEpic(foreign.projectId, 'Foreign Epic');
    const sessionsBefore = (
      getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }
    ).n;

    await request
      .put(`/api/projects/${own.projectId}/board/epics/${foreignEpic}`)
      .send({ autonomous: 1 })
      .expect(404);

    expect(epicRow(foreignEpic)).toMatchObject({ manager_session_id: null, autonomous: 0 });
    expect(orchestrateSessions(foreignEpic)).toHaveLength(0);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(
      sessionsBefore,
    );
    expect(kickoff).not.toHaveBeenCalled();
  });
});
