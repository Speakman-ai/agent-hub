/**
 * /api/me/channels — per-user hub channels with Everything as main.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import path from 'path';
import type { AppConfig, RouteDeps, SessionRow } from '../types.js';
import {
  HUB_ASSISTANT_AGENT_ID,
  HUB_SESSION_MODE,
  HUB_SESSION_NAME,
  MAIN_HUB_CHANNEL_NAME,
} from '../../shared/utils/hub.js';

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { initDb, getStmts, getDb } = await import('../db.js');
const { default: createMeHubRoutes } = await import('./me-hub.js');
const { ensureHubAssistantAgent } = await import('../hub-assistant.js');
const { setSessionOwner } = await import('../session-ownership.js');
const { hubChannelForSession } = await import('../hub-channels.js');
const { buildHubModePreamble } = await import('../hub-mode-prompt.js');

let userA = '';
let userB = '';

const HUB_CFG = {
  engineValidModels: { 'claude-code': ['claude-opus-5'] },
  engineDefaultModels: { 'claude-code': 'claude-opus-5' },
  dataDir: tmpdir(),
} as unknown as AppConfig;

function mount(authUserId: string | null): Express {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (authUserId) Object.assign(req, { authUserId, authUser: 'x', authRole: 'User' });
    next();
  });
  app.use(
    createMeHubRoutes({
      stmts: getStmts(),
      config: HUB_CFG,
      activeProcesses: new Map(),
      broadcast: () => undefined,
    } as unknown as RouteDeps),
  );
  return app;
}

function addMessage(sessionId: string, role: 'user' | 'assistant', createdAt: string): void {
  getDb()
    .prepare(
      'INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(`${sessionId}-${Math.random()}`, sessionId, role, 'hi', createdAt);
}

/** A hub session as it existed before channels. */
function legacyHubSession(userId: string): string {
  ensureHubAssistantAgent();
  const id = `legacy-${userId}`;
  const stmts = getStmts();
  stmts.createSession.run(
    id,
    HUB_ASSISTANT_AGENT_ID,
    HUB_SESSION_NAME,
    'claude-code',
    'claude-opus-5',
    0,
    0,
    1,
  );
  stmts.updateSessionMode.run(HUB_SESSION_MODE, id);
  setSessionOwner(id, userId);
  return id;
}

function hubSessionCount(userId: string): number {
  return (getStmts().getSessions.all(HUB_ASSISTANT_AGENT_ID) as SessionRow[]).filter(
    (s) => s.owner_user_id === userId && !s.deleted_at,
  ).length;
}

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'me-channels-route-'));
  initDb(dir);
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  userA = createUser({ username: 'chan-user-a', passwordHash: 'x' }).id;
  userB = createUser({ username: 'chan-user-b', passwordHash: 'x' }).id;
});

describe('/api/me/channels', () => {
  it('requires authentication', async () => {
    await request(mount(null)).get('/api/me/channels').expect(401);
    await request(mount(null)).post('/api/me/channels').send({ name: 'x' }).expect(401);
  });

  it('adopts an existing hub session as Everything in place, keeping its history', async () => {
    const legacyId = legacyHubSession(userA);
    addMessage(legacyId, 'user', '2026-01-01 10:00:00');
    addMessage(legacyId, 'assistant', '2026-01-01 10:00:05');

    const list = await request(mount(userA)).get('/api/me/channels').expect(200);
    expect(list.body.channels).toHaveLength(1);
    const main = list.body.channels[0];
    expect(main).toMatchObject({
      name: MAIN_HUB_CHANNEL_NAME,
      isMain: true,
      sessionId: legacyId,
      focus: null,
      lastMessageAt: '2026-01-01T10:00:05Z',
      unreadCount: 0,
      needsInput: false,
    });
    expect(hubSessionCount(userA)).toBe(1);

    const hub = await request(mount(userA)).get('/api/me/hub-session').expect(200);
    expect(hub.body.session.id).toBe(legacyId);
    expect(hubSessionCount(userA)).toBe(1);
  });

  it('creates Everything lazily for a user with no hub session', async () => {
    const list = await request(mount(userA)).get('/api/me/channels').expect(200);
    expect(list.body.channels).toHaveLength(1);
    expect(list.body.channels[0]).toMatchObject({ name: 'Everything', isMain: true });
    const hub = await request(mount(userA)).get('/api/me/hub-session').expect(200);
    expect(hub.body.session.id).toBe(list.body.channels[0].sessionId);
  });

  it('creates, lists main first then by recency, renames and archives', async () => {
    const app = mount(userA);
    const a = await request(app)
      .post('/api/me/channels')
      .send({ name: ' Deploys ', focus: 'Staging and prod deploys' })
      .expect(201);
    expect(a.body.channel).toMatchObject({
      name: 'Deploys',
      focus: 'Staging and prod deploys',
      isMain: false,
      unreadCount: 0,
    });
    const b = await request(app).post('/api/me/channels').send({ name: 'Billing' }).expect(201);
    addMessage(a.body.channel.sessionId, 'assistant', '2099-01-01 00:00:00');

    const list = await request(app).get('/api/me/channels').expect(200);
    expect(list.body.channels.map((c: { name: string }) => c.name)).toEqual([
      'Everything',
      'Deploys',
      'Billing',
    ]);
    expect(list.body.channels[1].unreadCount).toBe(1);

    // Channel sessions are hub sessions; hub-session still resolves to Everything.
    const hub = await request(app).get('/api/me/hub-session').expect(200);
    expect(hub.body.session.id).toBe(list.body.channels[0].sessionId);
    const session = getStmts().getSession.get(a.body.channel.sessionId) as SessionRow;
    expect(session.session_mode).toBe(HUB_SESSION_MODE);

    const read = await request(app).post(`/api/me/channels/${a.body.channel.id}/read`).expect(200);
    expect(read.body.channel.unreadCount).toBe(0);

    const renamed = await request(app)
      .patch(`/api/me/channels/${b.body.channel.id}`)
      .send({ name: 'Invoices', focus: 'Stripe invoices' })
      .expect(200);
    expect(renamed.body.channel).toMatchObject({ name: 'Invoices', focus: 'Stripe invoices' });
    expect((getStmts().getSession.get(b.body.channel.sessionId) as SessionRow).name).toBe(
      'Invoices',
    );

    await request(app).delete(`/api/me/channels/${b.body.channel.id}`).expect(204);
    const after = await request(app).get('/api/me/channels').expect(200);
    expect(after.body.channels.map((c: { name: string }) => c.name)).toEqual([
      'Everything',
      'Deploys',
    ]);
    await request(app)
      .patch(`/api/me/channels/${b.body.channel.id}`)
      .send({ name: 'x' })
      .expect(404);
  });

  it('counts a reply stamped in the same second as the read as unread', async () => {
    const app = mount(userA);
    const ch = await request(app)
      .post('/api/me/channels')
      .send({ name: 'Same second' })
      .expect(201);
    const sessionId = ch.body.channel.sessionId;
    const stamp = '2026-06-01 12:00:00';
    addMessage(sessionId, 'assistant', stamp);
    await request(app).post(`/api/me/channels/${ch.body.channel.id}/read`).expect(200);
    addMessage(sessionId, 'assistant', stamp);

    const list = await request(app).get('/api/me/channels').expect(200);
    const row = list.body.channels.find((c: { id: string }) => c.id === ch.body.channel.id);
    expect(row.unreadCount).toBe(1);
  });

  it('counts replies after the newest messages elsewhere were deleted', async () => {
    const app = mount(userA);
    const ch = await request(app).post('/api/me/channels').send({ name: 'Purge' }).expect(201);
    const other = await request(app).post('/api/me/channels').send({ name: 'Other' }).expect(201);
    const otherSession = other.body.channel.sessionId;
    addMessage(otherSession, 'assistant', '2026-06-01 12:00:00');
    addMessage(otherSession, 'assistant', '2026-06-01 12:00:01');
    await request(app).post(`/api/me/channels/${ch.body.channel.id}/read`).expect(200);
    // The highest message rows go away, so SQLite may hand their rowids out again.
    getDb().prepare('DELETE FROM messages WHERE session_id = ?').run(otherSession);
    addMessage(ch.body.channel.sessionId, 'assistant', '2026-06-01 12:00:02');
    addMessage(ch.body.channel.sessionId, 'assistant', '2026-06-01 12:00:03');

    const list = await request(app).get('/api/me/channels').expect(200);
    const row = list.body.channels.find((c: { id: string }) => c.id === ch.body.channel.id);
    expect(row.unreadCount).toBe(2);
  });

  it('follows the backing session when it is deleted, restored or purged', async () => {
    const app = mount(userA);
    const ch = await request(app).post('/api/me/channels').send({ name: 'Doomed' }).expect(201);
    const { id, sessionId } = ch.body.channel;
    const names = async () =>
      (await request(app).get('/api/me/channels').expect(200)).body.channels.map(
        (c: { name: string }) => c.name,
      );

    // DELETE /api/sessions/:id soft-deletes; the channel disappears with it.
    getStmts().softDeleteSession.run(sessionId);
    expect(await names()).toEqual(['Everything']);
    await request(app).patch(`/api/me/channels/${id}`).send({ name: 'x' }).expect(404);
    await request(app).post(`/api/me/channels/${id}/read`).expect(404);
    expect(hubChannelForSession(sessionId)).toBeNull();

    getDb().prepare('UPDATE sessions SET deleted_at = NULL WHERE id = ?').run(sessionId);
    expect(await names()).toEqual(['Everything', 'Doomed']);

    // The purge hard-deletes the session; the channel row goes too.
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    expect(await names()).toEqual(['Everything']);
    expect(getDb().prepare('SELECT 1 FROM hub_channels WHERE id = ?').get(id)).toBeUndefined();
  });

  it('rebinds Everything when its session is deleted or purged', async () => {
    const app = mount(userA);
    const first = (await request(app).get('/api/me/channels').expect(200)).body.channels[0];
    getStmts().softDeleteSession.run(first.sessionId);
    const second = (await request(app).get('/api/me/channels').expect(200)).body.channels[0];
    expect(second.id).toBe(first.id);
    expect(second.sessionId).not.toBe(first.sessionId);

    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(second.sessionId);
    const third = (await request(app).get('/api/me/channels').expect(200)).body.channels[0];
    expect(third.id).toBe(first.id);
    expect(third.sessionId).not.toBe(second.sessionId);
    const hub = await request(app).get('/api/me/hub-session').expect(200);
    expect(hub.body.session.id).toBe(third.sessionId);
  });

  it('validates names and focus', async () => {
    const app = mount(userA);
    await request(app).post('/api/me/channels').send({}).expect(400);
    await request(app).post('/api/me/channels').send({ name: '   ' }).expect(400);
    await request(app)
      .post('/api/me/channels')
      .send({ name: 'x'.repeat(61) })
      .expect(400);
    await request(app).post('/api/me/channels').send({ name: 'everything' }).expect(400);
    await request(app)
      .post('/api/me/channels')
      .send({ name: 'ok', focus: 'x'.repeat(501) })
      .expect(400);
  });

  it('guards the main channel', async () => {
    const app = mount(userA);
    const list = await request(app).get('/api/me/channels').expect(200);
    const mainId = list.body.channels[0].id;
    await request(app).delete(`/api/me/channels/${mainId}`).expect(400);
    await request(app).patch(`/api/me/channels/${mainId}`).send({ name: 'Inbox' }).expect(400);
    await request(app).patch(`/api/me/channels/${mainId}`).send({ isMain: false }).expect(400);
    const focused = await request(app)
      .patch(`/api/me/channels/${mainId}`)
      .send({ name: 'Everything', focus: 'All my work' })
      .expect(200);
    expect(focused.body.channel).toMatchObject({ name: 'Everything', isMain: true });

    const other = await request(app).post('/api/me/channels').send({ name: 'Side' }).expect(201);
    await request(app)
      .patch(`/api/me/channels/${other.body.channel.id}`)
      .send({ isMain: true })
      .expect(400);
  });

  it("returns 404 for another user's channel", async () => {
    const mine = await request(mount(userA))
      .post('/api/me/channels')
      .send({ name: 'Mine' })
      .expect(201);
    const id = mine.body.channel.id;
    const other = mount(userB);
    await request(other).patch(`/api/me/channels/${id}`).send({ name: 'Theirs' }).expect(404);
    await request(other).delete(`/api/me/channels/${id}`).expect(404);
    await request(other).post(`/api/me/channels/${id}/read`).expect(404);
    const list = await request(other).get('/api/me/channels').expect(200);
    expect(list.body.channels.map((c: { id: string }) => c.id)).not.toContain(id);
  });

  it('clear resets Everything under the same channel id', async () => {
    const legacyId = legacyHubSession(userA);
    const app = mount(userA);
    const before = await request(app).get('/api/me/channels').expect(200);
    const side = await request(app).post('/api/me/channels').send({ name: 'Side' }).expect(201);

    const cleared = await request(app).post('/api/me/hub-session/clear').expect(200);
    expect(cleared.body.clearedSessionId).toBe(legacyId);
    expect(cleared.body.session.id).not.toBe(legacyId);
    expect(cleared.body.session.id).not.toBe(side.body.channel.sessionId);

    const after = await request(app).get('/api/me/channels').expect(200);
    expect(after.body.channels[0]).toMatchObject({
      id: before.body.channels[0].id,
      sessionId: cleared.body.session.id,
    });
    const hub = await request(app).get('/api/me/hub-session').expect(200);
    expect(hub.body.session.id).toBe(cleared.body.session.id);
  });

  it('adds the focus line only to that channel prompt', async () => {
    const app = mount(userA);
    const ch = await request(app)
      .post('/api/me/channels')
      .send({ name: 'Deploys', focus: 'Watch staging deploys' })
      .expect(201);
    const list = await request(app).get('/api/me/channels').expect(200);

    const focused = buildHubModePreamble({
      channel: hubChannelForSession(ch.body.channel.sessionId),
    });
    expect(focused).toContain('### Channel: Deploys');
    expect(focused).toContain('Watch staging deploys');

    const main = buildHubModePreamble({
      channel: hubChannelForSession(list.body.channels[0].sessionId),
    });
    expect(main).not.toContain('### Channel:');
  });
});
