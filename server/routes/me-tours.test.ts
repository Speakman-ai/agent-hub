import '../test/setup.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

let TMP_DIR = '';
vi.mock('../config.js', async (orig) => {
  const actual = (await orig()) as { default: Record<string, unknown> };
  return {
    ...actual,
    default: new Proxy(actual.default, {
      get(target, prop) {
        if (prop === 'dataDir') return TMP_DIR;
        if (prop === 'apiKey') return null;
        return Reflect.get(target, prop);
      },
    }),
  };
});

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { default: createMeToursRoutes } = await import('./me-tours.js');

type Caller = { userId?: string; localBypass?: boolean };

function makeApp(caller: Caller) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const r = req as unknown as { authUserId?: string; authLocalOrgBypass?: boolean };
    if (caller.userId) r.authUserId = caller.userId;
    if (caller.localBypass) r.authLocalOrgBypass = true;
    next();
  });
  app.use(createMeToursRoutes());
  return app;
}

let alice: string;
let bob: string;

beforeEach(() => {
  TMP_DIR = mkdtempSync(path.join(tmpdir(), 'me-tours-'));
  setOrgsDbPathForTests(path.join(TMP_DIR, 'orgs.db'));
  initOrgsDb();
  alice = createUser({ username: 'alice', passwordHash: 'x' }).id;
  bob = createUser({ username: 'bob', passwordHash: 'x' }).id;
});

describe('/api/me/tours', () => {
  it('starts empty, then reads back what was written', async () => {
    const app = makeApp({ userId: alice });
    expect((await request(app).get('/api/me/tours').expect(200)).body).toEqual({ tours: [] });

    const put = await request(app)
      .put('/api/me/tours/main')
      .send({ status: 'completed', version: 1, completedParts: ['a'] })
      .expect(200);
    expect(put.body).toMatchObject({
      tourId: 'main',
      status: 'completed',
      version: 1,
      completedParts: ['a'],
    });

    await request(app)
      .put('/api/me/tours/main')
      .send({ status: 'completed', version: 2, completedParts: ['b', 'a', 'a'] })
      .expect(200);
    const list = await request(app).get('/api/me/tours').expect(200);
    expect(list.body.tours).toHaveLength(1);
    expect(list.body.tours[0]).toMatchObject({
      tourId: 'main',
      status: 'completed',
      version: 2,
      completedParts: ['a', 'b'],
    });
  });

  it('keeps each user to their own rows', async () => {
    await request(makeApp({ userId: alice }))
      .put('/api/me/tours/main')
      .send({ status: 'dismissed', version: 1 })
      .expect(200);
    const bobs = await request(makeApp({ userId: bob }))
      .get('/api/me/tours')
      .expect(200);
    expect(bobs.body.tours).toEqual([]);
    const alices = await request(makeApp({ userId: alice }))
      .get('/api/me/tours')
      .expect(200);
    expect(alices.body.tours[0]).toMatchObject({ status: 'dismissed', completedParts: [] });
  });

  it('gives the local desktop owner its own rows', async () => {
    const app = makeApp({ localBypass: true });
    await request(app)
      .put('/api/me/tours/main')
      .send({ status: 'completed', version: 1, completedParts: ['a', 'b'] })
      .expect(200);
    const list = await request(app).get('/api/me/tours').expect(200);
    expect(list.body.tours[0]).toMatchObject({ tourId: 'main', status: 'completed' });
    const alices = await request(makeApp({ userId: alice }))
      .get('/api/me/tours')
      .expect(200);
    expect(alices.body.tours).toEqual([]);
  });

  it('returns 401 without a caller', async () => {
    const app = makeApp({});
    await request(app).get('/api/me/tours').expect(401);
    await request(app)
      .put('/api/me/tours/main')
      .send({ status: 'completed', version: 1 })
      .expect(401);
  });

  it('rejects bad ids and bodies', async () => {
    const app = makeApp({ userId: alice });
    await request(app)
      .put('/api/me/tours/Bad_Id')
      .send({ status: 'completed', version: 1 })
      .expect(400);
    await request(app).put('/api/me/tours/main').send({ status: 'seen', version: 1 }).expect(400);
    await request(app)
      .put('/api/me/tours/main')
      .send({ status: 'completed', version: 0 })
      .expect(400);
    await request(app)
      .put('/api/me/tours/main')
      .send({ status: 'completed', version: 1, extra: true })
      .expect(400);
  });
});
