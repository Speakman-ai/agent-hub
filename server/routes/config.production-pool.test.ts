import '../test/setup.js';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getRequest } from '../test/helpers.js';

let request: supertest.Agent;
beforeAll(async () => {
  request = await getRequest();
}, 60_000);
afterAll(async () => {
  await request
    .patch('/api/config')
    .send({ productionPoolEnabled: false, productionPoolMaxHosts: null });
});

const patch = (body: object) => request.patch('/api/config').send(body);
const get = async () => (await request.get('/api/config').expect(200)).body;

describe('the production pool in PATCH /api/config', () => {
  it('is off until an Owner turns it on', async () => {
    expect(await get()).toMatchObject({
      productionPoolEnabled: false,
      productionPoolMaxHosts: null,
    });
    await patch({ productionPoolEnabled: true, productionPoolMaxHosts: 3 }).expect(200);
    expect(await get()).toMatchObject({ productionPoolEnabled: true, productionPoolMaxHosts: 3 });
    await patch({ productionPoolEnabled: false, productionPoolMaxHosts: null }).expect(200);
  });

  it('refuses an agent, which could otherwise raise what the Hub pays for', async () => {
    const res = await patch({ productionPoolEnabled: true })
      .set('X-Agent-Hub-Session-Id', 'some-session')
      .expect(403);
    expect(res.body.code).toBe('production_pool_requires_owner');
    expect((await get()).productionPoolEnabled).toBe(false);
  });

  it('refuses values that are not a switch or a host count', async () => {
    await patch({ productionPoolEnabled: 'yes' }).expect(400);
    for (const productionPoolMaxHosts of [0, 1.5, 51, '3']) {
      await patch({ productionPoolMaxHosts }).expect(400);
    }
  });
});
