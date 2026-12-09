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

  it('local mode: a person toggles askBeforeCommands; an agent can turn it on but not off', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const project = await createProject();
    const id = project.id as string;
    const on = await request
      .patch(`/api/projects/${id}`)
      .set('X-Agent-Hub-Session-Id', 'sess-1')
      .send({ askBeforeCommands: true })
      .expect(200);
    expect((on.body as { askBeforeCommands?: boolean }).askBeforeCommands).toBe(true);
    for (const value of [false, null]) {
      const viaWrapper = await request
        .patch(`/api/projects/${id}`)
        .set('X-Agent-Hub-Session-Id', 'sess-1')
        .send({ askBeforeCommands: value })
        .expect(403);
      expect((viaWrapper.body as { code: string }).code).toBe(
        'ask_before_commands_requires_person',
      );
      await request
        .patch(`/api/projects/${id}`)
        .set('x-api-key', 'anything')
        .send({ askBeforeCommands: value })
        .expect(403);
    }
    const still = await request.get(`/api/projects/${id}`).expect(200);
    expect((still.body as { askBeforeCommands?: boolean }).askBeforeCommands).toBe(true);
    const off = await request
      .patch(`/api/projects/${id}`)
      .send({ askBeforeCommands: false })
      .expect(200);
    expect((off.body as { askBeforeCommands?: boolean }).askBeforeCommands).toBe(false);
    await request.patch(`/api/projects/${id}`).send({ askBeforeCommands: 'yes' }).expect(400);
  });

  it('hosted Hub: PATCH refuses to turn askBeforeCommands on', async () => {
    const project = await createProject();
    const res = await request
      .patch(`/api/projects/${project.id as string}`)
      .send({ askBeforeCommands: true })
      .expect(400);
    expect((res.body as { code: string }).code).toBe('ask_before_commands_requires_local_mode');
  });

  it('hosted Hub: PATCH refuses to turn syncDefaultBranch on', async () => {
    const project = await createProject();
    const res = await request
      .patch(`/api/projects/${project.id as string}`)
      .send({ syncDefaultBranch: true })
      .expect(400);
    expect((res.body as { code: string }).code).toBe('sync_default_branch_requires_local_mode');
  });

  it('local mode: PATCH turns syncDefaultBranch on and off', async () => {
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    const { projId } = await onboard();
    const on = await request
      .patch(`/api/projects/${projId}`)
      .send({ syncDefaultBranch: true })
      .expect(200);
    expect((on.body as { syncDefaultBranch?: boolean }).syncDefaultBranch).toBe(true);
    await request.patch(`/api/projects/${projId}`).send({ syncDefaultBranch: 'yes' }).expect(400);
    const off = await request
      .patch(`/api/projects/${projId}`)
      .send({ syncDefaultBranch: false })
      .expect(200);
    expect((off.body as { syncDefaultBranch?: boolean }).syncDefaultBranch).toBeUndefined();
    const state = await request.get(`/api/projects/${projId}/default-branch-sync`).expect(200);
    expect(state.body).toEqual({ enabled: false, available: false, last: null });
    await request.post(`/api/projects/${projId}/default-branch-sync`).expect(409);
  });
});
