import '../test/setup.js';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { getDb, getStmts } from '../db.js';
import { createDeployment, updateDeploymentStatus } from '../deploy/deployment-store.js';
import { epicStart, pendingEpicStartApproval } from '../epic-plan-approval.js';
import { __resetApprovalWaitersForTests } from '../approval-requests.js';
import { getEpicManager } from '../epic-manager.js';
import { createLaunchRunner, defaultLaunchParts, launchRunWire } from '../launch-run.js';
import { getLaunchRun } from '../launch-run-store.js';
import { launchPlanProblem } from '../launch-run-plan.js';
import type { LaunchRunDeps } from '../launch-run-types.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import { findProject } from '../project-model.js';
import { autonomy } from '../test/autonomy.js';
import { createAgent, createProject, getRequest } from '../test/helpers.js';
import type { Project } from '../types.js';
import { createUser } from '../users-store.js';
import { seedLaunchRun, type SeedLaunch } from './launch-runs.js';

let owner = '';
let request: Awaited<ReturnType<typeof getRequest>>;
const notices: Array<Record<string, unknown>> = [];
let tick: () => Promise<void>;

vi.mock('../session-ownership.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../session-ownership.js')>();
  return { ...real, resolveOwnerUserId: () => owner };
});

beforeAll(async () => {
  request = await getRequest();
  owner = createUser({
    username: 'launch-fixture@example.com',
    passwordHash: 'h',
    createdAt: '2026-01-01T00:00:00Z',
  }).id;
  createMembership(owner, getActiveOrgId(), 'Owner');
  const { routeDeps } = await import('../index.js');
  ({ tick } = createLaunchRunner({
    ...(routeDeps as unknown as LaunchRunDeps),
    ...defaultLaunchParts,
    isSessionBusy: () => false,
    willResume: () => false,
    projectViewers: () => [],
    notify: async (event) => {
      notices.push(event);
      return { settled: event.notifyUserIds as string[] };
    },
  }));
  vi.spyOn(getEpicManager()!, 'kickoff').mockReturnValue(null);
}, 60_000);
afterEach(() => __resetApprovalWaitersForTests());

async function seed(kind: SeedLaunch, over: Parameters<typeof autonomy>[0] = {}): Promise<Project> {
  const id = `launch-seed-${kind}`;
  await createProject({ id, name: kind });
  await createAgent({ projectId: id, id: `${id}-dev`, role: 'dev' });
  const project = findProject(id)!;
  project.autonomy = autonomy({ ownerUserId: owner, ...over });
  const send = async (method: string, url: string, json?: unknown) => {
    const res = await (method === 'GET'
      ? request.get(url)
      : request.post(url).send(json as object));
    expect(res.status, `${url}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
    return res.body;
  };
  for (let i = 0; i < 2; i++) {
    await seedLaunchRun({
      ...{ send: send as never, project, kind, agentId: `${id}-dev`, live: 'a'.repeat(40) },
    });
  }
  return project;
}
const epicsOf = (p: Project) =>
  getStmts().getKanbanEpics.all(
    (getStmts().getKanbanBoard.get(p.id) as { id: string }).id,
  ) as Array<{ id: string }>;

it('seeds a plan the Hub itself would take, and asks for its approval once', async () => {
  const p = await seed('approval', { level: 'supervised' });
  const { epic_id: epicId } = getLaunchRun(p.id)!;
  expect(launchPlanProblem({ project: p, description: 'D', publicUrl: null }, epicId)).toBeNull();
  await tick();
  await tick();
  expect(pendingEpicStartApproval(epicId!)).toBeTruthy();
  expect(epicStart(epicId!)).toBeNull();
  expect(epicsOf(p)).toHaveLength(1);
});

it('starts the epic of the paused one once it is resumed', async () => {
  const p = await seed('paused', { paused: true });
  const { epic_id: epicId } = getLaunchRun(p.id)!;
  await tick();
  expect(epicStart(epicId!)).toBeNull();
  p.autonomy!.paused = false;
  await tick();
  expect(epicStart(epicId!)).toMatchObject({ approved_by: null, agent_started: 1 });
  expect(epicsOf(p)).toHaveLength(1);
});

it('has one without a repository, which a pause held for longer than it may take', async () => {
  const p = await seed('no-repository', { paused: true });
  const wire = () => launchRunWire(p.id, { mayRetry: true })!;
  await tick();
  expect(wire()).toMatchObject({
    ...{ state: 'waiting', canRetry: false },
    waitingOn: { step: 'plan', code: 'held' },
  });
  p.autonomy!.paused = false;
  await tick();
  expect(wire()).toMatchObject({ state: 'running', waitingOn: { code: 'creating_repository' } });
  expect(getStmts().getKanbanBoard.get(p.id)).toBeUndefined();
});

it('has one that waits for its first deploy to be allowed', async () => {
  const id = 'launch-seed-deploy-approval';
  const deployment = createDeployment({
    ...{ projectId: id, environment: 'production', ref: 'b'.repeat(40), trigger: 'push' },
    triggeredBy: owner,
  });
  updateDeploymentStatus(deployment.id, 'awaiting_approval');
  const p = await seed('deploy-approval');
  await tick();
  expect(launchRunWire(id, { mayRetry: true })).toMatchObject({
    state: 'waiting',
    waitingOn: { step: 'deploy', code: 'deploy_approval', links: { deploymentId: deployment.id } },
  });
  expect(epicStart(getLaunchRun(p.id)!.epic_id!)).toMatchObject({ agent_started: 1 });
});

it('has a finished one, and a stopped one that tells its owner once', async () => {
  const live = await seed('live');
  const failed = await seed('failed');
  await tick();
  await tick();
  const wire = (p: Project) => launchRunWire(p.id, { mayRetry: true, publicUrl: () => null })!;
  expect(wire(live).state).toBe('done');
  expect(wire(live).steps.every((s) => s.state === 'done' || s.state === 'skipped')).toBe(true);
  expect(wire(failed)).toMatchObject({ state: 'failed', canRetry: true });
  expect(getStmts().getKanbanBoard.get(failed.id)).toBeUndefined();
  const told = notices.filter((n) => n.projectId === failed.id);
  expect(told).toHaveLength(1);
  expect(told[0]!.message).toContain('Should people pay a deposit for a tool?');
  expect(
    getDb().prepare('SELECT COUNT(*) FROM deployments WHERE project_id = ?').pluck().get(live.id),
  ).toBe(1);
});
