/** The seeded refusal, read back through the routes and the alert check the app uses. */
import type supertest from 'supertest';
import { execFileSync } from 'child_process';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { getRequest } from '../test/helpers.js';
import { currentDbHandle, getDb } from '../db.js';
import { loadFinalizeQaRunReport } from '../finalize/qa-fix-findings.js';
import { findProject } from '../project-model.js';
import { TRANSFER_CONTENT_TYPE } from '../project-transfer.js';
import { refusedQaLogins } from '../qa-logins.js';
import { unverifiedInARow } from '../qa-health-alerts.js';
import {
  finalizeQaRoundView,
  parseFinalizeQaRoundMetadata,
} from '../../shared/utils/finalizeQaProgress.js';
import type { QaReadinessState } from '../../shared/utils/qaReadiness.js';
import { seedFixtureQaLogins } from './qa-logins.js';
import { fixtureAgentId, seedPreviewFixture, type HubRequest } from './seed.js';

let agent: supertest.Agent;
const request: HubRequest = async (method, url, body) => {
  let req = agent[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch'](url);
  if (body && 'json' in body) req = req.send(body.json as object);
  else if (body) req = req.set('content-type', TRANSFER_CONTENT_TYPE).send(body.ndjson);
  const res = await req;
  return { status: res.status, body: res.body };
};

beforeAll(async () => {
  agent = await getRequest();
}, 60_000);

it('leaves a project whose QA could not sign in as Clerk, once', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ah-fixture-logins-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'c');
  const projectId = `preview-logins-${Date.now()}`;
  await seedPreviewFixture({ request, cwd, projectId });
  const seed = () => seedFixtureQaLogins({ request, projectId, findProject });
  expect(await seed()).toBe(true);
  expect(await seed()).toBe(false);

  const res = await agent.get(`/api/projects/${projectId}/qa/readiness`).expect(200);
  const state = res.body as QaReadinessState;
  expect(state).toMatchObject({
    level: 'testable',
    canTurnOn: true,
    outOfDate: true,
    brokenLogins: [{ label: 'Clerk', detail: expect.stringContaining('User not found') }],
  });
  const check = (id: string) => state.result!.checks.find((c) => c.id === id);
  expect(check('sign_in')).toMatchObject({ status: 'passed', detail: 'Signed in as "Admin".' });
  expect(check('other_accounts')).toMatchObject({
    status: 'warning',
    detail: expect.stringContaining('"Clerk": "User not found"'),
  });
  // Only the refusal makes it out of date: the setup is the one that was checked.
  getDb().prepare('UPDATE qa_account_logins SET refused_at = NULL').run();
  const later = await agent.get(`/api/projects/${projectId}/qa/readiness`).expect(200);
  expect(later.body.outOfDate).toBe(false);
  getDb()
    .prepare('UPDATE qa_account_logins SET refused_at = 1 WHERE refused_run_id IS NOT NULL')
    .run();

  const project = findProject(projectId)!;
  expect(project.finalizeQa).toMatchObject({ mode: 'advisory' });
  const setup = await agent.get(`/api/projects/${projectId}/finalize/qa-setup`).expect(200);
  expect(setup.body.gaps).toEqual([]);

  const session = getDb()
    .prepare('SELECT id FROM sessions WHERE agent_id = ? AND name = ?')
    .get(fixtureAgentId(projectId, 'dev'), 'Keep card order after a drag') as { id: string };
  const messages = await agent.get(`/api/sessions/${session.id}/messages`).expect(200);
  const rows = (Array.isArray(messages.body) ? messages.body : messages.body.messages) as Array<{
    metadata: string | null;
  }>;
  const [round, ...more] = rows.flatMap((m) => parseFinalizeQaRoundMetadata(m.metadata) ?? []);
  expect(more).toEqual([]);
  const view = finalizeQaRoundView(round!);
  expect(view.headline).toBe('QA could not sign in: 2 of 3 cases not tested');
  expect(view.reason).toContain('"Clerk"');
  expect(view.reason).toContain('User not found');
  expect(view.consequence).toContain('advisory');
  expect(view.cases.map((c) => c.label)).toEqual([
    'Passed',
    'Not tested: QA could not sign in as "Clerk"',
    'Not tested: QA could not sign in as "Clerk"',
  ]);
  // Opening a case shows what QA saw.
  const report = loadFinalizeQaRunReport(
    currentDbHandle(),
    (run) => run.session_id === session.id,
    round!.qaRunId!,
  );
  expect(report!.report.cases[1]!.actual).toContain('User not found');

  // What the alert check goes by: one refused account, whose run is over, and no
  // three runs without a result.
  const [refused, ...others] = refusedQaLogins(projectId);
  expect(others).toEqual([]);
  expect(getDb().prepare('SELECT status FROM qa_runs WHERE id = ?').get(refused!.runId)).toEqual({
    status: 'failed',
  });
  expect(unverifiedInARow(projectId)).toBeNull();
}, 60_000);
