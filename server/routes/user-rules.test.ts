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

const sessionOwners = new Map<string, string>();
vi.mock('../session-ownership.js', async (orig) => ({
  ...((await orig()) as object),
  getSessionOwner: (id: string) => sessionOwners.get(id) ?? null,
}));

const { initOrgsDb, setOrgsDbPathForTests } = await import('../orgs.js');
const { createUser } = await import('../users-store.js');
const { default: createUserRulesRoutes } = await import('./user-rules.js');
const { listPersonalRulesForSession, createUserRule, listUserRules } =
  await import('../user-rules.js');
const { parseRuleFrontmatter, ruleMode } = await import('../project-rules.js');

const PROJECTS = new Set(['proj-1', 'proj-2']);

function makeApp(userId: string | null) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (userId) (req as unknown as { authUserId?: string }).authUserId = userId;
    next();
  });
  app.use(
    createUserRulesRoutes({
      findProject: (id: string) => (PROJECTS.has(id) ? ({ id } as never) : null),
    }),
  );
  return app;
}

let alice: string;
let bob: string;

beforeEach(() => {
  TMP_DIR = mkdtempSync(path.join(tmpdir(), 'user-rules-'));
  setOrgsDbPathForTests(path.join(TMP_DIR, 'orgs.db'));
  initOrgsDb();
  alice = createUser({ username: 'alice', passwordHash: 'x' }).id;
  bob = createUser({ username: 'bob', passwordHash: 'x' }).id;
});

describe('/api/me/rules', () => {
  it('creates, lists, updates and deletes a rule', async () => {
    const app = makeApp(alice);
    const created = await request(app).post('/api/me/rules').send({
      projectId: 'proj-1',
      name: 'style/react',
      globs: '**/*.tsx, src/{a,b}/*.ts',
      body: 'Use hooks.',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      projectId: 'proj-1',
      name: 'style/react',
      globs: ['**/*.tsx', 'src/{a,b}/*.ts'],
      alwaysApply: false,
      mode: 'auto',
      enabled: true,
      body: 'Use hooks.',
    });
    const id = created.body.id as string;

    const list = await request(app).get('/api/me/rules');
    expect(list.body.rules.map((r: { id: string }) => r.id)).toEqual([id]);

    const updated = await request(app)
      .put(`/api/me/rules/${id}`)
      .send({ alwaysApply: true, enabled: false, description: 'React style' });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({
      mode: 'always',
      enabled: false,
      description: 'React style',
    });

    expect((await request(app).delete(`/api/me/rules/${id}`)).status).toBe(204);
    expect((await request(app).get('/api/me/rules')).body.rules).toEqual([]);
    expect((await request(app).delete(`/api/me/rules/${id}`)).status).toBe(404);
  });

  it('requires a signed-in user', async () => {
    expect((await request(makeApp(null)).get('/api/me/rules')).status).toBe(401);
  });

  it('lets an agent with the global key act as its session owner', async () => {
    sessionOwners.set('sess-a', alice);
    const created = await request(makeApp(null))
      .post('/api/me/rules')
      .set('X-Agent-Hub-Session-Id', 'sess-a')
      .send({ projectId: 'proj-1', name: 'brief-issues', body: 'Keep issues brief.' });
    expect(created.status).toBe(201);
    expect(listUserRules(alice).map((r) => r.name)).toEqual(['brief-issues']);
    expect(listUserRules(bob)).toEqual([]);
    const unknown = await request(makeApp(null))
      .get('/api/me/rules')
      .set('X-Agent-Hub-Session-Id', 'sess-nobody');
    expect(unknown.status).toBe(401);
  });

  it('ignores the session header when the caller is signed in', async () => {
    sessionOwners.set('sess-a', alice);
    await request(makeApp(bob))
      .post('/api/me/rules')
      .set('X-Agent-Hub-Session-Id', 'sess-a')
      .send({ name: 'mine', body: 'x' });
    expect(listUserRules(bob).map((r) => r.name)).toEqual(['mine']);
    expect(listUserRules(alice)).toEqual([]);
  });

  it("hides and protects one user's rules from another", async () => {
    const a = await request(makeApp(alice))
      .post('/api/me/rules')
      .send({ name: 'mine', body: 'secret' });
    const id = a.body.id as string;
    const asBob = makeApp(bob);
    expect((await request(asBob).get('/api/me/rules')).body.rules).toEqual([]);
    expect((await request(asBob).put(`/api/me/rules/${id}`).send({ body: 'x' })).status).toBe(404);
    expect((await request(asBob).delete(`/api/me/rules/${id}`)).status).toBe(404);
    // Bob can use the same name; uniqueness is per user.
    expect(
      (await request(asBob).post('/api/me/rules').send({ name: 'mine', body: 'b' })).status,
    ).toBe(201);
    expect(listUserRules(alice)[0].body).toBe('secret');
    expect(listPersonalRulesForSession(bob, 'proj-1').map((r) => r.body)).toEqual(['b']);
  });

  it('filters by project: that project plus all-project rules', async () => {
    const app = makeApp(alice);
    for (const body of [
      { projectId: 'proj-1', name: 'one', body: '1' },
      { projectId: 'proj-2', name: 'two', body: '2' },
      { name: 'all', body: 'a' },
    ]) {
      expect((await request(app).post('/api/me/rules').send(body)).status).toBe(201);
    }
    const names = async (q: string) =>
      (await request(app).get(`/api/me/rules${q}`)).body.rules.map((r: { name: string }) => r.name);
    expect(await names('?projectId=proj-1')).toEqual(['one', 'all']);
    expect(await names('?projectId=proj-2')).toEqual(['two', 'all']);
    expect(await names('')).toEqual(['one', 'two', 'all']);
  });

  it('rejects a duplicate name in one scope but allows it across scopes', async () => {
    const app = makeApp(alice);
    const post = (body: object) => request(app).post('/api/me/rules').send(body);
    expect((await post({ name: 'x', body: '1' })).status).toBe(201);
    expect((await post({ name: 'x', body: '2' })).status).toBe(409);
    expect((await post({ projectId: 'proj-1', name: 'x', body: '3' })).status).toBe(201);
    expect((await post({ projectId: 'proj-1', name: 'x', body: '4' })).status).toBe(409);
  });

  it('validates the body size, name, globs and project', async () => {
    const app = makeApp(alice);
    const post = (body: object) => request(app).post('/api/me/rules').send(body);
    expect((await post({ name: 'ok', body: 'a'.repeat(32 * 1024) })).status).toBe(201);
    expect((await post({ name: 'big', body: 'a'.repeat(32 * 1024 + 1) })).status).toBe(400);
    // Multi-byte characters count as bytes, not characters.
    expect((await post({ name: 'wide', body: 'é'.repeat(16 * 1024 + 1) })).status).toBe(400);
    expect((await post({ name: '../x', body: '' })).status).toBe(400);
    expect((await post({ name: 'g', body: '', globs: [1] })).status).toBe(400);
    expect((await post({ projectId: 'nope', name: 'p', body: '' })).status).toBe(400);
  });

  it('takes under ?projectId exactly the rules GET lists for that project', async () => {
    const app = makeApp(alice);
    const post = (body: object) => request(app).post('/api/me/rules').send(body);
    const own = (await post({ projectId: 'proj-1', name: 'own', body: '' })).body.id as string;
    const all = (await post({ name: 'all', body: '' })).body.id as string;
    expect((await request(app).delete(`/api/me/rules/${own}?projectId=proj-2`)).status).toBe(404);
    const toggled = await request(app)
      .put(`/api/me/rules/${all}?projectId=proj-1`)
      .send({ enabled: false });
    expect(toggled.status).toBe(200);
    expect(toggled.body).toMatchObject({ projectId: null, enabled: false });
    expect((await request(app).delete(`/api/me/rules/${all}?projectId=proj-2`)).status).toBe(204);
    expect((await request(app).delete(`/api/me/rules/${own}?projectId=proj-1`)).status).toBe(204);
  });
});

describe('listPersonalRulesForSession', () => {
  it('returns enabled rules in the committed shape with the same mode derivation', () => {
    const cases = [
      { name: 'always', alwaysApply: true, globs: ['*.ts'], description: 'd' },
      { name: 'auto', globs: ['*.ts'], description: 'd' },
      { name: 'agent', description: 'when testing' },
      { name: 'manual' },
    ];
    for (const c of cases) createUserRule(alice, { ...c, projectId: 'proj-1', body: c.name });
    createUserRule(alice, { name: 'off', body: 'x', enabled: false });

    const rules = listPersonalRulesForSession(alice, 'proj-1');
    expect(rules.map((r) => r.name)).toEqual([
      'personal:agent',
      'personal:always',
      'personal:auto',
      'personal:manual',
    ]);
    for (const r of rules) {
      const yaml = [
        '---',
        r.description ? `description: ${r.description}` : '',
        r.globs.length ? `globs: ${r.globs.join(',')}` : '',
        `alwaysApply: ${r.alwaysApply}`,
        '---',
        r.body,
      ].join('\n');
      expect(r.mode).toBe(ruleMode(parseRuleFrontmatter(yaml)));
      expect(r).toMatchObject({ source: 'personal', path: '', parseError: null });
      expect(r.bytes).toBe(Buffer.byteLength(r.body));
    }
    expect(rules.find((r) => r.name === 'personal:agent')!.mode).toBe('agent');
  });

  it('prefers the project rule over an all-project rule of the same name', () => {
    createUserRule(alice, { name: 'tone', body: 'everywhere' });
    createUserRule(alice, { projectId: 'proj-1', name: 'tone', body: 'here' });
    expect(listPersonalRulesForSession(alice, 'proj-1').map((r) => r.body)).toEqual(['here']);
    expect(listPersonalRulesForSession(alice, 'proj-2').map((r) => r.body)).toEqual(['everywhere']);
  });

  it('keeps a project rule to the Server it was written on', () => {
    createUserRule(alice, { projectId: 'proj-1', name: 'a', body: 'x' }, 'default');
    createUserRule(alice, { projectId: 'proj-1', name: 'b', body: 'y' }, 'other-server');
    expect(listPersonalRulesForSession(alice, 'proj-1', 'default').map((r) => r.body)).toEqual([
      'x',
    ]);
    expect(listPersonalRulesForSession(alice, 'proj-1', 'other-server').map((r) => r.body)).toEqual(
      ['y'],
    );
    expect(listUserRules(alice, { serverId: 'other-server' })[0].projectId).toBe('proj-1');
  });
});
