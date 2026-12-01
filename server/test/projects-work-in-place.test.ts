/**
 * Local desktop projects opened from a folder: sessions edit the folder in
 * place. The behavior is gated on `AGENT_HUB_MODE=local`, so a hosted Hub
 * keeps worktree sessions and refuses the setting.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type supertest from 'supertest';
import { getRequest, createProject } from './helpers.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
});

async function onboard(extra: Record<string, unknown> = {}) {
  const projId = `wip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const res = await request
    .post('/api/projects/onboard')
    .send({
      project: { id: projId, name: 'Notes', cwd: '/tmp', ...extra },
      agents: [{ id: `${projId}-dev`, name: 'Dev', engine: 'claude-code', systemPrompt: 'x' }],
    })
    .expect(201);
  return { projId, agentId: `${projId}-dev`, body: res.body as { workInPlace?: boolean } };
}

async function newSessionUseWorktree(agentId: string): Promise<number> {
  const res = await request.post(`/api/agents/${agentId}/sessions`).send({}).expect(200);
  return Number((res.body as { use_worktree: number }).use_worktree);
}

describe('work-in-place projects', () => {
  it('local mode: a project opened from a folder starts sessions without a worktree', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const { projId, agentId, body } = await onboard();
    expect(body.workInPlace).toBe(true);
    const read = await request.get(`/api/projects/${projId}`).expect(200);
    expect((read.body as { cwd: string }).cwd).toBe('/tmp');
    expect(await newSessionUseWorktree(agentId)).toBe(0);
  });

  it('local mode: the caller can still ask for worktree sessions', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const { agentId, body } = await onboard({ workInPlace: false });
    expect(body.workInPlace).toBe(false);
    expect(await newSessionUseWorktree(agentId)).toBe(1);
  });

  it('hosted Hub: onboarding ignores workInPlace and sessions keep a worktree', async () => {
    const { agentId, body } = await onboard({ workInPlace: true });
    expect(body.workInPlace).toBeUndefined();
    expect(await newSessionUseWorktree(agentId)).toBe(1);
  });

  it('hosted Hub: PATCH refuses to turn workInPlace on', async () => {
    const project = await createProject();
    const res = await request
      .patch(`/api/projects/${project.id as string}`)
      .send({ workInPlace: true })
      .expect(400);
    expect((res.body as { code: string }).code).toBe('work_in_place_requires_local_mode');
  });

  it('local mode: PATCH toggles workInPlace and null clears it', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const project = await createProject();
    const id = project.id as string;
    const on = await request.patch(`/api/projects/${id}`).send({ workInPlace: true }).expect(200);
    expect((on.body as { workInPlace?: boolean }).workInPlace).toBe(true);
    const off = await request.patch(`/api/projects/${id}`).send({ workInPlace: null }).expect(200);
    expect((off.body as { workInPlace?: boolean }).workInPlace).toBeUndefined();
    await request.patch(`/api/projects/${id}`).send({ workInPlace: 'yes' }).expect(400);
  });
});
