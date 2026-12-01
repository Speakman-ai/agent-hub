/**
 * Tests for `PUT /api/sessions/:sessionId/linked-epic`.
 *
 * The linked epic drives scoping-mode prompt assembly, which loads the
 * epic/spec data straight from `sessions.linked_epic_id`. The endpoint must
 * therefore refuse to link an epic that belongs to a *different* project than
 * the session — otherwise a user could pull a foreign project's scoping
 * context into their own session.
 */
import type supertest from 'supertest';
import { getRequest, createProject, createAgent, createSession } from './helpers.js';

let request: supertest.Agent;

interface SessionBody {
  id: string;
  agent_id?: string;
  linked_epic_id?: string | null;
}

async function createEpic(projectId: string, name: string): Promise<string> {
  const res = await request
    .post(`/api/projects/${projectId}/board/epics`)
    .send({ name })
    .expect(200);
  return (res.body as { id: string }).id;
}

beforeAll(async () => {
  request = await getRequest();
});

describe('PUT /api/sessions/:sessionId/linked-epic', () => {
  it('links an epic from the session’s own project', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const session = (await createSession({
      agentId: agent.id as string,
    })) as unknown as SessionBody;
    const epicId = await createEpic(projectId, 'Own epic');

    const res = await request
      .put(`/api/sessions/${session.id}/linked-epic`)
      .send({ epicId })
      .expect(200);
    expect((res.body as SessionBody).linked_epic_id).toBe(epicId);
  });

  it('refuses to link an epic that belongs to a different project', async () => {
    const projectA = await createProject();
    const agent = await createAgent({ projectId: projectA.id as string });
    const session = (await createSession({
      agentId: agent.id as string,
    })) as unknown as SessionBody;

    // Epic created under a *different* project's board.
    const projectB = await createProject();
    const foreignEpic = await createEpic(projectB.id as string, 'Foreign epic');

    await request
      .put(`/api/sessions/${session.id}/linked-epic`)
      .send({ epicId: foreignEpic })
      .expect(404);

    // The session was not mutated.
    const detail = await request.get(`/api/sessions/${session.id}`).expect(200);
    expect((detail.body as SessionBody).linked_epic_id ?? null).toBeNull();
  });

  it('unlinks when epicId is null', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const session = (await createSession({
      agentId: agent.id as string,
    })) as unknown as SessionBody;
    const epicId = await createEpic(projectId, 'To unlink');

    await request.put(`/api/sessions/${session.id}/linked-epic`).send({ epicId }).expect(200);
    const cleared = await request
      .put(`/api/sessions/${session.id}/linked-epic`)
      .send({ epicId: null })
      .expect(200);
    expect((cleared.body as SessionBody).linked_epic_id ?? null).toBeNull();
  });
});

describe('POST /board/cards from a scoping session', () => {
  interface CardBody {
    id: string;
    epic_id: string | null;
    phase_id: string | null;
  }

  async function setup(mode: string) {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const session = (await createSession({
      agentId: agent.id as string,
    })) as unknown as SessionBody;
    await request.put(`/api/sessions/${session.id}/mode`).send({ mode }).expect(200);
    const epicId = await createEpic(projectId, 'Scoped epic');
    await request.put(`/api/sessions/${session.id}/linked-epic`).send({ epicId }).expect(200);
    const board = await request.get(`/api/projects/${projectId}/board`).expect(200);
    const columnId = (board.body as { columns: Array<{ id: string }> }).columns[0].id;
    return { projectId, sessionId: session.id, epicId, columnId };
  }

  it('files a ticket without epicId under the linked epic and a phase', async () => {
    const { projectId, sessionId, epicId, columnId } = await setup('scoping');
    const res = await request
      .post(`/api/projects/${projectId}/board/cards`)
      .set('X-Agent-Hub-Session-Id', sessionId)
      .send({ title: 'Scoped ticket', columnId, sessionId: null })
      .expect(200);
    const card = res.body as CardBody;
    expect(card.epic_id).toBe(epicId);
    expect(card.phase_id).toBeTruthy();
  });

  it('leaves cards from a non-scoping session unattached', async () => {
    const { projectId, sessionId, columnId } = await setup('chat');
    const res = await request
      .post(`/api/projects/${projectId}/board/cards`)
      .set('X-Agent-Hub-Session-Id', sessionId)
      .send({ title: 'Plain ticket', columnId, sessionId: null })
      .expect(200);
    expect((res.body as CardBody).epic_id ?? null).toBeNull();
  });
  it.each(['scoping', 'orchestrate'])(
    'keeps tickets a %s session files unlinked so each create makes a new card',
    async (mode) => {
      const { projectId, sessionId, epicId, columnId } = await setup(mode);
      const create = (title: string) =>
        request
          .post(`/api/projects/${projectId}/board/cards`)
          .set('X-Agent-Hub-Session-Id', sessionId)
          .send({ title, columnId, sessionId, epicId })
          .expect(200);
      const first = await create('First manager ticket');
      const second = await create('Second manager ticket');
      expect(second.headers['x-agent-hub-card-deduplicated']).toBeUndefined();
      const a = first.body as CardBody & { session_id: string | null };
      const b = second.body as CardBody & { session_id: string | null };
      expect(b.id).not.toBe(a.id);
      expect(a.session_id ?? null).toBeNull();
      expect(b.session_id ?? null).toBeNull();
      expect(a.epic_id).toBe(epicId);

      const detail = await request.get(`/api/sessions/${sessionId}`).expect(200);
      expect((detail.body as { name: string }).name).not.toBe('First manager ticket');
    },
  );

  it('still links a ticket a chat session files for itself', async () => {
    const { projectId, sessionId, columnId } = await setup('chat');
    const res = await request
      .post(`/api/projects/${projectId}/board/cards`)
      .set('X-Agent-Hub-Session-Id', sessionId)
      .send({ title: 'My own ticket', columnId, sessionId })
      .expect(200);
    expect((res.body as { session_id: string | null }).session_id).toBe(sessionId);
  });
});
