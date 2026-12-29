import { randomUUID } from 'crypto';
import type supertest from 'supertest';
import { getRequest } from './test/helpers.js';
import config from './config.js';
import { ensureQaAgents, findProject, saveProjects } from './project-model.js';
import { qaAgentId } from './qa-agent-prompt.js';
import { getStmts } from './db.js';
import type { SessionRow } from './types.js';

let request: supertest.Agent;
let originalApiKey: string | null;
const createdProjectIds: string[] = [];
let seq = 0;

function uniqueId(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now()}-${seq}`;
}

async function onboardProject(projId: string): Promise<void> {
  const res = await request.post('/api/projects/onboard').send({
    project: { id: projId, name: 'QA Seed', cwd: '/tmp' },
    agents: [
      {
        id: `${projId}-dev`,
        name: 'Dev',
        role: 'dev',
        engine: 'claude-code',
        systemPrompt: 'You are the dev agent.',
      },
    ],
  });
  expect(res.status).toBe(201);
  createdProjectIds.push(projId);
}

beforeAll(async () => {
  request = await getRequest();
  originalApiKey = config.apiKey;
  config.apiKey = null;
}, 60_000);

afterAll(async () => {
  for (const id of createdProjectIds) {
    await request.delete(`/api/projects/${id}`).catch(() => {});
  }
  config.apiKey = originalApiKey;
});

describe('QA agent seeding at project creation', () => {
  it('onboard seeds one QA agent with a QA system prompt', async () => {
    const projId = uniqueId('qa-onboard');
    await onboardProject(projId);

    const qa = findProject(projId)!.agents.filter((a) => a.role === 'qa');
    expect(qa).toHaveLength(1);
    expect(qa[0].id).toBe(qaAgentId(projId));
    expect(qa[0].isDev).toBe(false);
    expect(qa[0].systemPrompt).toMatch(/QA agent/);
    expect(qa[0].systemPrompt).toMatch(/read-only on code/);
  });

  it('workflow project creation seeds a QA agent', async () => {
    const projId = uniqueId('qa-workflow');
    const res = await request
      .post('/api/projects')
      .send({ id: projId, name: 'QA Workflow', mode: 'workflow' });
    expect(res.status).toBe(201);
    createdProjectIds.push(projId);

    const roles = findProject(projId)!.agents.map((a) => a.role);
    expect(roles.filter((r) => r === 'qa')).toHaveLength(1);
  });
});

describe('ensureQaAgents', () => {
  it('is idempotent and does not add a second QA agent', async () => {
    const projId = uniqueId('qa-idem');
    await onboardProject(projId);

    expect(ensureQaAgents(projId)).toBe(false);
    expect(ensureQaAgents()).toBe(false);
    expect(findProject(projId)!.agents.filter((a) => a.role === 'qa')).toHaveLength(1);
  });

  it('with a projectId only seeds that project', async () => {
    const a = uniqueId('qa-scope-a');
    const b = uniqueId('qa-scope-b');
    await onboardProject(a);
    await onboardProject(b);
    for (const id of [a, b]) {
      const p = findProject(id)!;
      p.agents = p.agents.filter((ag) => ag.role !== 'qa');
    }
    saveProjects();

    expect(ensureQaAgents(a)).toBe(true);
    expect(findProject(a)!.agents.some((ag) => ag.role === 'qa')).toBe(true);
    expect(findProject(b)!.agents.some((ag) => ag.role === 'qa')).toBe(false);
  });

  it('skips projects with no agents', async () => {
    const projId = uniqueId('qa-empty');
    const res = await request
      .post('/api/projects')
      .send({ id: projId, name: 'Empty', cwd: '/tmp' });
    expect(res.status).toBe(201);
    createdProjectIds.push(projId);

    ensureQaAgents(projId);
    expect(findProject(projId)!.agents).toHaveLength(0);
  });
});

describe('QA agent sessions', () => {
  /** An authoring session from when people wrote plans with the QA agent. */
  function oldSession(projId: string): string {
    const id = randomUUID();
    const s = getStmts();
    s.createSession.run(id, qaAgentId(projId), '[QA plan] Old', 'claude-code', 'sonnet', 0, 0, 1);
    s.updateSessionMode.run('qa', id);
    s.addMessage.run(
      ...([randomUUID(), id, 'user', 'Draft cases with me'] as const),
      ...([null, null, null, null, null, null, null] as const),
    );
    return id;
  }

  it('cannot be started by a person, on any route that takes an agent', async () => {
    const projId = uniqueId('qa-session');
    await onboardProject(projId);
    const agentId = qaAgentId(projId);
    const from = oldSession(projId);
    const count = () => (getStmts().getSessions.all(agentId) as unknown[]).length;
    const before = count();
    const calls: Array<[string, object]> = [
      [`/api/agents/${agentId}/sessions`, {}],
      [`/api/agents/${agentId}/sessions`, { session_mode: 'qa', seedMessage: 'Write a plan' }],
      ['/api/tasks', { agentId, prompt: 'Write a plan' }],
      [`/api/sessions/${from}/forward`, { targetAgentId: agentId }],
      [`/api/sessions/${from}/follow-up`, {}],
      [`/api/sessions/${from}/agents`, { agentId }],
      [`/api/sessions/${from}/sidebar`, { content: 'Draft a QA plan' }],
      [`/api/sessions/${from}/pollers`, { pollerId: 'x', task: 'Draft', intervalMinutes: 5 }],
    ];
    for (const [url, body] of calls) {
      const res = await request.post(url).send(body);
      expect([url, res.status, res.body.code]).toEqual([url, 403, 'qa_agent_no_chat']);
    }
    expect(count()).toBe(before);
    expect(getStmts().getLiveSidebarSessions.all(from)).toEqual([]);
  });

  it('from before still open, and stay in qa mode', async () => {
    const projId = uniqueId('qa-old');
    await onboardProject(projId);
    const id = oldSession(projId);

    const listed = await request.get(`/api/agents/${qaAgentId(projId)}/sessions`);
    expect(JSON.stringify(listed.body)).toContain(id);
    const messages = await request.get(`/api/sessions/${id}/messages`);
    expect(messages.status).toBe(200);
    expect(JSON.stringify(messages.body)).toContain('Draft cases with me');

    const put = await request.put(`/api/sessions/${id}/mode`).send({ mode: 'chat' });
    expect(put.status).toBe(400);
    expect(put.body.error).toBe('qa_agent_requires_qa_mode');
    const patch = await request.patch(`/api/sessions/${id}`).send({ session_mode: 'chat' });
    expect(patch.status).toBe(400);
    expect(patch.body.error).toBe('qa_agent_requires_qa_mode');
  });

  it('refuses qa mode on a dev agent session', async () => {
    const projId = uniqueId('qa-devmode');
    await onboardProject(projId);

    const create = await request
      .post(`/api/agents/${projId}-dev/sessions`)
      .send({ session_mode: 'qa' });
    expect(create.status).toBe(400);
    expect(create.body.error).toBe('qa_mode_requires_qa_agent');
  });
});
