import { describe, it, expect, vi, beforeEach } from 'vitest';
import express, { type Request } from 'express';
import request from 'supertest';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import path from 'path';

let TMP_DIR = '';
vi.mock('../config.js', () => ({
  default: {
    apiKey: null,
    get dataDir() {
      return TMP_DIR;
    },
  },
}));

const { initOrgsDb, setOrgsDbPathForTests, getOrgsDb } = await import('../orgs.js');
const { createUser, getUserOnePasswordAuth } = await import('../users-store.js');
const createOnePasswordRoutes = (await import('./onepassword.js')).default;

const PATH = '/api/auth/me/onepassword';
const payload = Buffer.from(
  JSON.stringify({
    signInAddress: 'my.1password.com',
    email: 'agents@example.com',
    secretKey: 'A3-SECRET',
  }),
).toString('base64url');
const TOKEN = `ops_${payload}`;

let userId = '';

function makeApp(authUserId: string | null = userId): express.Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (authUserId) (req as Request & { authUserId?: string }).authUserId = authUserId;
    next();
  });
  app.use(createOnePasswordRoutes());
  return app;
}

function rawColumn(): string | null {
  const row = getOrgsDb()
    .prepare('SELECT onepassword_token FROM users WHERE id = ?')
    .get(userId) as { onepassword_token: string | null } | undefined;
  return row?.onepassword_token ?? null;
}

describe('/api/auth/me/onepassword', () => {
  beforeEach(() => {
    TMP_DIR = mkdtempSync(path.join(tmpdir(), 'onepassword-routes-test-'));
    setOrgsDbPathForTests(path.join(TMP_DIR, 'orgs.db'));
    initOrgsDb();
    userId = createUser({ username: 'alice', passwordHash: 'x' }).id;
  });

  it('reports disconnected before a token is saved', async () => {
    const res = await request(makeApp()).get(PATH);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      connected: false,
      token: null,
      signInAddress: null,
      email: null,
      updatedAt: null,
    });
  });

  it('stores the token encrypted and never returns it raw', async () => {
    const put = await request(makeApp()).put(PATH).send({ token: TOKEN });
    expect(put.status).toBe(200);
    expect(put.body.connected).toBe(true);
    expect(put.body.signInAddress).toBe('my.1password.com');
    expect(put.body.email).toBe('agents@example.com');

    const stored = rawColumn();
    expect(stored).toBeTruthy();
    expect(stored).not.toBe(TOKEN);
    expect(stored).not.toContain(payload);
    expect(getUserOnePasswordAuth(userId)?.apiKey).toBe(TOKEN);

    const get = await request(makeApp()).get(PATH);
    expect(get.status).toBe(200);
    expect(get.body.connected).toBe(true);
    expect(get.body.token).toMatch(/^ops_.{4}…$/);
    expect(JSON.stringify(get.body)).not.toContain(payload);
    expect(JSON.stringify(put.body)).not.toContain(payload);
    expect(get.body.updatedAt).toEqual(expect.any(String));
  });

  it('rejects tokens that are not service account tokens', async () => {
    for (const token of [
      'ghp_abcdefghijklmnopqrstuvwxyz',
      'ops_short',
      'ops_has spaces in it!!!!',
    ]) {
      const res = await request(makeApp()).put(PATH).send({ token });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_onepassword_token');
    }
    const missing = await request(makeApp()).put(PATH).send({});
    expect(missing.status).toBe(400);
    expect(rawColumn()).toBeNull();
  });

  it('DELETE clears the stored token', async () => {
    await request(makeApp()).put(PATH).send({ token: TOKEN });
    const del = await request(makeApp()).delete(PATH);
    expect(del.status).toBe(200);
    expect(del.body.connected).toBe(false);
    expect(rawColumn()).toBeNull();
    expect(getUserOnePasswordAuth(userId)?.apiKey ?? null).toBeNull();
  });

  it('401s without a user identity', async () => {
    const app = makeApp(null);
    expect((await request(app).get(PATH)).status).toBe(401);
    expect((await request(app).put(PATH).send({ token: TOKEN })).status).toBe(401);
    expect((await request(app).delete(PATH)).status).toBe(401);
  });

  it('404s for an unknown user', async () => {
    const res = await request(makeApp('no-such-user')).put(PATH).send({ token: TOKEN });
    expect(res.status).toBe(404);
  });
});
