import type supertest from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { getRequest, createProject, createAgent, createSession } from './helpers.js';
import { getStmts } from '../db.js';
import { getOrCreateBoard } from '../routes/board.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
}, 60_000);

describe('POST /api/sessions/:sessionId/forward-check', () => {
  it('answers with what the press would say, for the session on this server', async () => {
    const projectId = (await createProject()).id as string;
    const agentId = (await createAgent({ projectId, role: 'dev' })).id as string;
    const sessionId = (await createSession({ agentId })).id as string;
    const check = (body: object) =>
      request.post(`/api/sessions/${sessionId}/forward-check`).send(body);

    expect((await check({ projectId, agentId }).expect(200)).body).toEqual({ refusal: null });
    const bad = await check({ projectId, agentId: 'nobody' }).expect(200);
    expect(bad.body.refusal).toMatchObject({ code: 'no_session_agent' });
    await check({ projectId }).expect(400);

    // The chat manages an epic, so its cards must name one of the epic's.
    const { board } = getOrCreateBoard(getStmts(), projectId);
    const epicId = randomUUID();
    getStmts().createKanbanEpic.run(epicId, board.id, 'Checkout', null, '#123456', 0, null);
    getStmts().setEpicManagerSession.run(sessionId, epicId);
    expect((await check({ projectId, agentId }).expect(200)).body.refusal).toEqual({
      code: 'epic_forward_invalid',
      error: 'The forward card names no kanban card (cardId)',
    });
  });

  it('answers 404 for a session it does not have', async () => {
    await request
      .post(`/api/sessions/${randomUUID()}/forward-check`)
      .send({ agentId: 'x' })
      .expect(404);
  });
});
