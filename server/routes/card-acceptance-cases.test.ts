/** Acceptance cases over REST: who may do what, and what card and session payloads show. */
import '../test/setup.js';
import { randomUUID } from 'crypto';
import { existsSync, unlinkSync } from 'fs';
import path from 'path';
import express from 'express';
import supertest from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiKey } from '../api-keys-store.js';
import { generateJwtSecret, reloadAuthRecord, saveAuthRecord } from '../auth-store.js';
import config from '../config.js';
import { createHubGatewayMiddleware } from '../hub-gateway.js';
import { signJwt } from '../jwt.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { setRemoteHubBridge, type RemoteHubBridge } from '../remote-hubs.js';
import { setSessionOwner } from '../session-ownership.js';
import { getRequest } from '../test/helpers.js';
import type { Project } from '../types.js';
import { createUser } from '../users-store.js';

/** Called with the owner of each drafting session, whose turn then never ends. */
const started = vi.hoisted(() => vi.fn());
vi.mock('../qa-session-context.js', async (original) => ({
  ...(await original<object>()),
  openQaDraftingSession: async (_deps: unknown, args: { ownerUserId: string | null }) =>
    void started(args.ownerUserId),
}));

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
  await request
    .post('/api/agents')
    .set(ann.auth)
    .send({
      id: `${PROJECT}-qa`,
      projectId: PROJECT,
      name: 'QA',
      role: 'qa',
      engine: 'claude-code',
    })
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

describe('drafting', () => {
  it('starts in state drafting and refuses a second start; who may write the list may start', async () => {
    const { cases } = await newCard();
    await request.post(`${cases}/draft`).set(ann.auth).send({ replaceApproved: 1 }).expect(400);
    const res = await request.post(`${cases}/draft`).set(ann.auth).send({ expectedRevision: 0 });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ state: 'drafting', draftError: null });
    await vi.waitFor(() => expect(started).toHaveBeenLastCalledWith(ann.id));
    const again = await request.post(`${cases}/draft`).set(viaAgent()).send({}).expect(409);
    expect(again.body.code).toBe('already_drafting');

    const session = `/api/sessions/${await newSession()}/acceptance-cases/draft`;
    await request.post(session).set(bob.auth).send({}).expect(404);
    await request.post(session).set(viaAgent()).send({}).expect(202);
  });

  it('asks before it replaces an approved list', async () => {
    const { cases } = await newCard();
    await request.put(cases).set(ann.auth).send({ cases: CASES }).expect(200);
    await request.post(`${cases}/approve`).set(ann.auth).send({}).expect(200);
    const old = { expectedRevision: 0, replaceApproved: true };
    const conflict = await request.post(`${cases}/draft`).set(ann.auth).send(old).expect(409);
    expect(conflict.body.code).toBe('revision_conflict');
    const refused = await request.post(`${cases}/draft`).set(ann.auth).send({}).expect(409);
    expect(refused.body.code).toBe('approved_needs_confirmation');
    const res = await request
      .post(`${cases}/draft`)
      .set(ann.auth)
      .send({ replaceApproved: true })
      .expect(202);
    expect(res.body).toMatchObject({ state: 'drafting', cases: CASES, decision: { by: 'user' } });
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

describe('through the Hub gateway of a desktop app', () => {
  const HUB = 'https://hub.example.com';
  const OTHER_HUB = 'https://other.example.com';
  const restore: Array<() => void> = [];
  afterEach(() => restore.splice(0).forEach((undo) => undo()));

  /** The desktop app of `user`, linked to the Hub under test. It runs `runnerSessions`. */
  function desktopApp(
    user: typeof ann,
    runnerSessions: Record<string, string>,
    spawnSession?: string,
  ) {
    const { token: key } = createApiKey(user.id, `desktop-${randomUUID()}`);
    const bridge = setRemoteHubBridge({
      available: () => true,
      request: (async (_op: string, args: { url: string }) => ({
        url: args.url,
        hubId: 'h',
        key,
      })) as RemoteHubBridge['request'],
    });
    restore.push(() => setRemoteHubBridge(bridge));
    vi.stubEnv('AGENT_HUB_MODE', 'local');
    restore.push(() => vi.unstubAllEnvs());
    const sent = vi.fn(async (url: string, init: RequestInit = {}) => {
      // Desktop app and Hub share this process; the Hub is not in local mode.
      vi.stubEnv('AGENT_HUB_MODE', '');
      try {
        const method = (init.method ?? 'GET').toLowerCase() as 'get' | 'put' | 'post';
        const call = request[method](new URL(url).pathname);
        const headers = Object.fromEntries(new Headers(init.headers));
        const res = await call.set(headers).send(init.body as string | undefined);
        return Response.json(res.body, { status: res.status });
      } finally {
        vi.stubEnv('AGENT_HUB_MODE', 'local');
      }
    });
    vi.stubGlobal('fetch', sent);
    restore.push(() => vi.unstubAllGlobals());

    const linked = (id: string, hubUrl: string) =>
      ({
        id,
        name: id,
        agents: [],
        remoteLink: { hubId: 'h', hubUrl, projectId: PROJECT, gateway: true },
      }) as unknown as Project;
    const projects = [linked('local', HUB), linked('elsewhere', OTHER_HUB)];
    const app = express().use(express.json());
    // What the desktop app's local bypass leaves on a request.
    app.use((req, _res, next) => {
      Object.assign(req, { authOpenAccess: true, authSpawnSessionId: spawnSession });
      next();
    });
    app.use(
      createHubGatewayMiddleware({
        findProject: (id) => projects.find((p) => p.id === id) ?? null,
        getProjects: () => projects,
        hasLocalSession: (id) => id in runnerSessions,
        hasLocalMessage: () => false,
        sessionProjectId: (id) => runnerSessions[id] ?? null,
        isRunnerSession: (id) => id in runnerSessions,
      }),
    );
    return { app: supertest(app), sent };
  }
  const local = (cases: string) => cases.replace(`/projects/${PROJECT}/`, '/projects/local/');
  const agent = (sessionId: string) => ({
    'x-api-key': 'local-key',
    'x-agent-hub-session-id': sessionId,
  });

  it("records a runner session as the writer of a card's list", async () => {
    const session = await newSession();
    const { cases } = await newCard();
    const { app } = desktopApp(ann, { [session]: 'local' });
    const res = await app.put(local(cases)).set(agent(session)).send({ cases: CASES }).expect(200);
    expect(res.body).toMatchObject({ state: 'draft', sessionId: session });
    const onHub = await request.get(cases).set(ann.auth).expect(200);
    expect(onHub.body.sessionId).toBe(session);
  });

  it('records it when the session writes the list of its card by its own route', async () => {
    const session = await newSession();
    const { id } = await newCard(session);
    const { app } = desktopApp(ann, { [session]: 'local' });
    const res = await app
      .put(`/api/sessions/${session}/acceptance-cases`)
      .set(agent(session))
      .send({ cases: CASES })
      .expect(200);
    expect(res.body).toMatchObject({ cardId: id, sessionId: session });
  });

  it('sends no session this computer does not run for that Hub', async () => {
    const session = await newSession();
    for (const runnerSessions of [{}, { [session]: 'elsewhere' }]) {
      const { cases } = await newCard();
      const { app, sent } = desktopApp(ann, runnerSessions);
      const res = await app.put(local(cases)).set(agent(session)).send({ cases: CASES });
      expect(res.status).toBe(200);
      expect(res.body.sessionId).toBeNull();
      expect(new Headers(sent.mock.calls[0][1]?.headers).has('x-agent-hub-session-id')).toBe(false);
    }
  });

  it("takes the spawn key's session over the one the header names", async () => {
    const [own, named] = [await newSession(), await newSession()];
    const { cases } = await newCard();
    const { app } = desktopApp(ann, { [own]: 'local', [named]: 'local' }, own);
    const res = await app.put(local(cases)).set(agent(named)).send({ cases: CASES }).expect(200);
    expect(res.body.sessionId).toBe(own);
  });

  it("does not record a session of someone else than the app's user", async () => {
    const session = await newSession();
    setSessionOwner(session, bob.id);
    const { cases } = await newCard();
    const { app, sent } = desktopApp(ann, { [session]: 'local' });
    const res = await app.put(local(cases)).set(agent(session)).send({ cases: CASES }).expect(200);
    expect(new Headers(sent.mock.calls[0][1]?.headers).get('x-agent-hub-session-id')).toBe(session);
    expect(res.body.sessionId).toBeNull();
  });

  it("starts a draft as the app's user, which needs no calling session", async () => {
    const session = await newSession();
    const { cases } = await newCard();
    const { app } = desktopApp(ann, { [session]: 'local' });
    const calls = started.mock.calls.length;
    const res = await app
      .post(`${local(cases)}/draft`)
      .set(agent(session))
      .send({})
      .expect(202);
    // The list gets the hidden drafting session once its draft is stored.
    expect(res.body).toMatchObject({ state: 'drafting', sessionId: null });
    await vi.waitFor(() => expect(started.mock.calls.slice(calls)).toEqual([[ann.id]]));
  });

  it('refuses an agent that decides, by its key or by its session header alone', async () => {
    const session = await newSession();
    const { cases } = await newCard(session);
    const { app, sent } = desktopApp(ann, { [session]: 'local' });
    for (const headers of [{ 'x-api-key': 'local-key' }, { 'x-agent-hub-session-id': session }]) {
      for (const base of [local(cases), `/api/sessions/${session}/acceptance-cases`]) {
        for (const action of ['approve', 'not-needed']) {
          const res = await app.post(`${base}/${action}`).set(headers).send({}).expect(403);
          expect(res.body.code).toBe('person_only');
        }
      }
      const res = await app
        .patch(`/api/sessions/${session}`)
        .set(headers)
        .send({ acceptance_case_approval: 'auto' })
        .expect(403);
      expect(res.body.code).toBe('person_only');
    }
    expect(sent).not.toHaveBeenCalled();
  });
});
