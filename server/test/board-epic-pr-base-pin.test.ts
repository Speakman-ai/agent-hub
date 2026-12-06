import type supertest from 'supertest';
import { getRequest, createProject, createAgent, createSession, createCard } from './helpers.js';

// The default branch lookup is the one await in the epic update; tests hold
// it open or make it fail.
const resolveDefaultBranch = vi.hoisted(() => vi.fn<(cwd: string) => Promise<string | null>>());
vi.mock('../git-default-branch.js', async (orig) => ({
  ...(await orig<typeof import('../git-default-branch.js')>()),
  resolveDefaultBranch,
}));

let request: supertest.Agent;
let projectId: string;

beforeAll(async () => {
  request = await getRequest();
  projectId = (await createProject()).id as string;
});

beforeEach(() => {
  resolveDefaultBranch.mockReset();
});

async function epicWithRunningWorker(name: string) {
  const create = await request
    .post(`/api/projects/${projectId}/board/epics`)
    .send({ name, description: '', color: '#6366F1' })
    .expect(200);
  const epicId = (create.body as { id: string }).id;
  const board = await request.get(`/api/projects/${projectId}/board`).expect(200);
  const columns = (board.body as { columns: Array<{ id: string; name: string }> }).columns;
  const inProgress = columns.find((c) => c.name === 'In Progress')!.id;
  const agent = await createAgent({ projectId });
  const worker = await createSession({ agentId: agent.id as string });
  await createCard(projectId, { epicId, sessionId: worker.id as string, columnId: inProgress });
  return { epicId, workerId: worker.id as string };
}

async function sessionBase(id: string): Promise<string | null> {
  const { getDb } = await import('../db.js');
  return (
    getDb().prepare('SELECT pr_base_branch FROM sessions WHERE id = ?').get(id) as {
      pr_base_branch: string | null;
    }
  ).pr_base_branch;
}

async function epicRow(epicId: string) {
  const { getDb } = await import('../db.js');
  return getDb().prepare('SELECT * FROM kanban_epics WHERE id = ?').get(epicId) as {
    name: string;
    pr_base_branch: string | null;
  };
}

describe('epic target change with running workers on the default branch', () => {
  it('pins the resolved default branch on the running worker', async () => {
    resolveDefaultBranch.mockResolvedValue('main');
    const { epicId, workerId } = await epicWithRunningWorker('Pin default');
    await request
      .put(`/api/projects/${projectId}/board/epics/${epicId}`)
      .send({ prBaseBranch: 'feature/new' })
      .expect(200);
    expect(await sessionBase(workerId)).toBe('main');
    expect((await epicRow(epicId)).pr_base_branch).toBe('feature/new');
  });

  it('refuses the change when the default branch cannot be read', async () => {
    resolveDefaultBranch.mockResolvedValue(null);
    const { epicId, workerId } = await epicWithRunningWorker('Unresolved default');
    const res = await request
      .put(`/api/projects/${projectId}/board/epics/${epicId}`)
      .send({ prBaseBranch: 'feature/new' })
      .expect(409);
    expect((res.body as { error: string }).error).toMatch(/default branch/);
    expect((await epicRow(epicId)).pr_base_branch).toBeNull();
    expect(await sessionBase(workerId)).toBeNull();
  });

  it('keeps an update that lands while the default branch is being read', async () => {
    let release!: (v: string) => void;
    resolveDefaultBranch.mockImplementation(() => new Promise<string>((r) => (release = r)));
    const { epicId, workerId } = await epicWithRunningWorker('Before rename');
    const slow = request
      .put(`/api/projects/${projectId}/board/epics/${epicId}`)
      .send({ prBaseBranch: 'feature/new' })
      .then((r) => r);
    await vi.waitFor(() => expect(resolveDefaultBranch).toHaveBeenCalled());
    await request
      .put(`/api/projects/${projectId}/board/epics/${epicId}`)
      .send({ name: 'After rename' })
      .expect(200);
    release('main');
    expect((await slow).status).toBe(200);
    const row = await epicRow(epicId);
    expect(row.name).toBe('After rename');
    expect(row.pr_base_branch).toBe('feature/new');
    expect(await sessionBase(workerId)).toBe('main');
  });
});
