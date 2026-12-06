import type supertest from 'supertest';
import { getRequest, createProject, createAgent, createSession, createCard } from './helpers.js';

let request: supertest.Agent;
let projectId: string;

beforeAll(async () => {
  request = await getRequest();
  const project = await createProject();
  projectId = project.id as string;
});

describe('Epic PR base-branch (integration branch default)', () => {
  it('persists pr_base_branch on POST /board/epics', async () => {
    const res = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .send({
        name: 'Epic A',
        description: '',
        color: '#6366F1',
        prBaseBranch: 'feature/epic-line',
      })
      .expect(200);
    expect((res.body as { pr_base_branch: unknown }).pr_base_branch).toBe('feature/epic-line');
  });

  it('updates pr_base_branch via PUT /board/epics/:id', async () => {
    const create = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .send({ name: 'Epic B', description: '', color: '#6366F1' })
      .expect(200);
    const id = (create.body as { id: string }).id;
    const res = await request
      .put(`/api/projects/${projectId}/board/epics/${id}`)
      .send({
        name: 'Epic B',
        description: '',
        color: '#6366F1',
        autonomous: 0,
        autonomousInterval: 5,
        autonomousMaxConcurrent: 2,
        prBaseBranch: 'feature/updated',
      })
      .expect(200);
    expect((res.body as { pr_base_branch: unknown }).pr_base_branch).toBe('feature/updated');
  });

  it('rejects invalid pr_base_branch on epic PUT', async () => {
    const create = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .send({ name: 'Epic C', description: '', color: '#6366F1' })
      .expect(200);
    const id = (create.body as { id: string }).id;
    const res = await request
      .put(`/api/projects/${projectId}/board/epics/${id}`)
      .send({
        name: 'Epic C',
        autonomous: 0,
        autonomousInterval: 5,
        autonomousMaxConcurrent: 2,
        prBaseBranch: 'bad branch',
      })
      .expect(400);
    expect((res.body as { error: string }).error).toMatch(/Invalid pr_base_branch/);
  });

  it('keeps running workers on the old base when the epic target changes', async () => {
    const create = await request
      .post(`/api/projects/${projectId}/board/epics`)
      .send({ name: 'Epic D', description: '', color: '#6366F1', prBaseBranch: 'feature/old' })
      .expect(200);
    const epicId = (create.body as { id: string }).id;
    const board = await request.get(`/api/projects/${projectId}/board`).expect(200);
    const columns = (board.body as { columns: Array<{ id: string; name: string }> }).columns;
    const inProgress = columns.find((c) => c.name === 'In Progress')!.id;
    const agent = await createAgent({ projectId });
    const running = await createSession({ agentId: agent.id as string });
    const later = await createSession({ agentId: agent.id as string });
    await createCard(projectId, {
      epicId,
      sessionId: running.id as string,
      columnId: inProgress,
    });

    await request
      .put(`/api/projects/${projectId}/board/epics/${epicId}`)
      .send({ prBaseBranch: 'feature/new' })
      .expect(200);

    const { getDb } = await import('../db.js');
    const base = (id: unknown) =>
      (
        getDb().prepare('SELECT pr_base_branch FROM sessions WHERE id = ?').get(id) as {
          pr_base_branch: string | null;
        }
      ).pr_base_branch;
    expect(base(running.id)).toBe('feature/old');
    // A session that is not one of the epic's running workers is untouched.
    expect(base(later.id)).toBeNull();
  });
});
