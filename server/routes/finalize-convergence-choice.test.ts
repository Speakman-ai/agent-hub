import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import type { AuthenticatedRequest } from '../auth.js';

const owned = new Set<string>();
vi.mock('../session-ownership.js', () => ({
  userOwnsSession: (_req: unknown, sessionId: string) => owned.has(sessionId),
}));
const applyConvergenceChoice = vi.fn();
vi.mock('../finalize/convergence-choice.js', () => ({
  applyConvergenceChoice,
  CONVERGENCE_CHOICES: ['ship', 'keep_fixing'],
}));

const { default: createRoutes } = await import('./finalize-convergence-choice.js');

function post(
  body: unknown,
  headers: Record<string, string> = {},
  auth: Partial<AuthenticatedRequest> = {},
) {
  const deps = { stmts: {}, broadcast: vi.fn(), findAgent: () => null, handleChat: vi.fn() };
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, auth);
    next();
  });
  a.use(createRoutes(deps as unknown as Parameters<typeof createRoutes>[0]));
  return supertest(a)
    .post('/api/sessions/s1/finalize/convergence-choice')
    .set(headers)
    .send(body as object);
}

beforeEach(() => {
  owned.clear();
  applyConvergenceChoice.mockReset();
  applyConvergenceChoice.mockResolvedValue({ status: 200, body: { ok: true } });
});

describe('POST /api/sessions/:sessionId/finalize/convergence-choice', () => {
  it('applies the owner’s choice', async () => {
    owned.add('s1');
    expect((await post({ runId: 'r1', choice: 'ship' })).status).toBe(200);
    expect(applyConvergenceChoice.mock.calls[0]![1]).toMatchObject({
      sessionId: 's1',
      runId: 'r1',
      choice: 'ship',
    });
  });

  it.each([
    ['a spawn key', { authUserId: 'u1', authViaAgentKey: true, authSpawnSessionId: 's1' }, {}],
    ['a recovery key', { authUserId: 'u1', authViaAgentKey: true }, {}],
    ['the global API key', { authViaApiKey: true }, {}],
    ['any key where auth is open', { authOpenAccess: true }, { 'x-api-key': 'k' }],
  ])('refuses %s sent without the session header', async (_name, auth, headers) => {
    owned.add('s1');
    const res = await post({ runId: 'r1', choice: 'ship' }, headers, auth);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('person_required');
    expect(applyConvergenceChoice).not.toHaveBeenCalled();
  });

  it('accepts a signed-in person, and the window where auth is open', async () => {
    owned.add('s1');
    const body = { runId: 'r1', choice: 'ship' };
    expect((await post(body, {}, { authUserId: 'u1' })).status).toBe(200);
    expect((await post(body, {}, { authOpenAccess: true })).status).toBe(200);
  });

  it('refuses an agent session, a stranger and an unknown choice', async () => {
    expect((await post({ runId: 'r1', choice: 'ship' })).status).toBe(404);
    owned.add('s1');
    const agent = await post({ runId: 'r1', choice: 'ship' }, { 'X-Agent-Hub-Session-Id': 's1' });
    expect(agent.status).toBe(403);
    expect((await post({ runId: 'r1', choice: 'merge' })).status).toBe(400);
    expect(applyConvergenceChoice).not.toHaveBeenCalled();
  });
});
