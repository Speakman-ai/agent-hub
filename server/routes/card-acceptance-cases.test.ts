/** Acceptance cases over REST: who may do what, and what card and session payloads show. */
import '../test/setup.js';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import path from 'path';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateJwtSecret, reloadAuthRecord, saveAuthRecord } from '../auth-store.js';
import config from '../config.js';
import { signJwt } from '../jwt.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { getRequest } from '../test/helpers.js';
import { createUser } from '../users-store.js';

const authPath = path.join(config.dataDir, 'auth.json');
const PROJECT = `cases-${Date.now()}`;
const AGENT = `${PROJECT}-dev`;
const CASES = [{ title: 'Pay', steps: 'Press Pay', expected: 'Paid' }];
let request: supertest.Agent;
let ann: { id: string; name: string; auth: Record<string, string> };
let bob: typeof ann;
const viaAgent = () => ({ ...ann.auth, 'x-agent-hub-session-id': 'some-session' });

beforeAll(async () => {
  request = await getRequest();
  const secret = generateJwtSecret();
  saveAuthRecord({ username: 'o', passwordHash: 'h', jwtSecret: secret, role: 'Owner' });
  const user = (name: string, role: 'Admin' | 'User') => {
    const row = createUser({ username: `${name}-${PROJECT}`, passwordHash: 'h' });
    createMembership(row.id, getActiveOrgId(), role);
    const token = signJwt(row.username, secret, {
      expiresInSec: 3600,
      claims: { role, uid: row.id },
    });
    return { id: row.id, name: row.username, auth: { Authorization: `Bearer ${token}` } };
  };
  ann = user('ann', 'Admin');
  bob = user('bob', 'User');
  await request
    .post('/api/projects')
    .set(ann.auth)
    .send({ id: PROJECT, name: 'Cases', cwd: '/tmp', color: '#3B82F6' })
    .expect(201);
  await request
    .post('/api/agents')
    .set(ann.auth)
    .send({ id: AGENT, projectId: PROJECT, name: 'Dev', engine: 'claude-code' })
    .expect(201);
}, 60_000);
afterAll(() => {
  if (existsSync(authPath)) unlinkSync(authPath);
  reloadAuthRecord();
});

async function newSession(): Promise<string> {
  const res = await request.post(`/api/agents/${AGENT}/sessions`).set(ann.auth).send({ name: 'S' });
  expect(res.status).toBeLessThan(300);
  return (res.body.session ?? res.body).id as string;
}
async function newCard(sessionId: string | null = null) {
  const board = await request.get(`/api/projects/${PROJECT}/board`).set(ann.auth).expect(200);
  const columnId = board.body.columns[0].id as string;
  const res = await request
    .post(`/api/projects/${PROJECT}/board/cards`)
    .set(ann.auth)
    .send({ title: `Card ${randomUUID()}`, description: 'Users can pay', columnId, sessionId })
    .expect(200);
  const id = res.body.id as string;
  const card = `/api/projects/${PROJECT}/board/cards/${id}`;
  return { id, card, cases: `${card}/acceptance-cases`, created: res.body };
}

describe('by card', () => {
  it('drafts, approves as the caller, and goes stale with the description only', async () => {
    const session = await newSession();
    const { id, card, cases, created } = await newCard(session);
    expect(created).toMatchObject({
      acceptance_case_state: 'none',
      acceptance_case_decided_by: null,
    });
    const none = await request.get(cases).set(ann.auth).expect(200);
    expect(none.body).toMatchObject({ state: 'none', cardId: id, revision: 0 });
    const draft = await request.put(cases).set(ann.auth).send({ cases: CASES }).expect(200);
    expect(draft.body).toMatchObject({ state: 'draft', cases: CASES });
    const approved = await request
      .post(`${cases}/approve`)
      .set(ann.auth)
      .send({ expectedRevision: draft.body.revision })
      .expect(200);
    expect(approved.body).toMatchObject({
      state: 'approved',
      decision: { by: 'user', userId: ann.id, userName: ann.name },
    });

    const shown = { acceptance_case_state: 'approved', acceptance_case_decided_by: 'user' };
    const board = await request.get(`/api/projects/${PROJECT}/board`).set(ann.auth).expect(200);
    expect(board.body.cards.find((c: { id: string }) => c.id === id)).toMatchObject(shown);
    const sessions = await request.get(`/api/agents/${AGENT}/sessions`).set(ann.auth).expect(200);
    const list = (sessions.body.sessions ?? sessions.body) as Array<{ id: string }>;
    expect(list.find((s) => s.id === session)).toMatchObject(shown);

    const other = await request.put(card).set(ann.auth).send({ title: 'T', priority: 'high' });
    expect(other.body).toMatchObject(shown);
    const edited = await request.put(card).set(ann.auth).send({ description: 'Pay twice' });
    expect(edited.body).toMatchObject({
      acceptance_case_state: 'stale',
      acceptance_case_decided_by: null,
    });
  });

  it('refuses bad bodies, old revisions, and cards of another project', async () => {
    const { id, cases } = await newCard();
    await request.put(cases).set(ann.auth).send({ cases: [] }).expect(400);
    await request.put(cases).set(ann.auth).send({ cases: CASES }).expect(200);
    const old = await request
      .put(cases)
      .set(ann.auth)
      .send({ cases: CASES, expectedRevision: 0 })
      .expect(409);
    expect(old.body.code).toBe('revision_conflict');
    const other = `${PROJECT}-2`;
    await request
      .post('/api/projects')
      .set(ann.auth)
      .send({ id: other, name: 'Other', cwd: '/tmp', color: '#3B82F6' })
      .expect(201);
    await request
      .get(`/api/projects/${other}/board/cards/${id}/acceptance-cases`)
      .set(ann.auth)
      .expect(404);
  });

  it('lets an agent edit but not decide', async () => {
    const { cases } = await newCard();
    await request.put(cases).set(viaAgent()).send({ cases: CASES }).expect(200);
    for (const action of ['approve', 'not-needed']) {
      const res = await request.post(`${cases}/${action}`).set(viaAgent()).send({}).expect(403);
      expect(res.body.code).toBe('person_only');
    }
    const res = await request.post(`${cases}/not-needed`).set(ann.auth).send({ reason: 'Docs' });
    expect(res.body).toMatchObject({
      state: 'not_needed',
      noCasesReason: 'Docs',
      decision: { by: 'user', userId: ann.id },
    });
  });
});

describe('by session', () => {
  it('works without a card, for the owner only', async () => {
    const session = await newSession();
    const cases = `/api/sessions/${session}/acceptance-cases`;
    await request.put(cases).set(ann.auth).send({ cases: CASES }).expect(200);
    await request.get(cases).set(bob.auth).expect(404);
    await request.put(cases).set(bob.auth).send({ cases: CASES }).expect(404);
    await request.post(`${cases}/approve`).set(bob.auth).send({}).expect(404);
    const res = await request.post(`${cases}/approve`).set(ann.auth).send({}).expect(200);
    expect(res.body).toMatchObject({ state: 'approved', cardId: null, sessionId: session });
    const row = await request.get(`/api/sessions/${session}`).set(ann.auth).expect(200);
    expect(row.body.session ?? row.body).toMatchObject({ acceptance_case_state: 'approved' });

    const card = await newCard(session);
    expect(card.created.acceptance_case_state).toBe('approved');
  });
});
