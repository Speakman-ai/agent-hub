import type supertest from 'supertest';
import { getDb } from '../db.js';
import { getOrgsDb } from '../orgs.js';
import { TRANSFER_CONTENT_TYPE } from '../project-transfer.js';
import { getRequest } from '../test/helpers.js';
import { seedFixtureDiskFull } from './disk-full.js';
import { DISK_FULL_SESSION_NAME } from './fixture.js';
import { fixtureAgentId, seedPreviewFixture, type HubRequest } from './seed.js';

let api: supertest.Agent;
const request: HubRequest = async (method, path, body) => {
  let req = api[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch'](path);
  if (body && 'json' in body) req = req.send(body.json as object);
  else if (body) req = req.set('content-type', TRANSFER_CONTENT_TYPE).send(body.ndjson);
  const res = await req;
  return { status: res.status, body: res.body };
};

beforeAll(async () => {
  api = await getRequest();
}, 60_000);

describe('the sample of a full disk', () => {
  it('shows the wait, its end and one alert, and adds nothing on a restart', async () => {
    const projectId = `preview-disk-${Date.now()}`;
    await seedPreviewFixture({ request, cwd: '/tmp', projectId });
    expect(await seedFixtureDiskFull(projectId)).toBe(true);
    expect(await seedFixtureDiskFull(projectId)).toBe(false);

    const { id } = getDb()
      .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
      .get(fixtureAgentId(projectId, 'dev'), DISK_FULL_SESSION_NAME) as { id: string };
    const said = getDb()
      .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'system'")
      .pluck()
      .all(id) as string[];
    expect(said.filter((t) => t.includes('system disk was full'))).toHaveLength(1);
    expect(said.filter((t) => t.includes('disk_full_timeout'))).toHaveLength(1);
    const alerts = getOrgsDb().prepare('SELECT level FROM disk_space_alerts').pluck().all();
    expect(alerts).toEqual(['critical']);
  }, 60_000);
});
