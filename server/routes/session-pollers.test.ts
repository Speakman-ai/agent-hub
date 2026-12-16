import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import Database from 'better-sqlite3';
import { SessionPollerStore } from '../session-pollers/session-poller-store.js';

let ownsSession = true;
let sessionOwner: string | null = null;
let authUserId: string | undefined;
vi.mock('../session-ownership.js', () => ({
  userOwnsSession: () => ownsSession,
  getSessionOwner: () => sessionOwner,
}));

const { default: createSessionPollerRoutes } = await import('./session-pollers.js');

let store: SessionPollerStore;
let broadcast: ReturnType<typeof vi.fn>;
let kick: ReturnType<typeof vi.fn>;
let session: Record<string, unknown> | undefined;

function app() {
  const deps = {
    stmts: { getSession: { get: () => session } },
    broadcast,
    getSessionPollerStore: () => store,
    kickSessionPollers: kick,
  } as unknown as Parameters<typeof createSessionPollerRoutes>[0];
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as { authUserId?: string }).authUserId = authUserId;
    next();
  });
  a.use(createSessionPollerRoutes(deps));
  return supertest(a);
}

const body = {
  pollerId: 'dev-tickets',
  task: 'Check dev for new tickets',
  intervalMinutes: 30,
  durationMinutes: 1120,
  notifyEachRun: false,
  notifyOnComplete: true,
};

beforeEach(() => {
  ownsSession = true;
  sessionOwner = null;
  authUserId = undefined;
  store = new SessionPollerStore(new Database(':memory:'));
  broadcast = vi.fn();
  kick = vi.fn();
  session = { id: 'sess-1', agent_id: 'agent-1', deleted_at: null };
});

describe('session poller routes', () => {
  it('starts a poller, kicks the scheduler, and is idempotent per pollerId', async () => {
    const res = await app().post('/api/sessions/sess-1/pollers').send(body);
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(true);
    expect(res.body.poller).toMatchObject({
      sessionId: 'sess-1',
      pollerId: 'dev-tickets',
      intervalMinutes: 30,
      durationMinutes: 1120,
      status: 'active',
      runCount: 0,
    });
    expect(kick).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session_poller_updated', sessionId: 'sess-1' }),
    );

    const again = await app().post('/api/sessions/sess-1/pollers').send(body);
    expect(again.status).toBe(200);
    expect(again.body.created).toBe(false);
    expect(kick).toHaveBeenCalledTimes(1);

    const list = await app().get('/api/sessions/sess-1/pollers');
    expect(list.body.pollers).toHaveLength(1);
  });

  it('rejects non-positive or fractional minutes', async () => {
    for (const bad of [
      { intervalMinutes: 0 },
      { durationMinutes: -1 },
      { intervalMinutes: 1.5 },
      { task: '   ' },
    ]) {
      const res = await app()
        .post('/api/sessions/sess-1/pollers')
        .send({ ...body, ...bad });
      expect(res.status).toBe(400);
    }
  });

  it('accepts durationMinutes 0 as run-until-stopped and rejects intervalMinutes 0', async () => {
    const res = await app()
      .post('/api/sessions/sess-1/pollers')
      .send({ ...body, durationMinutes: 0 });
    expect(res.status).toBe(201);
    expect(res.body.poller).toMatchObject({ durationMinutes: 0, endsAt: null, status: 'active' });

    const bad = await app()
      .post('/api/sessions/sess-1/pollers')
      .send({ ...body, pollerId: 'other', durationMinutes: 0, intervalMinutes: 0 });
    expect(bad.status).toBe(400);
  });

  it('stops a run-until-stopped poller', async () => {
    const created = await app()
      .post('/api/sessions/sess-1/pollers')
      .send({ ...body, durationMinutes: 0 });
    const res = await app().post(`/api/sessions/sess-1/pollers/${created.body.poller.id}/stop`);
    expect(res.status).toBe(200);
    expect(res.body.poller).toMatchObject({ status: 'cancelled', endsAt: null });
  });

  it('stops a poller', async () => {
    const created = await app().post('/api/sessions/sess-1/pollers').send(body);
    const res = await app().post(`/api/sessions/sess-1/pollers/${created.body.poller.id}/stop`);
    expect(res.status).toBe(200);
    expect(res.body.poller.status).toBe('cancelled');
    expect(store.get(created.body.poller.id)?.nextRunAt).toBeNull();
  });

  it('404s for sessions the caller does not own and for pollers in other sessions', async () => {
    const created = await app().post('/api/sessions/sess-1/pollers').send(body);
    ownsSession = false;
    expect((await app().get('/api/sessions/sess-1/pollers')).status).toBe(404);
    ownsSession = true;
    session = { id: 'sess-2', agent_id: 'agent-1', deleted_at: null };
    const res = await app().post(`/api/sessions/sess-2/pollers/${created.body.poller.id}/stop`);
    expect(res.status).toBe(404);
  });

  describe('on a desktop-run session', () => {
    beforeEach(() => {
      sessionOwner = 'owner-1';
      session = {
        id: 'sess-1',
        agent_id: 'agent-1',
        deleted_at: null,
        runner_kind: 'desktop',
        runner_machine_id: 'mac-1',
        runner_machine_name: 'Ryan MacBook',
      };
    });

    it('lets the owner start a poller and records them as its creator', async () => {
      authUserId = 'owner-1';
      const res = await app().post('/api/sessions/sess-1/pollers').send(body);
      expect(res.status).toBe(201);
      expect(store.createdBy(res.body.poller.id)).toBe('owner-1');
      expect(kick).toHaveBeenCalledTimes(1);
    });

    it('refuses anyone else, saying why', async () => {
      authUserId = 'member-2';
      const res = await app().post('/api/sessions/sess-1/pollers').send(body);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe(
        'This session runs on Ryan MacBook. Only its owner can start a poller on it.',
      );
      expect(store.listForSession('sess-1')).toHaveLength(0);

      authUserId = undefined;
      expect((await app().post('/api/sessions/sess-1/pollers').send(body)).status).toBe(403);
    });

    it('lets only the owner resume a paused poller', async () => {
      authUserId = 'owner-1';
      const created = await app().post('/api/sessions/sess-1/pollers').send(body);
      store.pause(created.body.poller.id, 'Google link revoked');
      authUserId = 'member-2';
      const refused = await app().post(
        `/api/sessions/sess-1/pollers/${created.body.poller.id}/resume`,
      );
      expect(refused.status).toBe(403);
      expect(store.get(created.body.poller.id)?.status).toBe('paused');
    });
  });

  describe('resume', () => {
    it('restarts a paused poller, broadcasts it and kicks the scheduler', async () => {
      const created = await app().post('/api/sessions/sess-1/pollers').send(body);
      const id = created.body.poller.id as string;
      store.recordBlocked(id, 'Google link revoked');
      store.pause(id, 'Google link revoked');
      broadcast.mockClear();
      kick.mockClear();

      const res = await app().post(`/api/sessions/sess-1/pollers/${id}/resume`);
      expect(res.status).toBe(200);
      expect(res.body.poller).toMatchObject({ status: 'active', blockedRuns: 0, pausedAt: null });
      expect(broadcast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'session_poller_updated', sessionId: 'sess-1' }),
      );
      expect(kick).toHaveBeenCalledTimes(1);
    });

    it('409s for a poller that is not paused and 404s for one in another session', async () => {
      const created = await app().post('/api/sessions/sess-1/pollers').send(body);
      const id = created.body.poller.id as string;
      const res = await app().post(`/api/sessions/sess-1/pollers/${id}/resume`);
      expect(res.status).toBe(409);
      expect(res.body.poller.status).toBe('active');
      session = { id: 'sess-2', agent_id: 'agent-1', deleted_at: null };
      expect((await app().post(`/api/sessions/sess-2/pollers/${id}/resume`)).status).toBe(404);
    });

    it('stops a paused poller', async () => {
      const created = await app().post('/api/sessions/sess-1/pollers').send(body);
      const id = created.body.poller.id as string;
      store.pause(id, 'Google link revoked');
      const res = await app().post(`/api/sessions/sess-1/pollers/${id}/stop`);
      expect(res.body.poller.status).toBe('cancelled');
    });
  });
});
