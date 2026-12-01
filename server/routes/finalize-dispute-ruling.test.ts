import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';

const owned = new Set<string>();
vi.mock('../session-ownership.js', () => ({
  userOwnsSession: (_req: unknown, sessionId: string) => owned.has(sessionId),
}));
const applyDisputeRuling = vi.fn();
vi.mock('../finalize/apply-dispute-ruling.js', () => ({ applyDisputeRuling }));

const { default: createRoutes } = await import('./finalize-dispute-ruling.js');

function app() {
  const deps = {
    stmts: {},
    broadcast: vi.fn(),
    findAgent: () => null,
    handleChat: vi.fn(),
  } as unknown as Parameters<typeof createRoutes>[0];
  const a = express();
  a.use(express.json());
  a.use(createRoutes(deps));
  return supertest(a);
}

const body = { runId: 'run-1', ruling: 'agent', note: 'n' };

beforeEach(() => {
  owned.clear();
  applyDisputeRuling.mockReset();
  applyDisputeRuling.mockResolvedValue({
    status: 200,
    body: { ok: true, ruling: 'agent', action: 'finalize_started', finalize_run_id: 'r2' },
  });
});

describe('POST /api/sessions/:sessionId/finalize/dispute-ruling', () => {
  it("refuses a caller claiming another user's manager session", async () => {
    owned.add('worker-1');
    const res = await app()
      .post('/api/sessions/worker-1/finalize/dispute-ruling')
      .set('X-Agent-Hub-Session-Id', 'someone-elses-manager')
      .send(body);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('not_session_owner');
    expect(applyDisputeRuling).not.toHaveBeenCalled();
  });

  it('passes an owned manager session through as the caller', async () => {
    owned.add('manager-1');
    const res = await app()
      .post('/api/sessions/worker-1/finalize/dispute-ruling')
      .set('X-Agent-Hub-Session-Id', 'manager-1')
      .send(body);
    expect(res.status).toBe(200);
    expect(applyDisputeRuling.mock.calls[0][1]).toMatchObject({
      sessionId: 'worker-1',
      callerSessionId: 'manager-1',
      ruling: 'agent',
    });
  });

  it('requires a person without a calling session to own the worker', async () => {
    const res = await app().post('/api/sessions/worker-1/finalize/dispute-ruling').send(body);
    expect(res.status).toBe(404);
    expect(applyDisputeRuling).not.toHaveBeenCalled();
  });
});
