import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type supertest from 'supertest';
import { getDb, getStmts } from '../db.js';
import { inspectBaseDrift } from '../finalize/base-drift.js';
import { cleanMergeJobsDueAtPush } from '../finalize/clean-merge.js';
import { loadCiConfigFromFile } from '../finalize/ci-config.js';
import { TRANSFER_CONTENT_TYPE } from '../project-transfer.js';
import { getRequest } from '../test/helpers.js';
import type { FinalizeRunRow, SessionRow } from '../types.js';
import { createCheckout } from './bulk/create-hub.js';
import { NO_CLEAN_MERGE_JOBS_SESSION, seedFixtureCleanMerge } from './clean-merge.js';
import { seedFixtureMovedPastPulls } from './collisions.js';
import {
  CLEAN_MERGE_CLASH_SESSION_NAME,
  CLEAN_MERGE_PUSH_SESSION_NAME,
  CLEAN_MERGE_REFUSED_SESSION_NAME,
} from './fixture.js';
import { seedFixtureRepository } from './repository.js';
import { fixtureAgentId, seedPreviewFixture, type HubRequest } from './seed.js';

let api: supertest.Agent;
const request: HubRequest = async (method, url, body) => {
  let req = api[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch'](url);
  if (body && 'json' in body) req = req.send(body.json as object);
  else if (body) req = req.set('content-type', TRANSFER_CONTENT_TYPE).send(body.ndjson);
  const res = await req;
  return { status: res.status, body: res.body };
};

beforeAll(async () => {
  api = await getRequest();
}, 60_000);

const sessionOf = (agentId: string, name: string): SessionRow =>
  getDb()
    .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
    .get(agentId, name) as SessionRow;
const said = (sessionId: string): string[] =>
  (
    getDb()
      .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'system'")
      .all(sessionId) as Array<{ content: string }>
  ).map((m) => m.content);

/** What pressing Push on the session's passed run would find still to be checked. */
async function dueAtPush(session: SessionRow): Promise<string[] | null> {
  const worktreePath = session.worktree_path!;
  const run = getStmts().getLatestFinalizeRunForSession.get(session.id) as FinalizeRunRow;
  expect(run.status).toBe('ready_to_push');
  const drift = await inspectBaseDrift({
    ...{ worktreePath, baseBranch: 'main', hazardPaths: [] },
    ...{ validatedBaseSha: run.validated_base_sha, headSha: run.validated_head_sha! },
  });
  expect(drift).toMatchObject({ kind: 'clear', reason: 'no_collision' });
  const ci = path.join(worktreePath, '.agent-hub/ci.yaml');
  return cleanMergeJobsDueAtPush({
    ...{ run, worktreePath, drift, loadConfig: () => loadCiConfigFromFile(ci) },
  });
}

it('leaves two pushable runs that main moved past, a clash and a refused push, once', async () => {
  const projectId = `preview-clean-merge-${Date.now()}`;
  const undeclaredProjectId = `${projectId}-undeclared`;
  const cwd = path.join(mkdtempSync(path.join(tmpdir(), 'fixture-clean-merge-')), 'app');
  createCheckout(cwd, 'App');
  await seedPreviewFixture({ request, cwd, projectId });
  await seedFixtureRepository({ request, projectId, cwd, pollMs: 20 });
  await seedFixtureMovedPastPulls({ request, projectId });
  const seed = () => seedFixtureCleanMerge({ request, projectId, undeclaredProjectId });
  await seed();

  const dev = fixtureAgentId(projectId, 'dev');
  const push = sessionOf(dev, CLEAN_MERGE_PUSH_SESSION_NAME);
  expect(push.finalize_automation).toBe('manual');
  expect(await dueAtPush(push)).toEqual(['consistency']);
  const other = sessionOf(`${undeclaredProjectId}-dev`, NO_CLEAN_MERGE_JOBS_SESSION);
  expect(await dueAtPush(other)).toBeNull();

  // Not spelled out: the sample repo holds this file, see LANDED_JOB.
  const clash = said(sessionOf(dev, CLEAN_MERGE_CLASH_SESSION_NAME).id);
  expect(clash.at(-1)).toMatch(
    /- "Add the nightly export job" \([0-9a-f]{9}\): the failure names nightly(-\w+){2}$/m,
  );
  const refused = said(sessionOf(dev, CLEAN_MERGE_REFUSED_SESSION_NAME).id);
  expect(refused).toEqual([expect.stringContaining('runs only the checks for that')]);

  await seed();
  expect(said(sessionOf(dev, CLEAN_MERGE_CLASH_SESSION_NAME).id)).toEqual(clash);
  expect(await dueAtPush(push)).toEqual(['consistency']);
}, 120_000);
