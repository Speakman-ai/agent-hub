import type supertest from 'supertest';
import { getDb, getStmts } from '../db.js';
import { TRANSFER_CONTENT_TYPE } from '../project-transfer.js';
import { getRequest } from '../test/helpers.js';
import type { FinalizeRunRow, FinalizeRunStepRow } from '../types.js';
import { seedFixtureFirstJobs } from './first-jobs.js';
import { FIRST_JOBS_SAMPLES, type FirstJobsSample } from './fixture.js';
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

describe('the sample runs with first jobs', () => {
  it('show the same after a restart, with logs to open', async () => {
    const projectId = `preview-first-jobs-${Date.now()}`;
    await seedPreviewFixture({ request, cwd: '/tmp', projectId });
    await seedFixtureFirstJobs(projectId);
    await seedFixtureFirstJobs(projectId);

    const shown = (key: FirstJobsSample) => {
      const { name } = FIRST_JOBS_SAMPLES.find((s) => s.key === key)!;
      const { id } = getDb()
        .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
        .get(fixtureAgentId(projectId, 'dev'), name) as { id: string };
      const run = getStmts().getLatestFinalizeRunForSession.get(id) as FinalizeRunRow;
      const blocks = getDb()
        .prepare(
          "SELECT metadata FROM messages WHERE session_id = ? AND role = 'system' ORDER BY rowid",
        )
        .pluck()
        .all(id)
        .map((m) => JSON.parse(m as string) as Record<string, unknown>);
      const kinds = blocks.map((b) => String(b.kind).replace('finalize_', ''));
      const steps = getStmts().listFinalizeRunStepsForRun.all(run.id) as FinalizeRunStepRow[];
      return { run, blocks, kinds, steps };
    };
    const start = ['run_started', 'rebase_result', 'review_round'];
    const withFix = [...start, 'checks_round', 'fix_dispatch'];

    expect(shown('failed').kinds).toEqual(withFix);
    const both = shown('failedWithFindings');
    expect(both.kinds).toEqual(withFix);
    expect(both.blocks.at(-1)).toMatchObject({
      failedStepName: expect.stringContaining('Run rules'),
      ...{ reviewerVerdict: 'changes_requested', reviewerThreadCount: 1 },
    });
    expect(shown('passed').kinds).toEqual([...start, 'checks_round', 'ready_to_push']);
    expect(shown('besideReview').kinds).toEqual(start.slice(0, 2));
    expect(shown('outlastsReview').kinds).toEqual(start);
    expect(shown('withoutSetting').kinds).toEqual(withFix);
    expect(shown('noRunner').kinds).toEqual(start);

    for (const key of ['failed', 'passed'] as const) {
      const { run, steps } = shown(key);
      const rules = steps.find((s) => s.job_id === 'rules')!;
      const res = await api.get(
        `/api/projects/${projectId}/finalize/${run.id}/steps/${rules.step_index}/output`,
      );
      expect(JSON.stringify(res.body)).toContain(
        key === 'failed' ? 'starts Git directly' : '12 passed',
      );
    }
  }, 120_000);
});
