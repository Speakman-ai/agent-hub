import '../test/setup.js';
import express from 'express';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import config from '../config.js';
import { initDb } from '../db.js';
import { parseDeployConfig } from '../deploy/deploy-config.js';
import { deleteProjectScopedRows } from '../project-owner-cascade.js';
import { getStmts } from '../db.js';
import { getActiveOrgId, getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import {
  getInstance,
  listOpenInstances,
  patchInstance,
} from '../preview/production-environment-store.js';
import { autonomy } from '../test/autonomy.js';
import type { Project } from '../types.js';
import createProductionEnvironmentRoutes from './production-environment.js';
import createDeploymentRoutes from './deployments.js';
import createRunningEnvironmentsRoutes from './running-environments.js';

const URL = '/api/projects/shop/production';
let dir: string;
let projects: Project[];
const SHA = 'b'.repeat(40);
/** Says what to run, and nothing about production. */
const deployYaml = parseDeployConfig(
  'version: 1\npreview: { compose: compose.yml, service: web, port: 80 }\n',
);

const setConfig = (key: string, value: unknown) =>
  Object.defineProperty(config, key, { value, writable: true, configurable: true });

function app(caller: { role?: string; agent?: boolean; apiKey?: boolean } = {}) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, {
      authRole: caller.role ?? 'Admin',
      authUserId: 'u1',
      ...(caller.agent ? { authViaSpawnKey: true, authViaUserApiKey: true } : {}),
      ...(caller.apiKey ? { authViaUserApiKey: true } : {}),
    });
    if (caller.agent) req.headers['x-agent-hub-session-id'] = 's1';
    next();
  });
  const findProject = (id: string) => projects.find((p) => p.id === id) ?? null;
  const deps = { findProject, broadcast: () => {}, config } as never;
  a.use(createProductionEnvironmentRoutes(deps));
  a.use(
    createDeploymentRoutes(deps, {
      prepareCheckout: async () => ({ worktreePath: path.join(dir, 'checkout'), resolvedRef: SHA }),
      loadConfig: async () => deployYaml,
    }),
  );
  a.use(createRunningEnvironmentsRoutes(deps));
  return a;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'production-routes-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  initDb(dir);
  for (const [name, value] of Object.entries({
    AGENT_HUB_PRODUCTION_POOL_ASG: 'pool',
    AGENT_HUB_PRODUCTION_POOL_REGION: 'us-east-2',
    AGENT_HUB_PRODUCTION_POOL_MAX_HOSTS: '1',
    AGENT_HUB_PRODUCTION_POOL_HOST_CPUS: '1',
    AGENT_HUB_PRODUCTION_POOL_HOST_MEMORY_MIB: '2048',
    AGENT_HUB_PRODUCTION_POOL_HOST_DISK_GIB: '20',
    FINALIZE_RUNNER_BACKEND: 'remote',
    FINALIZE_RUNNER_BUNDLE_DIR: dir,
  })) {
    vi.stubEnv(name, value);
  }
  setConfig('productionPoolEnabled', true);
  setConfig('artifactsBucket', 'artifacts');
  projects = [
    { id: 'shop', name: 'Shop', autonomy: autonomy() } as Project,
    { id: 'plain', name: 'Plain' } as Project,
  ];
});
afterEach(() => {
  setConfig('productionPoolEnabled', false);
  setConfig('artifactsBucket', null);
  vi.unstubAllEnvs();
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('the production app routes', () => {
  it('do not exist for a project created without the option', async () => {
    for (const id of ['plain', 'nothing']) {
      const base = `/api/projects/${id}/production`;
      await request(app()).get(base).expect(404);
      await request(app()).get(`${base}/logs`).expect(404);
      await request(app()).get(`${base}/health`).expect(404);
      await request(app()).post(`${base}/start`).send({}).expect(404);
      await request(app()).post(`${base}/stop`).expect(404);
    }
    expect(getOrgsDb().prepare('SELECT * FROM production_pool_reservations').all()).toEqual([]);
  });

  it('show how the app has been to anybody on the project, also before it was started', async () => {
    const { body } = await request(app({ role: 'User' }))
      .get(`${URL}/health`)
      .expect(200);
    expect(body).toEqual({
      ...{ state: null, stopping: false, detail: null, commit: null, liveSince: null },
      ...{ size: null, now: null, history: [] },
      day: { uptime: null, restarts: 0 },
      week: { uptime: null, restarts: 0 },
    });
  });

  it('start and stop the app for an Admin', async () => {
    expect((await request(app()).get(URL).expect(200)).body).toEqual({
      environment: null,
      canRestart: false,
      publicUrl: null,
    });
    const { body } = await request(app()).post(`${URL}/start`).send({ size: 'medium' }).expect(202);
    expect(body.environment).toMatchObject({ state: 'building', size: 'medium', stopping: false });
    const again = await request(app()).post(`${URL}/start`).send({}).expect(409);
    expect(again.body.code).toBe('production_environment_running');
    const stopped = await request(app()).post(`${URL}/stop`).expect(200);
    expect(stopped.body.environment).toMatchObject({ state: 'stopped', stopping: true });
    const twice = await request(app()).post(`${URL}/stop`).expect(409);
    expect(twice.body.code).toBe('production_environment_not_running');
  });

  it('refuse an agent, a bare API key and a member', async () => {
    for (const caller of [{ agent: true }, { apiKey: true }]) {
      for (const action of ['start', 'stop']) {
        const res = await request(app(caller)).post(`${URL}/${action}`).send({}).expect(403);
        expect(res.body.code).toBe('production_requires_person');
      }
    }
    await request(app({ role: 'User' }))
      .post(`${URL}/start`)
      .send({})
      .expect(403);
    await request(app({ role: 'User' }))
      .get(`${URL}/logs`)
      .expect(403);
    await request(app({ role: 'User' }))
      .get(URL)
      .expect(200);
    expect(listOpenInstances()).toEqual([]);
  });

  it('say why nothing can start', async () => {
    setConfig('productionPoolEnabled', false);
    const off = await request(app()).post(`${URL}/start`).send({}).expect(409);
    expect(off.body).toEqual({
      code: 'production_pool_off',
      error: 'Production hosting is turned off on this Hub.',
    });
    const last = await request(app()).post(`${URL}/start`).send({ version: 'last' }).expect(409);
    expect(last.body.code).toBe('production_nothing_to_restart');
    await request(app()).post(`${URL}/start`).send({ size: 'huge' }).expect(400);
  });

  it('replace an app that is unhealthy', async () => {
    const first = (await request(app()).post(`${URL}/start`).send({})).body.environment.instanceId;
    patchInstance(first, { state: 'unhealthy', logs: 'boom' });
    expect((await request(app()).get(`${URL}/logs`).expect(200)).body).toEqual({ logs: 'boom' });
    const { body } = await request(app()).post(`${URL}/start`).send({}).expect(202);
    expect(body.environment.instanceId).not.toBe(first);
    expect(getInstance(first)!.stopRequestedAt).not.toBeNull();
  });
});

describe('deploying a commit', () => {
  const DEPLOYMENTS = '/api/projects/shop/deployments';
  const deploy = (caller: Parameters<typeof app>[0] = {}, url = DEPLOYMENTS) =>
    request(app(caller)).post(url).send({ environment: 'production', ref: 'HEAD' });

  it('adds a deployment with its release, and stopping the app cancels it', async () => {
    const { body } = await deploy().expect(202);
    expect(body.deployment).toMatchObject({
      ...{ ref: SHA, status: 'running', environment: 'production' },
      release: { kind: 'deploy', fromRef: null, commits: null, migration: 'none' },
    });
    expect(body.steps).toHaveLength(3);
    await deploy().expect(409);
    const start = await request(app()).post(`${URL}/start`).send({}).expect(409);
    expect(start.body.code).toBe('production_deploy_running');

    await request(app()).post(`${URL}/stop`).expect(200);
    const list = await request(app()).get(DEPLOYMENTS).expect(200);
    expect(list.body.deployments).toEqual([
      expect.objectContaining({ status: 'cancelled', error: 'The production app was stopped.' }),
    ]);
  });

  it('is refused to a User, whatever the project asks about, and leaves nothing', async () => {
    for (const alwaysAskRemoved of [[], ['production_deploy']]) {
      projects[0]!.autonomy = autonomy({ alwaysAskRemoved });
      const res = await deploy({ role: 'User' }).expect(403);
      expect(res.body.code).toBe('production_requires_admin');
    }
    // Nobody would have to allow what this one asks for.
    await deploy({ role: 'User', agent: true }).expect(403);
    projects[0]!.autonomy = autonomy();
    expect((await request(app()).get(DEPLOYMENTS)).body.deployments).toEqual([]);
    expect(listOpenInstances()).toEqual([]);
    const { body } = await deploy({ role: 'User', agent: true }).expect(202);
    expect(body.deployment.status).toBe('awaiting_approval');
  });

  it('waits for a person when an agent asks and the project always asks', async () => {
    const { body } = await deploy({ agent: true }).expect(202);
    expect(body.deployment.status).toBe('awaiting_approval');
    expect(listOpenInstances()).toEqual([]);
  });

  it('is not there for a project created without the option', async () => {
    const res = await deploy({}, '/api/projects/plain/deployments').expect(404);
    expect(res.body.error).toContain('no environment "production"');
  });
});

describe('Running environments', () => {
  it('lists the app with no time limit, and lets an Admin stop it, not an agent', async () => {
    const { body } = await request(app()).post(`${URL}/start`).send({}).expect(202);
    const id = body.environment.instanceId as string;
    const list = async () =>
      (await request(app()).get('/api/running-environments').expect(200)).body.environments;
    expect(await list()).toEqual([
      expect.objectContaining({
        kind: 'production',
        id,
        project: { state: 'known', id: 'shop', name: 'Shop' },
        status: 'building',
        runsOn: 'production_host',
        deadlineAt: null,
        canStop: true,
      }),
    ]);
    const stop = `/api/running-environments/production/${id}/stop`;
    await request(app({ agent: true }))
      .post(stop)
      .expect(403);
    await request(app()).post('/api/running-environments/production/nope/stop').expect(404);
    expect((await request(app()).post(stop).expect(200)).body).toEqual({ stopped: true });
    expect(await list()).toEqual([expect.objectContaining({ canStop: false })]);
  });
});

it('deleting the project takes its app down and forgets it', async () => {
  const { body } = await request(app()).post(`${URL}/start`).send({}).expect(202);
  deleteProjectScopedRows(getStmts(), projects[0]!);
  const instance = getInstance(body.environment.instanceId)!;
  expect(instance).toMatchObject({ purge: true, orgId: getActiveOrgId() });
  expect(instance.stopRequestedAt).not.toBeNull();
  expect((await request(app()).get(URL)).body.environment).toBeNull();
});
