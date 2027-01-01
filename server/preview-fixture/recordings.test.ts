import type supertest from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { autonomy } from '../test/autonomy.js';
import { createProject, getRequest } from '../test/helpers.js';
import { getStmts } from '../db.js';
import { findProject } from '../project-model.js';
import { TRANSFER_CONTENT_TYPE } from '../project-transfer.js';
import { listSessionSegments } from '../replays/segment-store.js';
import {
  failedPage,
  menuPage,
  ordinaryPage,
  seedBrokenStylesPage,
  seedMenuPage,
  seedRecordings,
  visitParts,
} from './recordings.js';
import type { HubRequest } from './seed.js';

let request: supertest.Agent;
const ids: string[] = [];
const uploads: string[] = [];
const send: HubRequest = async (_method, path, body, headers) => {
  uploads.push(path);
  const res = await request
    .post(path)
    .set({ ...headers, 'content-type': TRANSFER_CONTENT_TYPE })
    .send((body as { ndjson: string }).ndjson);
  if (res.body.replayId) ids.push(res.body.replayId);
  return { status: res.status, body: res.body };
};

beforeAll(async () => {
  request = await getRequest();
  await createProject({ id: 'self-running-setup-ready', cwd: '/tmp' });
  await createProject({ id: 'harbor-ledger', cwd: '/tmp' });
  findProject('self-running-setup-ready')!.autonomy = autonomy();
}, 60_000);

it('uploads recordings with secrets, once, that the Hub cleans only in the self-running project', async () => {
  const at = 1_800_000_000_000;
  for (const events of [failedPage(at), visitParts(at)]) {
    expect(JSON.stringify(events)).toContain('SECRET');
  }
  await seedRecordings(send);
  await seedRecordings(send);
  expect(uploads).toHaveLength(4);
  expect(ids).toHaveLength(2);
  const listed = await request.get('/api/projects/harbor-ledger/replays');
  expect(listed.body.replays).toMatchObject([{ pageUrl: 'https://ledger.example.com/list' }]);
  const read = async (id: string) => (await request.get(`/api/replays/${id}/events`)).body.events;
  const failed = await read(ids[0]!);
  expect(failed).toHaveLength(failedPage(at).length);
  expect(JSON.stringify(failed)).not.toMatch(/SECRET|suffix|user:|Corner|Search|Added|Product/);
  const text = JSON.stringify(failed);
  for (const kept of [
    ...['"/reset"', '"https://a.example/x"', '"/i.png 1x, /i@2x.png 2x"', '"/search"', '/bg.png'],
    ...['"/i.png 1x"', '"/orders/1042"', '"src":"about:blank"', '"href":"#icon"'],
    ...['image', 'changed-hash', 'changed-query'].map(
      (name) => `"https://example.com/${name}.png"`,
    ),
    ...['"textContent":"****** ****"', '"name":"csrf","value":"******"'],
    ...['.top{background:#1d4ed8', 'border:1px solid #ccc'],
  ]) {
    expect(text).toContain(kept);
  }
  const visit = 'self-running-setup-ready-visit';
  const segments = listSessionSegments(getStmts(), visit);
  expect(segments).toHaveLength(2);
  for (const { id } of segments) {
    const { body } = await request.get(`/api/replays/sessions/${visit}/segments/${id}/events`);
    expect(body.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toContain('SECRET');
  }
  const ordinary = await read(ids[1]!);
  expect(ordinary.map((e: { data: unknown }) => e.data)).toEqual(
    ordinaryPage(at).map((e) => e.data),
  );
});

it('uploads a page with malformed references in its styles, of which nothing is stored', async () => {
  await seedBrokenStylesPage(send);
  const { body } = await request.get(`/api/replays/${ids.at(-1)}/events`);
  const text = JSON.stringify(body.events);
  expect(text).not.toMatch(/SECRET|data:image|aped/);
  for (const kept of ['/plain.png', '/quoted.png', '.top{background:#1d4ed8', 'about:blank']) {
    expect(text).toContain(kept);
  }
});

it('uploads a page with a click, which is stored with what the page is drawn by', async () => {
  await seedMenuPage(send);
  const { body } = await request.get(`/api/replays/${ids.at(-1)}/events`);
  const text = JSON.stringify(body.events);
  expect(text).not.toMatch(/SECRET|--next|--props/);
  for (const kept of ['--brand:#1d4ed8', '--accent:24 95% 53%', '--gap:16px', '"href":"#check"']) {
    expect(text).toContain(kept);
  }
  const clicks = (events: Array<{ data: object }>) =>
    events.map((e) => e.data as { source?: number }).filter((data) => data.source === 2);
  expect(clicks(body.events)).toHaveLength(3);
  expect(clicks(body.events)).toEqual(clicks(menuPage(0)));
});
