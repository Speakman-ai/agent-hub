import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';

const owned = new Set<string>();
vi.mock('../session-ownership.js', () => ({
  userOwnsSession: (_req: unknown, sessionId: string) => owned.has(sessionId),
}));
const sendEpicManagerMessage = vi.fn();
vi.mock('../epic-manager-worker-message.js', () => ({
  EPIC_MANAGER_MESSAGE_LIMIT: 100,
  sendEpicManagerMessage,
}));

const { default: createRoutes } = await import('./epic-manager-message.js');

function app() {
  const deps = { stmts: {}, handleChat: vi.fn() } as unknown as Parameters<typeof createRoutes>[0];
  const a = express();
  a.use(express.json());
  a.use(createRoutes(deps));
  return supertest(a);
}

beforeEach(() => {
  owned.clear();
  sendEpicManagerMessage.mockReset();
  sendEpicManagerMessage.mockResolvedValue({
    status: 200,
    body: { ok: true, sessionId: 'worker-1', epicId: 'epic-1' },
  });
});

describe('POST /api/sessions/:sessionId/epic-manager-message', () => {
  it('requires a calling session header', async () => {
    const res = await app()
      .post('/api/sessions/worker-1/epic-manager-message')
      .send({ content: 'continue' });
    expect(res.status).toBe(400);
    expect(sendEpicManagerMessage).not.toHaveBeenCalled();
  });

  it("refuses a caller claiming another user's manager session", async () => {
    const res = await app()
      .post('/api/sessions/worker-1/epic-manager-message')
      .set('X-Agent-Hub-Session-Id', 'manager-1')
      .send({ content: 'continue' });
    expect(res.status).toBe(403);
    expect(sendEpicManagerMessage).not.toHaveBeenCalled();
  });

  it('passes an owned manager session through', async () => {
    owned.add('manager-1');
    const res = await app()
      .post('/api/sessions/worker-1/epic-manager-message')
      .set('X-Agent-Hub-Session-Id', 'manager-1')
      .send({ content: 'continue' });
    expect(res.status).toBe(200);
    expect(sendEpicManagerMessage.mock.calls[0][1]).toEqual({
      workerSessionId: 'worker-1',
      callerSessionId: 'manager-1',
      content: 'continue',
    });
  });

  it('rejects an oversized body', async () => {
    owned.add('manager-1');
    const res = await app()
      .post('/api/sessions/worker-1/epic-manager-message')
      .set('X-Agent-Hub-Session-Id', 'manager-1')
      .send({ content: 'x'.repeat(101) });
    expect(res.status).toBe(400);
  });
});
