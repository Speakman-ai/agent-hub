import type supertest from 'supertest';
import { getRequest, createProject, createCard } from './helpers.js';

let request: supertest.Agent;

beforeAll(async () => {
  request = await getRequest();
});

describe('PUT /board/cards/:cardId expectedSessionId precondition', () => {
  it('updates when the card still has the expected session', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const cardId = (await createCard(projectId, { title: 'Expected null' })).id as string;

    const res = await request
      .put(`/api/projects/${projectId}/board/cards/${cardId}`)
      .send({ sessionId: 'cloud-1', expectedSessionId: null })
      .expect(200);
    expect(res.body.session_id).toBe('cloud-1');

    const again = await request
      .put(`/api/projects/${projectId}/board/cards/${cardId}`)
      .send({ priority: 'high', expectedSessionId: 'cloud-1' })
      .expect(200);
    expect(again.body.priority).toBe('high');
  });

  it('refuses with 409 session_changed and writes nothing when the owner changed', async () => {
    const project = await createProject();
    const projectId = project.id as string;
    const cardId = (await createCard(projectId, { title: 'Claimed meanwhile' })).id as string;
    await request
      .put(`/api/projects/${projectId}/board/cards/${cardId}`)
      .send({ sessionId: 'remote-x' })
      .expect(200);

    const res = await request
      .put(`/api/projects/${projectId}/board/cards/${cardId}`)
      .send({ sessionId: 'cloud-1', priority: 'urgent', expectedSessionId: null })
      .expect(409);
    expect(res.body).toMatchObject({ code: 'session_changed', sessionId: 'remote-x' });

    const cards = await request.get(`/api/projects/${projectId}/board/cards`).expect(200);
    const card = (cards.body as Array<{ id: string; session_id: string; priority: string }>).find(
      (c) => c.id === cardId,
    );
    expect(card?.session_id).toBe('remote-x');
    expect(card?.priority).not.toBe('urgent');
  });
});
