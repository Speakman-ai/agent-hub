import { execFileSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { getRequest } from '../test/helpers.js';
import { currentDbHandle } from '../db.js';
import { listQaHistory } from '../finalize/qa-history.js';
import { findProject } from '../project-model.js';
import { seedFixtureQaEngineFaults } from './qa-engine-faults.js';
import type { HubRequest } from './seed.js';

beforeAll(async () => {
  await getRequest();
}, 60_000);

it('leaves a change QA broke on in each project, once', async () => {
  const agent = await getRequest();
  const request: HubRequest = async (_method, url, body) => {
    const res = await agent.post(url).send((body as { json: object }).json);
    return { status: res.status, body: res.body };
  };
  const [projectId, engineDownProjectId] = ['a', 'b'].map((n) => `engine-${n}-${Date.now()}`);
  await agent.post('/api/projects').send({ id: projectId, name: 'A', cwd: '/tmp' }).expect(201);
  const opts = { request, cwd: '/tmp', projectId: projectId!, engineDownProjectId, findProject };
  await seedFixtureQaEngineFaults(opts);
  await seedFixtureQaEngineFaults(opts);

  expect(findProject(engineDownProjectId!)!.finalizeQa).toEqual({ mode: 'advisory' });
  for (const id of [projectId!, engineDownProjectId!]) {
    const { entries } = listQaHistory(
      currentDbHandle(),
      { all: true, userId: null },
      { projectId: id, filter: 'all', limit: 10 },
    );
    expect(entries).toMatchObject([
      { headline: 'QA itself is broken', casesPassed: 1, casesTotal: 3 },
    ]);
  }
}, 60_000);

it('has a stand-in CLI that can fail like the real one', () => {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agent-cli.sh');
  const run = (prompt: string) =>
    execFileSync('sh', [cli, '--output-format', 'stream-json', '--', prompt], {
      input: '',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  expect(run('stop without a reply').trim().split('\n')).toHaveLength(1);
  const cut = run('break off halfway');
  expect(cut).toContain('text_delta');
  expect(cut).not.toContain('"type":"result"');
  expect(run('reply with a diagnostic')).toContain('"type":"result"');
}, 60_000);
