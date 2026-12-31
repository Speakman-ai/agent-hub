/**
 * Who gets a launch and who may touch it, over HTTP; what the plan has to contain; and
 * what the real platform says to a launch. How one goes is in `launch-run.test.ts`.
 */
import { randomUUID } from 'crypto';
import type supertest from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getRequest } from './helpers.js';
import { insertApprovalRequest, settleApprovalRequest } from '../approvals-store.js';
import { createApiKey } from '../api-keys-store.js';
import { generateJwtSecret, saveAuthRecord } from '../auth-store.js';
import { getDb } from '../db.js';
import { hostedDeployYamlExample, parseDeployConfig } from '../deploy/deploy-config.js';
import { DEPLOYMENT_WAITING_TYPE } from '../deploy/deploy-orchestrator.js';
import { createDeployment } from '../deploy/deployment-store.js';
import { signJwt } from '../jwt.js';
import { launchPlanItems } from '../launch-plan-contract.js';
import {
  deliversLaunchItem,
  launchItemMark,
  registerLaunchPlanItem,
  type LaunchPlanContext,
} from '../launch-plan-items.js';
import { launchPlatform } from '../launch-run-platform.js';
import {
  getLaunchRun,
  launchAppSize,
  patchLaunchRun,
  patchLaunchStep,
} from '../launch-run-store.js';
import { createMembership } from '../memberships-store.js';
import { getActiveOrgId } from '../orgs.js';
import {
  BREAKS_ISOLATION,
  checkProductionCompose,
  productionComposeRules,
} from '../preview/production-app-plan.js';
import {
  resetProvisioningExecutorFactory,
  setProvisioningExecutorFactory,
} from '../routes/provisioning.js';
import type { Project, RouteDeps } from '../types.js';
import { createUser } from '../users-store.js';

let request: supertest.Agent;
let deps: RouteDeps;
const chat = vi.fn(async () => {});

type Headers = Record<string, string>;
const as = {} as Record<'Owner' | 'Admin' | 'User', Headers>;
let apiKey: Headers;

beforeAll(async () => {
  request = await getRequest();
  deps = (await import('../index.js')).routeDeps as RouteDeps;
  deps.handleChat = chat as never;
  const secret = generateJwtSecret();
  saveAuthRecord({ username: 'lr', passwordHash: 'scrypt$x', jwtSecret: secret, role: 'Owner' });
  for (const role of ['Owner', 'Admin', 'User'] as const) {
    const row = createUser({
      username: `lr-${role}-${randomUUID()}`,
      passwordHash: 'h',
      createdAt: '2026-01-01T00:00:00Z',
    });
    createMembership(row.id, getActiveOrgId(), role);
    const token = signJwt(row.username, secret, {
      expiresInSec: 3600,
      claims: { role, uid: row.id },
    });
    as[role] = { Authorization: `Bearer ${token}` };
    if (role === 'Owner') {
      apiKey = { 'x-api-key': createApiKey(row.id, 'k').token };
    }
  }
  setProvisioningExecutorFactory(() => ({ runPhase: async () => ({ status: 'ok' }) }));
}, 60_000);
afterAll(() => resetProvisioningExecutorFactory());
afterEach(() => {
  vi.unstubAllEnvs();
  chat.mockClear();
});

/** New Project, from a description. */
async function provision(autonomy?: object, more: object = {}): Promise<Project> {
  const res = await request
    .post('/api/projects/provision')
    .set(as.Owner)
    .send({
      ...{ description: 'Neighbours swap vegetables.', visibility: 'shared', autonomy },
      ...more,
      name: `lr-${randomUUID().slice(0, 8)}`,
    })
    .expect(201);
  const project = deps.findProject(res.body.projectId as string)!;
  project.visibility = 'shared';
  return project;
}
const SUPERVISED = { level: 'supervised', modelSpend: { dailyUsd: 20 } };
/** A project made from a folder that exists, with the option but without a description. */
async function fromFolder(): Promise<{ id: string }> {
  const id = `lr-${randomUUID().slice(0, 8)}`;
  await request
    .post('/api/projects')
    .set(as.Owner)
    .send({ id, name: id, cwd: '/tmp', visibility: 'shared', autonomy: SUPERVISED })
    .expect(201);
  return { id };
}
const url = (p: Pick<Project, 'id'>) => `/api/projects/${p.id}/launch-run`;

describe('creating a project', () => {
  it('with the option records its launch, and starts no build session', async () => {
    vi.stubEnv('AGENT_HUB_DISABLE_INITIAL_BUILD', '0');
    const project = await provision(SUPERVISED);
    expect(getLaunchRun(project.id)).toMatchObject({
      ...{ state: 'running', step: 'plan', description: 'Neighbours swap vegetables.' },
    });
    expect(project).toMatchObject({
      ...{ githubWorkflow: { autoMerge: true }, acceptanceCasesApproval: 'auto' },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(chat).not.toHaveBeenCalled();
  });

  it('without it starts the one build session, and no launch', async () => {
    vi.stubEnv('AGENT_HUB_DISABLE_INITIAL_BUILD', '0');
    const project = await provision();
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const sessions = getDb()
      .prepare('SELECT name, session_mode FROM sessions WHERE agent_id = ?')
      .all(`${project.id}-dev`);
    expect(sessions).toEqual([
      { name: `[Build] ${project.name} — initial version`, session_mode: 'chat' },
    ]);
    expect(getLaunchRun(project.id)).toBeNull();
    expect('githubWorkflow' in project || 'acceptanceCasesApproval' in project).toBe(false);
    for (const call of [
      request.get(url(project)).set(as.Owner),
      request.post(`${url(project)}/retry`).set(as.Owner),
    ]) {
      const { body } = await call.expect(409);
      expect(body.code).toBe('autonomy_only_at_creation');
    }
  });

  it('is refused without a model spend cap at either level, and makes nothing', async () => {
    for (const autonomy of [
      { level: 'supervised' },
      { level: 'supervised', totalSpend: { monthlyUsd: 50 } },
      { level: 'self_running', modelSpend: { dailyUsd: null } },
    ]) {
      const name = `lr-${randomUUID().slice(0, 8)}`;
      const { body } = await request
        .post('/api/projects/provision')
        .set(as.Owner)
        .send({ description: 'D', name, autonomy })
        .expect(400);
      expect(body.code).toBe('autonomy_model_spend_cap_required');
      expect(deps.findProject(name)).toBeFalsy();
    }
  });

  it('keeps the chosen app size for the plan and the first deploy', async () => {
    const project = await provision(SUPERVISED, { appSize: 'medium' });
    expect(launchAppSize(project.id)).toBe('medium');
    const item = launchPlanItems({ project, description: 'D', publicUrl: null });
    expect(item.find((i) => i.id === 'deploy_config')!.text({ project } as never)).toContain(
      '1 CPU cores and 2048 MiB',
    );
    expect(launchAppSize((await provision(SUPERVISED)).id)).toBeNull();
    await request
      .post('/api/projects/provision')
      .set(as.Owner)
      .send({ description: 'D', autonomy: SUPERVISED, appSize: 'huge' })
      .expect(400);
  });

  it('is marked in the project list only when it has a launch', async () => {
    const launched = await provision(SUPERVISED);
    const plain = await provision();
    const folder = await fromFolder();
    const { body } = await request.get('/api/projects').set(as.Owner).expect(200);
    const listed = (id: string) => body.find((p: { id: string }) => p.id === id);
    expect(listed(launched.id).hasLaunch).toBe(true);
    for (const { id } of [plain, folder]) expect(listed(id)).not.toHaveProperty('hasLaunch');
    const one = await request.get(`/api/projects/${launched.id}`).set(as.Owner).expect(200);
    expect(one.body.hasLaunch).toBe(true);
  });

  it('from an existing folder records none, also with the option', async () => {
    const { id } = await fromFolder();
    expect(getLaunchRun(id)).toBeNull();
    const { body } = await request.get(url({ id })).set(as.Owner).expect(404);
    expect(body.code).toBe('no_launch_run');
  });
});

describe('the routes', () => {
  async function failed(): Promise<Project> {
    const project = await provision(SUPERVISED);
    patchLaunchStep(project.id, 'plan', {
      ...{ state: 'failed', reason: 'plan_asked', detail: 'Which colour?', attempts: 3 },
    });
    patchLaunchRun(project.id, { state: 'failed', ended_at: Date.now() });
    return project;
  }

  it('show every step, the reason and who may retry', async () => {
    const project = await failed();
    const read = async (who: Headers) =>
      (await request.get(url(project)).set(who).expect(200)).body;
    const wire = await read(as.Admin);
    expect(wire).toMatchObject({ state: 'failed', canRetry: true, waitingOn: null, liveUrl: null });
    expect(wire.steps).toHaveLength(11);
    expect(wire.steps[0]).toMatchObject({
      ...{ id: 'plan', state: 'failed', failedAttempts: 3 },
      reason: { code: 'plan_asked', detail: 'Which colour?' },
    });
    expect((await read(as.User)).canRetry).toBe(false);
  });

  it('let an Admin in person retry a failed launch, and nobody else', async () => {
    const project = await failed();
    const retry = (who: Headers) => request.post(`${url(project)}/retry`).set(who);
    expect((await retry(as.User).expect(403)).body.code).toBe('autonomy_requires_admin');
    const agent = { ...as.Owner, 'x-agent-hub-session-id': randomUUID() };
    expect((await retry(agent).expect(403)).body.code).toBe('autonomy_requires_person');
    expect((await retry(apiKey).expect(403)).body.code).toBe('autonomy_requires_person');
    expect(getLaunchRun(project.id)!.state).toBe('failed');
    const { body } = await retry(as.Admin).expect(200);
    expect(body).toMatchObject({ state: 'running', canRetry: false });
    expect(body.steps[0]).toMatchObject({ state: 'running', failedAttempts: 0 });
    expect((await retry(as.Admin).expect(409)).body.code).toBe('launch_not_failed');
  });

  it('name the open request of the step it waits for', async () => {
    const project = await provision(SUPERVISED);
    const { id } = createDeployment({
      ...{ projectId: project.id, environment: 'production', ref: 'main', trigger: 'push' },
    } as Parameters<typeof createDeployment>[0]);
    const read = async () =>
      (await request.get(url(project)).set(as.User).expect(200)).body.waitingOn;
    patchLaunchRun(project.id, { step: 'deploy', state: 'waiting' });
    patchLaunchStep(project.id, 'deploy', {
      ...{ state: 'waiting', reason: 'deploy_approval', deployment_id: id },
    });
    expect(await read()).toMatchObject({ code: 'deploy_approval', approvalId: null });
    const now = Date.now();
    const approval = insertApprovalRequest({
      ...{ sessionId: '', userId: null, agentId: 'a', projectId: project.id, profileId: null },
      ...{ action: 'deploy', target: 'main', domain: null, details: '' },
      ...{ requestedAt: now, expiresAt: now + 60_000 },
      waiting: { type: DEPLOYMENT_WAITING_TYPE, ref: id },
    });
    expect((await read()).approvalId).toBe(approval.id);
    settleApprovalRequest(approval.id, { status: 'allowed', resolution: 'allow_once' });
    expect((await read()).approvalId).toBeNull();
  });

  it('start no launch', async () => {
    const { id } = await fromFolder();
    await request
      .post(`${url({ id })}/retry`)
      .set(as.Owner)
      .expect(404);
    await request.post(url({ id })).set(as.Owner).expect(404);
    expect(getLaunchRun(id)).toBeNull();
  });
});

describe('what a plan has to contain', () => {
  const ctx = (publicUrl: string | null = null): LaunchPlanContext => ({
    ...{ project: { id: 'p', name: 'P' } as Project, description: 'D', publicUrl },
  });

  it('takes items of other modules, each where it applies', () => {
    const remove = registerLaunchPlanItem({
      ...{ id: 'pricing_page', kind: 'requirement', title: 'Pricing', order: 25 },
      text: () => 'There is a pricing page.',
      applies: ({ description }) => description === 'paid',
    });
    const ids = (description: string) =>
      launchPlanItems({ ...ctx(), description }).map((i) => i.id);
    expect(ids('D')).not.toContain('pricing_page');
    expect(ids('paid').slice(0, 3)).toEqual(['runnable_app', 'deploy_config', 'pricing_page']);
    expect(() =>
      registerLaunchPlanItem({ id: 'data', kind: 'rule', title: '', order: 1, text: () => '' }),
    ).toThrow('registered already');
    remove();
    expect(ids('paid')).not.toContain('pricing_page');
  });

  it('knows a mark from a longer one', () => {
    expect(deliversLaunchItem('data', [`- ${launchItemMark('data')}.`])).toBe(true);
    expect(deliversLaunchItem('data', [launchItemMark('data_export')])).toBe(false);
  });

  it('gives an example of deploy.yaml that the Hub reads', () => {
    const origin = 'https://p.apps.example.com';
    const production = (o: string | null) =>
      parseDeployConfig(hostedDeployYamlExample(o)).environments.get('production');
    expect(production(origin)).toMatchObject({
      ...{ hosting: 'hub', health: { url: `${origin}/healthz`, status: 200 } },
      migrate: { service: 'web' },
    });
    expect(production(null)!.health ?? null).toBeNull();
    const text = launchPlanItems(ctx(origin))
      .find((i) => i.id === 'deploy_config')!
      .text(ctx(origin));
    expect(text).toContain(`origin: ${origin}`);
  });

  it('names every setting production refuses to run', () => {
    const rules = productionComposeRules().join('\n');
    const target = { service: 'web' } as never;
    for (const setting of Object.keys(BREAKS_ISOLATION)) {
      expect(rules).toContain(`\`${setting}\``);
      expect(() =>
        checkProductionCompose({ services: { web: { image: 'x', [setting]: 'y' } } }, target),
      ).toThrow('is not allowed');
    }
  });
});

describe('the platform', () => {
  it('says why this Hub cannot host the app', () => {
    expect(launchPlatform.hostingProblem()).toMatch(/not been set up|turned off/);
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    expect(launchPlatform.hostingProblem()).toContain('belong to the live Hub');
  });

  it('finds only versions deployed after its mark, and how their approval ended', () => {
    const projectId = `lr-${randomUUID()}`;
    const deployment = (trigger: string) =>
      createDeployment({
        ...{ projectId, environment: 'production', ref: 'a'.repeat(40), trigger },
        triggeredBy: null,
      }).id;
    deployment('push');
    const mark = launchPlatform.lastDeployment(projectId);
    expect(launchPlatform.deploymentAfter(projectId, mark)).toBeNull();
    const id = deployment('push');
    deployment('auto_rollback');
    expect(launchPlatform.deploymentAfter(projectId, mark)!.id).toBe(id);

    expect(launchPlatform.approvalOf(id)).toBeNull();
    const approval = insertApprovalRequest({
      ...{ sessionId: '', userId: null, agentId: '', projectId, profileId: null },
      ...{ action: 'deploy', target: 't', domain: null, details: '' },
      ...{ requestedAt: Date.now(), expiresAt: Date.now() + 1000 },
      waiting: { type: DEPLOYMENT_WAITING_TYPE, ref: id },
    } as never);
    expect(launchPlatform.approvalOf(id)).toBeNull();
    settleApprovalRequest(approval.id, { status: 'denied', resolution: 'timeout' });
    expect(launchPlatform.approvalOf(id)).toBe('timeout');
  });
});
