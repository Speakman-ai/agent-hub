/** Through `server/index.ts`, because what matters is what runs before these routes. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type supertest from 'supertest';
import { getActiveOrgId } from '../orgs.js';
import { insertSinkEnvironment } from '../preview/production-email-store.js';
import { getRequest } from './helpers.js';
import { setUpEdgeHub } from './production-edge.js';
import { MAIL_ENV } from './production-mail.js';

const SINK = '/api/mail-sink/v1/messages';
const REPORT = '/api/production-mail/report';
const KB = 1024;
let request: supertest.Agent;
let hub: { tearDown(): void };

beforeAll(async () => {
  request = await getRequest();
  hub = setUpEdgeHub();
  for (const [name, value] of Object.entries(MAIL_ENV)) vi.stubEnv(name, value);
  insertSinkEnvironment(
    { orgId: getActiveOrgId(), projectId: 'shop' },
    'pr-1',
    'sink-token',
    Date.now(),
  );
}, 60_000);
afterAll(() => {
  hub.tearDown();
  vi.unstubAllEnvs();
});

const post = (url: string, token: string, body: string) =>
  request
    .post(url)
    .set('Authorization', `Bearer ${token}`)
    .set('Content-Type', 'application/json')
    .send(body);
const mailOf = (size: number) =>
  JSON.stringify({ to: 'ann@example.org', subject: 'Hi', text: 'x', pad: 'x'.repeat(size) });

describe('the limits of the mail routes in the whole app', () => {
  it('hold in the sink of test environments, in the words of the relay', async () => {
    const good = JSON.stringify({ to: 'ann@example.org', subject: 'Hi', text: 'x' });
    expect((await post(SINK, 'sink-token', good)).status).toBe(202);
    for (const url of [SINK, SINK.toUpperCase().replace('/V1/', '/v1/')]) {
      const large = await post(url, 'sink-token', mailOf(600 * KB));
      expect(large.status, url).toBe(413);
      expect(large.body.code).toBe('too_large');
    }
    const broken = await post(SINK, 'sink-token', '{');
    expect(broken.status).toBe(400);
    expect(broken.body.code).toBe('invalid_request');
  });

  it('hold for the reports of the relay', async () => {
    const report = (size: number) => JSON.stringify({ apps: 'x', pad: 'x'.repeat(size) });
    expect((await post(REPORT, 'relay-token', report(5 * KB * KB))).status).toBe(413);
    // A report of an ordinary size is read, and refused for what it says.
    const read = await post(REPORT, 'relay-token', report(600 * KB));
    expect(read.status).toBe(400);
    expect(read.body.error).toContain('Not a valid report');
  });

  it('come after the token, so a stranger has nothing read', async () => {
    for (const url of [SINK, REPORT]) {
      // Not JSON and too large: either would show if it had been read.
      expect((await post(url, 'wrong', '{'.repeat(600 * KB))).status, url).toBe(401);
    }
  });

  it('leave other JSON routes as they are', async () => {
    const name = 'x'.repeat(600 * KB);
    const res = await request.post('/api/projects').send({ id: 'large', name, mode: 'x' });
    expect(res.body).toEqual({ error: 'mode must be "dev", "workflow", or null' });
    const broken = await post('/api/projects', 'x', '{');
    expect(broken.body).toEqual({ error: 'Invalid request body' });
  });
});
