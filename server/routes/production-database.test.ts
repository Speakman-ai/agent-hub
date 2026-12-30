import '../test/setup.js';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiKey } from '../api-keys-store.js';
import config from '../config.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { getProjectDatabase, listRestores } from '../preview/production-database-store.js';
import { seedProductionDatabase } from '../preview-fixture/production-database.js';
import { createProject, getRequest } from '../test/helpers.js';
import { createUser } from '../users-store.js';

const SECRET = 'database-secret';
let request: supertest.Agent;
let originalApiKey: string | null;
let id: string;
let plain: string;
const keys: Record<'User' | 'Admin', string> = { User: '', Admin: '' };

const SERVICE = {
  INSTANCE: 'hub-production-db',
  REGION: 'us-east-2',
  ADMIN_ARN: 'arn:secret',
  SUBNET_GROUP: 'g',
  SECURITY_GROUP: 'sg-1',
  PARAMETER_GROUP: 'p',
  BACKUP_BUCKET: 'backups',
  MAX_APPS: '9',
  APP_STORAGE_GIB: '5',
  RETENTION_DAYS: '14',
  FINAL_BACKUP_DAYS: '30',
};

beforeAll(async () => {
  request = await getRequest();
  originalApiKey = config.apiKey;
  config.apiKey = null;
  for (const [k, v] of Object.entries(SERVICE)) {
    vi.stubEnv(`AGENT_HUB_PRODUCTION_DATABASE_${k}`, v);
  }
  id = (await createProject({ autonomy: { level: 'supervised' } } as never)).id as string;
  plain = (await createProject({})).id as string;
  seedProductionDatabase(id, 'ready');
  for (const role of ['User', 'Admin'] as const) {
    const user = createUser({
      username: `database-${role}-${Date.now()}@example.com`,
      passwordHash: 'h',
      createdAt: '2026-01-01T00:00:00Z',
    });
    createMembership(user.id, getActiveOrgId(), role);
    keys[role] = createApiKey(user.id, `database-${role}`).token;
  }
  config.apiKey = SECRET;
}, 60_000);

afterAll(() => {
  config.apiKey = originalApiKey;
  vi.unstubAllEnvs();
});

const base = (project: string) => `/api/projects/${project}/production/database`;
const as = (test: supertest.Test, key: string, caller?: 'person' | 'agent') => {
  test.set('x-api-key', key);
  return caller ? test.set('x-agent-hub-gateway-caller', caller) : test;
};
const changes = (project: string): Array<() => supertest.Test> => {
  const spare = getProjectDatabase(getActiveOrgId(), id)!.id;
  return [
    () => request.post(`${base(project)}/restores`).send({ time: '2026-12-30T14:05:09Z' }),
    () => request.post(`${base(project)}/databases/${spare}/use`),
    () => request.delete(`${base(project)}/databases/${spare}`),
    () => request.post(`${base(project)}/password`),
  ];
};

describe('the production database routes', () => {
  it('answer 404 on a project created without the option, whoever asks', async () => {
    for (const key of [SECRET, keys.User, keys.Admin]) {
      await as(request.get(base(plain)), key).expect(404);
      for (const change of changes(plain)) await as(change(), key, 'person').expect(404);
    }
  });

  it('show anybody on the project how the database is, and no secret', async () => {
    const { body } = await as(request.get(base(id)), keys.User).expect(200);
    expect(body).toMatchObject({ state: 'ready', canManage: false, drill: { ok: true } });
    const database = getProjectDatabase(getActiveOrgId(), id)!;
    expect(JSON.stringify(body)).not.toMatch(new RegExp(`${database.name}|postgresql:|password_`));
    expect((await as(request.get(base(id)), keys.Admin)).body.canManage).toBe(true);
  });

  it('refuse a User, and every agent, for each change', async () => {
    for (const change of changes(id)) {
      await as(change(), keys.User, 'person').expect(403);
      for (const [key, caller] of [
        [SECRET, undefined],
        [keys.Admin, 'agent'],
        // A key alone does not say who holds it.
        [keys.Admin, undefined],
      ] as const) {
        const res = await as(change(), key, caller).expect(403);
        expect(res.body.code).toBe('production_database_requires_person');
      }
      await as(change(), keys.Admin, 'person').set('x-agent-hub-session-id', 's1').expect(403);
    }
    expect(getProjectDatabase(getActiveOrgId(), id)!.changingPassword).toBe(false);
  });

  it('let an Admin restore, switch, delete and change the password', async () => {
    const post = (path: string, body?: object) =>
      as(request.post(`${base(id)}${path}`).send(body), keys.Admin, 'person');
    const read = async () => (await as(request.get(base(id)), keys.Admin)).body;
    await post('/restores', { time: 'yesterday' }).expect(400);
    expect((await post('/restores', { time: '2020-01-01T00:00:00Z' }).expect(409)).body.code).toBe(
      'restore_time_not_covered',
    );
    const { backup, databases } = await read();
    const res = await post('/restores', { time: backup.to }).expect(202);
    expect(res.body.restores[0]).toMatchObject({ state: 'restoring', restoreTo: backup.to });
    const database = getProjectDatabase(getActiveOrgId(), id)!;
    expect(listRestores(database.id, 1)[0]!.sourceName).toBe(database.activeName);

    const spare = databases.find((d: { active: boolean }) => !d.active);
    const active = databases.find((d: { active: boolean }) => d.active);
    const switched = await post(`/databases/${spare.id}/use`).expect(200);
    expect(switched.body.databases.find((d: { active: boolean }) => d.active).id).toBe(spare.id);
    const remove = (databaseId: string) =>
      as(request.delete(`${base(id)}/databases/${databaseId}`), keys.Admin, 'person');
    expect((await remove(spare.id).expect(409)).body.code).toBe('database_in_use');
    expect((await remove('nope').expect(409)).body.code).toBe('database_not_found');
    expect((await remove(active.id).expect(200)).body.databases).toHaveLength(1);

    expect((await post('/password').expect(202)).body.password.state).toBe('changing');
  });
});
