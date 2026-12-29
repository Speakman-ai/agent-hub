import type supertest from 'supertest';
import { TRANSFER_CONTENT_TYPE } from '../project-transfer.js';
import { __resetLandingTurnsForTests } from '../finalize/landing-turn.js';
import { getRequest } from '../test/helpers.js';
import { getDb } from '../db.js';
import { seedFixtureLandingRuns } from './landing-runs.js';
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
afterAll(() => __resetLandingTurnsForTests());

describe('the sample landing line', () => {
  it('waits to land straight from QA, with one entry that names the sessions ahead', async () => {
    const projectId = `preview-landing-${Date.now()}`;
    await seedPreviewFixture({ request, cwd: '/tmp', projectId });
    await seedFixtureLandingRuns({ request, projectId });

    const { id } = getDb()
      .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
      .get(fixtureAgentId(projectId, 'dev'), 'Fit two more cards per column') as { id: string };
    const session = await api.get(`/api/sessions/${id}`).expect(200);
    expect(session.body).toMatchObject({
      state: 'waiting_to_land',
      finalize_status: 'running',
      finalize_phase: 'waiting_to_land',
    });

    const entries = getDb()
      .prepare(
        `SELECT id FROM messages WHERE session_id = ? AND metadata LIKE '%"finalize_landing_wait"%'`,
      )
      .all(id) as Array<{ id: string }>;
    expect(entries).toHaveLength(1);
    const ahead = await api
      .get(`/api/sessions/${id}/finalize/landing-waits/${entries[0].id}`)
      .expect(200);
    expect(ahead.body.hidden).toBe(0);
    expect(ahead.body.runs.map((r: { name: string }) => r.name)).toEqual([
      'Raise the card limit per column',
      'Fit one more card per column',
    ]);

    // The same from an Orchestrate chat, whose rail lists the sessions it started.
    const chat = getDb()
      .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
      .get(fixtureAgentId(projectId, 'dev'), 'Coordinate the title limits') as { id: string };
    expect((await api.get(`/api/sessions/${chat.id}`).expect(200)).body.session_mode).toBe(
      'orchestrate',
    );
    const spawned = await api.get(`/api/sessions/${chat.id}/spawned`).expect(200);
    const states = Object.fromEntries(
      spawned.body.sessions.map((s: { name: string; state: string }) => [s.name, s.state]),
    );
    expect(states).toEqual({
      'Limit card titles to 60 characters': 'running_tests',
      'Limit epic names to 60 characters': 'waiting_to_land',
    });
  }, 60_000);
});
