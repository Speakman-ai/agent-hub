/**
 * The setup status of a self-running project, over HTTP against real repositories:
 * each row's states, that the default branch decides, and that no other project
 * has it. No engine and no network.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertestOf from 'supertest';
import type supertest from 'supertest';
import { autonomy } from './test/autonomy.js';
import { getRequest } from './test/helpers.js';
import { currentDbHandle, getDb, getStmts } from './db.js';
import { upsertServerCiConfig } from './finalize/ci-config-store.js';
import { flushLogWriteQueue } from './logs/log-write-queue.js';
import { createCheckout } from './preview-fixture/bulk/create-hub.js';
import {
  commitSetupFiles,
  seedSetupStatus,
  type SeedSetup,
} from './preview-fixture/setup-status.js';
import { BILLING_ITEM_IDS } from './billing/billing-check-store.js';
import { OUTREACH_ITEM_IDS } from './outreach-site-store.js';
import { SETUP_STATUS_CACHE_MS, readSetupStatus } from './project-setup-status.js';
import { recordQaNotApplicable } from './qa-setup-turn-on.js';
import createProjectSetupStatusRoutes from './routes/project-setup-status.js';
import { mintRumClient } from './rum-clients-store.js';
import { getActiveOrgId, getOrgsDb } from './orgs.js';
import { EDGE_ENV } from './test/production-edge.js';
import {
  deleteDomain,
  ensureAddressLabel,
  insertDomain,
  insertRequest,
  patchDomain,
} from './preview/production-domains-store.js';
import {
  insertInstance,
  patchInstance,
  setCurrentInstanceId,
} from './preview/production-environment-store.js';
import { mergeTriggerFor } from './deploy/production-merge-trigger.js';
import { deleteTrigger, updateTrigger } from './deploy/deployment-trigger-store.js';
import { noteAppState, noteUsage } from './preview/production-health-history.js';
import { storeOutput } from './preview/production-output.js';
import { getInstance } from './preview/production-environment-store.js';
import { wireProduction } from './preview/production-wiring.js';
import { registerSetupItem, setupItems, type SetupItem } from './setup-status-registry.js';
import type { Project, RouteDeps } from './types.js';
import type { SetupStatusItem, SetupStatusWire } from '../shared/utils/setupStatus.js';

let request: supertest.Agent;
let deps: RouteDeps;
const removers: Array<() => void> = [];

beforeAll(async () => {
  request = await getRequest();
  deps = (await import('./index.js')).routeDeps as RouteDeps;
}, 60_000);
afterEach(() => {
  vi.useRealTimers();
  for (const remove of removers.splice(0)) remove();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    stdio: 'pipe',
  });

async function make(kind: SeedSetup, over: Partial<Project> = {}): Promise<Project> {
  const id = `ss-${randomUUID().slice(0, 8)}`;
  const cwd = path.join(mkdtempSync(path.join(tmpdir(), 'ah-ss-')), 'shop');
  createCheckout(cwd, 'Shop');
  commitSetupFiles(cwd, kind);
  await request.post('/api/projects').send({ id, name: 'Shop', cwd }).expect(201);
  await request
    .post('/api/agents')
    .send({ id: `${id}-dev`, projectId: id, name: 'Dev', engine: 'claude-code', role: 'dev' })
    .expect(201);
  await request.post(`/api/projects/${id}/qa/agent`).expect(200);
  const project = deps.findProject(id)!;
  Object.assign(project, {
    browserToolsDefaultEnabled: true,
    autonomy: autonomy({ ownerUserId: null }),
    ...over,
  });
  await seedSetupStatus(id, kind);
  return project;
}

const status = async (project: Project): Promise<SetupStatusWire> =>
  (await request.get(`/api/projects/${project.id}/setup-status`).expect(200)).body;
const fresh = async (project: Project) =>
  Object.fromEntries(
    (await readSetupStatus(deps, project, { fresh: true }))!.map((r) => [r.id, r]),
  ) as Record<string, SetupStatusItem>;
const states = (items: SetupStatusItem[]) => Object.fromEntries(items.map((i) => [i.id, i.state]));

function record(project: Project, kind: string, over: Record<string, unknown> = {}): void {
  const row = {
    project_id: project.id,
    kind,
    session_id: randomUUID(),
    agent_id: `${project.id}-dev`,
    status: 'complete',
    started_at: 1,
    ...over,
  };
  const names = Object.keys(row);
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO setup_records (${names.join(', ')})
       VALUES (${names.map((n) => `@${n}`).join(', ')})`,
    )
    .run(row);
}

/** Not needed while no Stripe account is connected. */
const BILLING_ROWS = [...BILLING_ITEM_IDS, 'billing_live_check', 'billing_sandbox_check'];

describe('GET /api/projects/:projectId/setup-status', () => {
  it('is not there for a project created without the option', async () => {
    const project = await make('ready', { autonomy: undefined });
    await request.get(`/api/projects/${project.id}/setup-status`).expect(404);
    expect(await readSetupStatus(deps, project)).toBeNull();
    await request.get('/api/projects/nope/setup-status').expect(404);
  });

  it('reports a new project as missing everything, and how to set each up', async () => {
    const body = await status(await make('fresh'));
    expect(body.canStart).toBe(true);
    expect(body.items.map((i) => [i.id, i.state, i.start?.path, i.start?.unattended])).toEqual([
      ['finalize_checks', 'missing', 'finalize/setup-wizard', true],
      ['dev_server', 'missing', 'dev-server/setup-wizard', true],
      ['qa_readiness', 'missing', 'qa-setup/wizard', true],
      ['production_environment', 'missing', undefined, undefined],
      ['deploy_trigger', 'missing', undefined, undefined],
      ['database', 'missing', undefined, undefined],
      ['custom_domain', 'not_needed', undefined, undefined],
      ['app_email', 'missing', undefined, undefined],
      ['outreach_gmail', 'missing', undefined, undefined],
      ['stripe_account', 'missing', undefined, undefined],
      ['stripe_sandbox', 'missing', undefined, undefined],
      ['logs', 'missing', undefined, undefined],
      ['billing_plans', 'missing', undefined, undefined],
      ['infrastructure', 'missing', undefined, undefined],
      ['session_replay', 'missing', 'rum/setup-wizard', true],
      ...BILLING_ROWS.map((id) => [id, 'not_needed', undefined, undefined]),
      ...OUTREACH_ITEM_IDS.map((id) => [id, 'missing', undefined, undefined]),
    ]);
    expect(body.items[0]!.reason).toMatch(/placeholder/);
    expect(body.items[3]!.reason).toBe('Production hosting is not turned on for this Hub.');
    expect(body.items[5]!.reason).toBe(
      "No database yet. The Hub's database service is not available.",
    );
    expect(body.items[6]!.reason).toBe('No custom domain is set.');
    for (const item of body.items) expect(Date.parse(item.checkedAt)).toBeGreaterThan(0);
  });

  it('reports what is set up as ready, with nothing to start', async () => {
    const project = await make('ready');
    await wireProduction(project);
    const { items } = await status(project);
    expect(states(items)).toEqual({
      ...{ finalize_checks: 'ready', dev_server: 'ready', qa_readiness: 'ready' },
      ...{ production_environment: 'missing', database: 'missing', custom_domain: 'not_needed' },
      ...{ app_email: 'missing', outreach_gmail: 'missing' },
      ...{ stripe_account: 'missing', stripe_sandbox: 'missing' },
      billing_plans: 'missing',
      ...Object.fromEntries(BILLING_ROWS.map((id) => [id, 'not_needed'])),
      ...{ deploy_trigger: 'ready', infrastructure: 'missing' },
      ...{ logs: 'ready', session_replay: 'ready' },
      // No site is live, so none was looked at.
      ...Object.fromEntries(OUTREACH_ITEM_IDS.map((id) => [id, 'missing'])),
    });
    expect(items.every((i) => i.start === null)).toBe(true);
  });

  it.each([
    ['checking', 'There is no record yet.', 'missing', /^example\.com: There is no record yet\.$/],
    ['issuing', null, 'missing', /waiting for its first/],
    ['live', null, 'ready', /^example\.com: live\.$/],
    ['live', 'Its certificate has expired.', 'failing', /certificate has expired/],
    ['gave_up', 'It never worked.', 'failing', /never worked/],
    ['moved_away', 'It points elsewhere.', 'failing', /points elsewhere/],
  ] as const)('says how a %s custom domain stands', async (state, detail, row, reason) => {
    const project = await make('fresh');
    const key = { orgId: getActiveOrgId(), projectId: project.id };
    const id = insertDomain(key, [{ hostname: 'example.com', redirects: false }], 1);
    patchDomain(id, { state, detail });
    const { custom_domain } = await fresh(project);
    expect(custom_domain).toMatchObject({ state: row, start: null });
    expect(custom_domain!.reason).toMatch(reason);
    deleteDomain(id);
    insertRequest({ ...key, action: 'set', hostname: 'example.com', askedBy: 'Dev' }, 2);
    expect((await fresh(project)).custom_domain).toMatchObject({
      state: 'missing',
      reason: 'Dev asked to use example.com. A person has to allow it.',
    });
  });

  it('says that the built-in address is missing on a Hub that gives apps one', async () => {
    const project = await make('fresh');
    const key = { orgId: getActiveOrgId(), projectId: project.id };
    getOrgsDb().prepare('DELETE FROM production_addresses').run();
    for (const [name, value] of Object.entries(EDGE_ENV)) vi.stubEnv(name, value);
    try {
      expect((await fresh(project)).custom_domain).toMatchObject({
        state: 'missing',
        reason: expect.stringMatching(/no web address yet/),
      });
      ensureAddressLabel(key);
      expect((await fresh(project)).custom_domain!.state).toBe('not_needed');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['live', null, 'ready', /^Commit abcdef0 is live\.$/],
    ['unhealthy', 'It kept ending.', 'failing', /^It kept ending\.$/],
    ['starting', null, 'missing', /is starting/],
    ['stopped', null, 'missing', /not turned on/],
  ] as const)('says how a %s production app stands', async (state, detail, row, reason) => {
    const project = await make('fresh');
    const orgId = getActiveOrgId();
    insertInstance({
      ...{ id: `app-${project.id}`, orgId, projectId: project.id, slot: 'live', size: 'small' },
      ...{ commitSha: 'abcdef0123', imageId: 'x', copyPlanOf: null, startedBy: null, now: 1 },
    });
    patchInstance(`app-${project.id}`, { state, detail });
    setCurrentInstanceId(orgId, project.id, `app-${project.id}`);
    const { production_environment } = await fresh(project);
    expect(production_environment).toMatchObject({ state: row, start: null });
    expect(production_environment!.reason).toMatch(reason);
  });

  it('says why a setup run stopped, and what fails', async () => {
    const { items } = await status(await make('stopped'));
    const [finalize, devServer, qa] = items;
    expect(finalize).toMatchObject({
      state: 'missing',
      reason:
        'There is no .agent-hub/ci.yaml on main. The last setup run stopped: No command that tests the project could be found.',
      lastRun: { status: 'stopped', reason: 'no_test_command' },
    });
    expect(devServer).toMatchObject({ state: 'failing', start: { unattended: true } });
    expect(devServer!.reason).toMatch(/Missing script: dev/);
    expect(qa).toMatchObject({ state: 'failing' });
  });

  it('lets only an Admin or Owner start a setup, and shows a User the same rows', async () => {
    const project = await make('fresh');
    const as = async (authRole: string) => {
      const app = express();
      app.use((req, _res, next) => {
        Object.assign(req, { authRole });
        next();
      });
      app.use(createProjectSetupStatusRoutes(deps));
      return (await supertestOf(app).get(`/api/projects/${project.id}/setup-status`)).body;
    };
    const [admin, user] = [await as('Admin'), await as('User')];
    expect(admin.canStart).toBe(true);
    expect(user).toEqual({ ...admin, canStart: false });
  });

  it('starts nothing', async () => {
    const project = await make('stopped');
    const count = () => getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get();
    const before = count();
    await status(project);
    expect(count()).toEqual(before);
  });
});

describe('Finalize checks', () => {
  it('turns missing when the config is deleted on the default branch, whatever a run said', async () => {
    const project = await make('ready');
    record(project, 'finalize', { finalize_status: 'not_needed' });
    expect((await status(project)).items[0]!.state).toBe('ready');
    git(project.cwd!, 'rm', '-q', '.agent-hub/ci.yaml');
    git(project.cwd!, 'commit', '-q', '-m', 'Delete it');
    // Only the checkout's branch counts, and an answer is kept for a moment.
    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now + SETUP_STATUS_CACHE_MS + 1);
    const [row] = (await status(project)).items;
    expect(row).toMatchObject({ state: 'missing', start: { path: 'finalize/setup-wizard' } });
    expect(row!.reason).toMatch(/There is no \.agent-hub\/ci\.yaml on main/);
  });

  it('ignores a config that is only in the working copy', async () => {
    const project = await make('stopped');
    execFileSync('mkdir', ['-p', path.join(project.cwd!, '.agent-hub')]);
    execFileSync('sh', ['-c', 'echo "version: 2" > .agent-hub/ci.yaml'], { cwd: project.cwd });
    expect((await fresh(project)).finalize_checks!.state).toBe('missing');
  });

  it('is failing when the default branch is red, without offering setup', async () => {
    const project = await make('ready');
    getStmts().upsertDefaultBranchCiState.run(project.id, 'main', 'a', null, 'failed', null, 1);
    expect((await fresh(project)).finalize_checks).toMatchObject({
      state: 'failing',
      reason: 'The last run on main failed.',
      start: null,
    });
  });

  it('is failing on a config that is not valid, and counts one stored on the Hub', async () => {
    const project = await make('stopped');
    const store = (yamlText: string) =>
      upsertServerCiConfig(getStmts(), { projectId: project.id, yamlText } as never);
    store('version: 2\njobs: nope\n');
    expect((await fresh(project)).finalize_checks).toMatchObject({
      state: 'failing',
      start: { path: 'finalize/setup-wizard' },
    });
    store(
      'version: 2\non: [finalize]\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - name: Test\n        run: npm test\n',
    );
    expect((await fresh(project)).finalize_checks).toMatchObject({ state: 'ready' });
  });

  it('says when a finished setup waits for its merge', async () => {
    const project = await make('fresh');
    record(project, 'finalize', { finalize_status: 'passed' });
    const { finalize_checks: row } = await fresh(project);
    expect(row).toMatchObject({ state: 'missing' });
    expect(row!.reason).toMatch(/The setup change is not merged yet\.$/);
  });
});

describe('dev server and QA readiness', () => {
  it('does not count what an open run saved to try out', async () => {
    const project = await make('ready');
    const after = JSON.stringify(project.prEnv);
    record(project, 'dev_server', {
      status: 'running',
      undo: JSON.stringify({ prEnv: { before: null, after } }),
    });
    expect((await fresh(project)).dev_server).toMatchObject({
      state: 'missing',
      reason: expect.stringMatching(/A setup session is working on it\.$/),
      start: null,
    });
    // Somebody else changed it since, so it stays when the run stops.
    project.prEnv = {
      devServer: { ...(project.prEnv!.devServer as object), startCommand: 'npm start' },
    } as never;
    expect((await fresh(project)).dev_server!.state).toBe('ready');
  });

  it('is missing again once the saved config is gone', async () => {
    const project = await make('ready');
    record(project, 'dev_server', { finalize_status: 'not_needed' });
    delete (project as { prEnv?: unknown }).prEnv;
    const { dev_server, qa_readiness } = await fresh(project);
    expect(dev_server!.state).toBe('missing');
    // Its check passed once, but there is nothing left to test.
    expect(qa_readiness).toMatchObject({ state: 'missing' });
  });

  it('does not hold an old failure against a changed dev server', async () => {
    const project = await make('stopped');
    project.prEnv = {
      devServer: { ...(project.prEnv!.devServer as object), startCommand: 'npm start' },
    } as never;
    const { dev_server, qa_readiness } = await fresh(project);
    expect(dev_server!.state).toBe('ready');
    expect(qa_readiness).toMatchObject({ state: 'failing' });
    expect(qa_readiness!.reason).toMatch(/changed since, so check it again/);
  });

  it('is not needed when that is on record', async () => {
    const project = await make('fresh');
    record(project, 'dev_server', { status: 'stopped', reason: 'not_applicable' });
    recordQaNotApplicable(deps, {
      ...{ projectId: project.id, reason: 'A library.' },
      ...{ sessionId: null, userId: null },
    });
    const { dev_server, qa_readiness } = await fresh(project);
    expect(dev_server).toMatchObject({ state: 'not_needed', start: null });
    expect(qa_readiness).toMatchObject({
      state: 'not_needed',
      reason: 'QA does not apply to this project. A library.',
    });
  });

  it('says that QA is ready but turned off', async () => {
    const project = await make('ready');
    project.finalizeQa = { mode: 'off' };
    expect((await fresh(project)).qa_readiness).toMatchObject({
      state: 'ready',
      reason: expect.stringMatching(/QA in Finalize is turned off\.$/),
    });
  });
});

describe('what production needs no setup for', () => {
  function runApp(project: Project): string {
    const [id, orgId] = [randomUUID(), getActiveOrgId()];
    const about = { commitSha: 'a'.repeat(40), copyPlanOf: null, startedBy: null, now: 1 };
    insertInstance({
      ...{ id, orgId, projectId: project.id, slot: 'live', size: 'small', imageId: id },
      ...about,
    });
    patchInstance(id, { state: 'live', liveSince: Date.now() });
    setCurrentInstanceId(orgId, project.id, id);
    return id;
  }

  it('deploy on merge follows the trigger on the Deployments page', async () => {
    const project = await make('fresh');
    await wireProduction(project);
    const row = async () => (await fresh(project)).deploy_trigger!;
    expect(await row()).toMatchObject({
      state: 'ready',
      reason: 'A merge to main starts a production deploy, which waits for approval.',
      start: null,
    });
    project.autonomy = autonomy({ alwaysAskRemoved: ['production_deploy'] });
    expect((await row()).reason).toBe('A merge to main starts a production deploy.');
    const { id } = mergeTriggerFor(project.id, 'main')!;
    updateTrigger(project.id, id, { enabled: false });
    expect((await row()).state).toBe('missing');
    expect((await row()).reason).toMatch(/turned off/);
    deleteTrigger(project.id, id);
    expect((await row()).reason).toMatch(/^No trigger/);
  });

  it('logs are ready once the host reads the app, also while it prints nothing', async () => {
    const project = await make('fresh');
    expect((await fresh(project)).logs).toMatchObject({ state: 'missing', start: null });
    const id = runApp(project);
    expect((await fresh(project)).logs).toMatchObject({ state: 'missing' });
    const read = (lines: object[]) =>
      storeOutput({
        ...{ project, instance: getInstance(id)!, mask: (line: string) => line, now: Date.now() },
        batch: { instanceId: id, service: 'web', lines: lines as never, cut: false },
      });
    read([]);
    expect((await fresh(project)).logs).toMatchObject({
      state: 'ready',
      reason: expect.stringMatching(/printed nothing yet/),
    });
    read([{ at: '2026-12-30T10:00:00.000000001Z', stream: 'stdout', text: 'hello' }]);
    flushLogWriteQueue();
    expect((await fresh(project)).logs!.reason).toMatch(/last log line arrived/);
  });

  it('uptime and usage are ready while figures arrive', async () => {
    const project = await make('fresh');
    const id = runApp(project);
    expect((await fresh(project)).infrastructure).toMatchObject({ state: 'missing' });
    noteAppState(getInstance(id)!, Date.now());
    noteUsage(
      getInstance(id)!,
      { instanceId: id, cpus: 0.1, memoryMib: 100, diskMib: null },
      Date.now(),
    );
    expect((await fresh(project)).infrastructure).toMatchObject({ state: 'ready', start: null });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect((await fresh(project)).infrastructure).toMatchObject({ state: 'missing' });
  });

  it('session replay is ready once the recorder in the app has reported', async () => {
    const project = await make('fresh');
    const row = async () => (await fresh(project)).session_replay!;
    expect(await row()).toMatchObject({ state: 'missing', start: { unattended: true } });
    const { token } = mintRumClient(project.id, 'web');
    expect((await row()).reason).toMatch(/no recorder has reported/);
    await request.get('/api/replays/config').set('X-RUM-Token', token).expect(200);
    expect(await row()).toMatchObject({ state: 'ready', start: null });
  });
});

describe('the registry', () => {
  const item = (over: Partial<SetupItem> = {}): SetupItem => ({
    id: 'test_item',
    label: 'Test item',
    order: 15,
    check: () => ({ state: 'ready', reason: 'Fine.' }),
    ...over,
  });

  it('shows a row another module adds, in its place', async () => {
    removers.push(registerSetupItem(item()));
    const { items } = await status(await make('fresh'));
    expect(items.map((i) => i.id).slice(0, 3)).toEqual([
      'finalize_checks',
      'test_item',
      'dev_server',
    ]);
  });

  it('refuses an id that is taken or malformed', () => {
    expect(() => registerSetupItem(item({ id: 'database' }))).toThrow(/registered already/);
    expect(() => registerSetupItem(item({ id: 'Test' }))).toThrow(/snake_case/);
    expect(setupItems().some((i) => i.id === 'test_item')).toBe(false);
  });

  it('keeps the other rows when one cannot be read, and tries it again', async () => {
    const check = vi.fn().mockRejectedValue(new Error('broken'));
    removers.push(registerSetupItem(item({ check })));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const project = await make('fresh');
    const first = await status(project);
    expect(first.items).toHaveLength(16 + BILLING_ROWS.length + OUTREACH_ITEM_IDS.length);
    expect(first.items[1]).toMatchObject({ state: 'failing', start: null });
    await status(project);
    expect(check).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it('keeps an answer for a moment, but not past a changed setting', async () => {
    const check = vi.fn(() => ({ state: 'ready' as const, reason: 'Fine.' }));
    removers.push(registerSetupItem(item({ check })));
    const project = await make('fresh');
    await status(project);
    await status(project);
    expect(check).toHaveBeenCalledTimes(1);
    record(project, 'finalize', { status: 'stopped', reason: 'no_code' });
    expect((await status(project)).items[0]!.lastRun).toMatchObject({ reason: 'no_code' });
    await readSetupStatus(deps, project, { fresh: true });
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('works without a readable repository', async () => {
    const project = await make('fresh');
    rmSync(project.cwd!, { recursive: true, force: true });
    const { finalize_checks } = await fresh(project);
    expect(finalize_checks).toMatchObject({ state: 'missing' });
    expect(currentDbHandle().db).toBe(getDb());
  });
});
