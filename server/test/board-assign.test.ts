import { describe, it, expect, beforeAll, beforeEach, onTestFinished, vi } from 'vitest';

// The harness has no acting user, so the assign route's engine-credential
// pre-check would 409 every request. Tests that cover that check stub it back.
vi.mock('../per-user-cli-spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../per-user-cli-spawn.js')>();
  return { ...actual, assertEngineCredsOrThrow: vi.fn() };
});
import type supertest from 'supertest';

/** Hoisted so `vi.mock` factory can attach a stable spy before `../index.js` loads. */
const mockGetDevHubApiKey = vi.hoisted(() =>
  vi.fn(async (): Promise<string | null> => 'ahub_board_assign_fixture'),
);

vi.mock('../secrets.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../secrets.js')>();
  return {
    ...actual,
    getDevHubApiKey: mockGetDevHubApiKey,
  };
});

import { getRequest, createProject, createAgent, createCard } from './helpers.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

beforeEach(() => {
  mockGetDevHubApiKey.mockClear();
  mockGetDevHubApiKey.mockImplementation(async () => 'ahub_board_assign_fixture');
});

describe('POST /api/projects/:projectId/board/cards/:cardId/assign', () => {
  it('assigns a regular agent with standard prompt', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const agentId = agent.id as string;
    const card = await createCard(projectId, {
      title: 'Build auth module',
      description: 'Implement JWT auth',
    });
    const cardId = card.id as string;

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${cardId}/assign`)
      .send({ agentId })
      .expect(200);

    expect(res.body.sessionId).toBeDefined();
    expect(res.body.card.assignee).toBe(agent.name);
    expect(res.body.card.session_id).toBe(res.body.sessionId);
    expect((res.body.card as { assign_model?: string | null }).assign_model).toBeNull();
  });

  it('accepts optional model override on assign and persists it on the card + session', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({
      projectId,
      model: 'claude-opus-5-5',
    });
    const agentId = agent.id as string;
    const card = await createCard(projectId, { title: 'Model override card' });
    const cardId = card.id as string;
    const override = 'claude-sonnet-5-5';

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${cardId}/assign`)
      .send({ agentId, model: override })
      .expect(200);

    expect((res.body.card as { assign_model: string | null }).assign_model).toBe(override);
    const sessionRes = await request.get(`/api/sessions/${res.body.sessionId}`).expect(200);
    expect(sessionRes.body.model).toBe(override);
  });

  it('falls back to agent model when assign body omits model', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const fixed = 'claude-opus-5-5';
    const agent = await createAgent({ projectId, model: fixed });
    const card = await createCard(projectId, { title: 'Default model card' });

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id })
      .expect(200);

    expect((res.body.card as { assign_model?: string | null }).assign_model).toBeNull();
    const sessionRes = await request.get(`/api/sessions/${res.body.sessionId}`).expect(200);
    expect(sessionRes.body.model).toBe(fixed);
  });

  it('returns 404 for missing card', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });

    await request
      .post(`/api/projects/${projectId}/board/cards/nonexistent/assign`)
      .send({ agentId: agent.id })
      .expect(404);
  });

  it('returns 400 when agentId is missing', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const card = await createCard(projectId);

    await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({})
      .expect(400);
  });

  it('returns 404 for unknown agent', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const card = await createCard(projectId);

    await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: 'ghost-agent' })
      .expect(404);
  });

  it('returns 400 when model override is not valid for the agent engine', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId, { title: 'Bad model card' });

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id, model: 'gpt-5.3-codex-high' })
      .expect(400);

    expect((res.body as { error?: string }).error).toContain('not valid for engine');
  });

  it('accepts an engine override + model from the override engine and persists both', async () => {
    // A claude-code agent + an engine override to codex-cli with a codex
    // model. The spawned session must use the override engine + model, NOT
    // the agent's shared engine. This is the core path for the Kanban
    // engine + model dropdown introduced for card dfbc6a6c.
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId, engine: 'claude-code' });
    const card = await createCard(projectId, { title: 'Cross-engine card' });

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id, engine: 'codex-cli', model: 'gpt-6-sol' })
      .expect(200);

    const cardOut = res.body.card as { assign_model: string | null; assign_engine: string | null };
    expect(cardOut.assign_engine).toBe('codex-cli');
    expect(cardOut.assign_model).toBe('gpt-6-sol');
    const sessionRes = await request.get(`/api/sessions/${res.body.sessionId}`).expect(200);
    expect(sessionRes.body.engine).toBe('codex-cli');
    expect(sessionRes.body.model).toBe('gpt-6-sol');
  });

  it('returns 400 for an unknown engine override', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId, { title: 'Bad engine card' });

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id, engine: 'not-a-real-engine' })
      .expect(400);

    expect((res.body as { error?: string }).error).toContain('Invalid engine');
  });

  it('rejects a model that is not valid for the override engine', async () => {
    // Engine override = codex-cli, but model is a claude-code id. The
    // engine-keyed validator must reject — otherwise the spawn would start
    // codex-cli with a non-existent model id and stall.
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId, engine: 'claude-code' });
    const card = await createCard(projectId, { title: 'Mismatched model card' });

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id, engine: 'codex-cli', model: 'claude-opus-5-5' })
      .expect(400);

    expect((res.body as { error?: string }).error).toContain('not valid for engine');
  });

  it('calls getDevHubApiKey when card has cross-hub:dev label (manual assign)', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId, {
      title: 'Cross-hub task',
      labels: 'cross-hub:dev,infra',
    });

    await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id })
      .expect(200);

    expect(mockGetDevHubApiKey).toHaveBeenCalledTimes(1);
  });

  it('calls getDevHubApiKey when card has a configured project label (manual assign)', async () => {
    vi.stubEnv('AGENT_HUB_CROSS_HUB_LABELS', 'acme-tracker');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId, {
      title: 'Tracker task',
      labels: 'acme-tracker',
    });

    await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id })
      .expect(200);

    expect(mockGetDevHubApiKey).toHaveBeenCalledTimes(1);
  });

  it('does not call getDevHubApiKey when card lacks opt-in labels', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId, {
      title: 'Plain task',
      labels: 'infra,backend',
    });

    await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id })
      .expect(200);

    expect(mockGetDevHubApiKey).not.toHaveBeenCalled();
  });
});

describe('POST /assign — per-card auto-merge override + assignment comment', () => {
  it('autoMerge:true → session runs "merge" and the card stores auto_merge=1', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId, { title: 'Auto-merge on' });

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id, autoMerge: true })
      .expect(200);

    expect((res.body.card as { auto_merge?: number | null }).auto_merge).toBe(1);
    const sessionRes = await request.get(`/api/sessions/${res.body.sessionId}`).expect(200);
    expect(sessionRes.body.finalize_automation).toBe('merge');
  });

  it('autoMerge:false → session runs "push" and the card stores auto_merge=0', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId, { title: 'Auto-merge off' });

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id, autoMerge: false })
      .expect(200);

    expect((res.body.card as { auto_merge?: number | null }).auto_merge).toBe(0);
    const sessionRes = await request.get(`/api/sessions/${res.body.sessionId}`).expect(200);
    expect(sessionRes.body.finalize_automation).toBe('push');
  });

  it('no override → falls back to the project default (push) and leaves auto_merge null', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId, { title: 'No override' });

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id })
      .expect(200);

    expect((res.body.card as { auto_merge?: number | null }).auto_merge ?? null).toBeNull();
    const sessionRes = await request.get(`/api/sessions/${res.body.sessionId}`).expect(200);
    expect(sessionRes.body.finalize_automation).toBe('push');
  });

  it('carries over a previously-stored card auto_merge=1 when the assign body omits the flag', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId, { title: 'Carry-over' });

    // First assign stamps auto_merge=1 on the card.
    await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id, autoMerge: true })
      .expect(200);
    // Re-assign with no flag → should fall back to the stored preference.
    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id })
      .expect(200);

    expect((res.body.card as { auto_merge?: number | null }).auto_merge).toBe(1);
    const sessionRes = await request.get(`/api/sessions/${res.body.sessionId}`).expect(200);
    expect(sessionRes.body.finalize_automation).toBe('merge');
  });

  it('records an assignment comment on the card', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId, { title: 'Commented assign' });

    await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id, comment: 'Focus on the mobile layout first.' })
      .expect(200);

    const comments = await request
      .get(`/api/projects/${projectId}/board/cards/${card.id}/comments`)
      .expect(200);
    const bodies = (comments.body as Array<{ content: string }>).map((c) => c.content);
    expect(bodies).toContain('Focus on the mobile layout first.');
  });

  it('rejects an over-long comment (> 4000 chars) with 400 and does not assign', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId, { title: 'Oversized comment' });

    await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id, comment: 'x'.repeat(4001) })
      .expect(400);

    // No session spawned, card untouched.
    const after = await request.get(`/api/projects/${projectId}/board`).expect(200);
    const onBoard = (after.body.cards as Array<{ id: string; session_id: string | null }>).find(
      (c) => c.id === card.id,
    );
    expect(onBoard?.session_id ?? null).toBeNull();
  });
});

describe('POST /api/projects/:projectId/board/cards/:cardId/unassign', () => {
  it('clears assignee and session_id after a prior /assign', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const agentId = agent.id as string;
    const card = await createCard(projectId, {
      title: 'Round-trip assign then unassign',
    });
    const cardId = card.id as string;

    // Assign → card should now have an assignee and a session_id.
    const assignRes = await request
      .post(`/api/projects/${projectId}/board/cards/${cardId}/assign`)
      .send({ agentId })
      .expect(200);
    expect(assignRes.body.card.assignee).toBe(agent.name);
    expect(assignRes.body.card.session_id).toBe(assignRes.body.sessionId);

    // Unassign → both assignee and session_id are null, other fields preserved.
    const unassignRes = await request
      .post(`/api/projects/${projectId}/board/cards/${cardId}/unassign`)
      .send({})
      .expect(200);
    expect(unassignRes.body.assignee).toBeNull();
    expect(unassignRes.body.session_id).toBeNull();
    expect((unassignRes.body as { assign_model?: string | null }).assign_model).toBeNull();
    expect(unassignRes.body.title).toBe('Round-trip assign then unassign');
  });

  it('clears assign_model after assign used a model override', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const card = await createCard(projectId);
    const override = 'claude-sonnet-5-5';

    const assignRes = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/assign`)
      .send({ agentId: agent.id, model: override })
      .expect(200);
    expect((assignRes.body.card as { assign_model: string }).assign_model).toBe(override);

    const unassignRes = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/unassign`)
      .send({})
      .expect(200);
    expect((unassignRes.body as { assign_model?: string | null }).assign_model).toBeNull();
  });

  it('is a no-op-safe when called on an already-unassigned card', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const card = await createCard(projectId);

    const res = await request
      .post(`/api/projects/${projectId}/board/cards/${card.id}/unassign`)
      .send({})
      .expect(200);
    expect(res.body.assignee).toBeNull();
    expect(res.body.session_id).toBeNull();
  });

  it('returns 404 for missing card', async () => {
    const project = await createProject();
    const projectId = project.id as string;

    await request
      .post(`/api/projects/${projectId}/board/cards/nonexistent/unassign`)
      .send({})
      .expect(404);
  });
});

// Spawn env — AGENT_HUB_URL / resolveAgentHubApiBaseForSpawn + PROJECT_ID injection
// Verified via config.test.ts plus source: chat.ts sets base.AGENT_HUB_URL from
// resolveAgentHubApiBaseForSpawn(config) and base.PROJECT_ID before `return base`
// in the spawn env builder.

describe('POST /assign on a card that already shipped', () => {
  it('refuses a card sitting in Done unless reopen is set', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const agent = await createAgent({ projectId });
    const boardRes = await request.get(`/api/projects/${projectId}/board`).expect(200);
    const columns = boardRes.body.columns as Array<{ id: string; name: string }>;
    const done = columns.find((c) => c.name === 'Done');
    expect(done).toBeDefined();
    const card = await createCard(projectId, { title: 'Already shipped', columnId: done!.id });
    const cardId = card.id as string;

    const refused = await request
      .post(`/api/projects/${projectId}/board/cards/${cardId}/assign`)
      .send({ agentId: agent.id })
      .expect(409);
    expect(refused.body.error).toBe('card_already_done');

    // Nothing moved and no session was linked.
    const cardsRes = await request.get(`/api/projects/${projectId}/board/cards`).expect(200);
    const after = (
      cardsRes.body as Array<{ id: string; column_id: string; session_id: string | null }>
    ).find((c) => c.id === cardId);
    expect(after?.column_id).toBe(done!.id);
    expect(after?.session_id).toBeFalsy();

    const reopened = await request
      .post(`/api/projects/${projectId}/board/cards/${cardId}/assign`)
      .send({ agentId: agent.id, reopen: true })
      .expect(200);
    expect(reopened.body.card.session_id).toBe(reopened.body.sessionId);
    expect(reopened.body.card.column_id).not.toBe(done!.id);
  });
});
