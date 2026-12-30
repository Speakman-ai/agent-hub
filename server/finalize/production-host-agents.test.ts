/** The line between production hosts and CI runners, on the real queue and routes. */
import '../test/setup.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { authenticateFleetToken, isRunnerFleetEnabled, verifyAgentToken } from './runner-auth.js';
import { claimRunnerJob, enqueueRunnerJob, runnerQueueDepth } from './runner-queue.js';
import type { RunnerJobKind } from './runner-queue-schema.js';
import createRunnerRoutes from './runner-routes.js';

const HOST = 'production-i-0123456789abcdef0';
const OTHER_HOST = 'production-i-0123456789abcdef1';
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'pool-agents-'));
  setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
  initOrgsDb();
  vi.stubEnv('FINALIZE_RUNNER_FLEET_TOKEN', 'fleet');
  vi.stubEnv('AGENT_HUB_PRODUCTION_POOL_TOKEN', 'pool');
});
afterEach(() => {
  vi.unstubAllEnvs();
  setOrgsDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

const enqueue = (runnerClass: string, kind: RunnerJobKind) =>
  enqueueRunnerJob({
    orgId: 'o',
    projectId: 'p',
    runId: 'r',
    jobId: 'j',
    matrixKey: '',
    image: 'i',
    specJson: '{}',
    runnerClass,
    kind,
    now: 1,
  });
const claim = (runnerClass: string) =>
  claimRunnerJob({ agentId: 'a', runnerClass, leaseMs: 1000, now: 2 })?.id ?? null;

describe('the queue', () => {
  it('hands app work to the one host it is for', () => {
    const id = enqueue(HOST, 'production_app');
    for (const other of ['default', 'ondemand', 'macos', OTHER_HOST]) {
      expect(claim(other), other).toBeNull();
    }
    expect(claim(HOST)).toBe(id);
  });

  it('refuses app work for a CI runner, and CI work for a production host', () => {
    expect(() => enqueue('default', 'production_app')).toThrow(/production hosts/);
    for (const kind of ['job', 'environment', 'desktop'] as const) {
      expect(() => enqueue(HOST, kind), kind).toThrow(/production hosts/);
    }
  });

  it('never hands a row of the wrong kind over, however it got there', () => {
    const id = enqueue('default', 'job');
    getOrgsDb().prepare('UPDATE runner_jobs SET runner_class = ? WHERE id = ?').run(HOST, id);
    expect(claim(HOST)).toBeNull();
    const app = enqueue(HOST, 'production_app');
    getOrgsDb().prepare("UPDATE runner_jobs SET runner_class = 'default' WHERE id = ?").run(app);
    expect(claim('default')).toBeNull();
  });

  it('starts no CI machine for app work', () => {
    enqueue(HOST, 'production_app');
    expect(runnerQueueDepth()).toBe(0);
    expect(runnerQueueDepth(undefined, { exclude: ['ondemand'] })).toBe(0);
  });
});

describe('registration', () => {
  const hostCapacity = { cpus: 3.5, memoryMib: 6676, diskGib: 100 };
  const register = (fleetToken: string, runnerClass?: string, capacity: unknown = hostCapacity) => {
    const app = express();
    app.use(express.json());
    app.use(createRunnerRoutes());
    return request(app)
      .post('/api/runners/register')
      .send({ fleetToken, runnerClass, hostCapacity: capacity });
  };

  it('with the pool token gives a production host its own class and nothing else', async () => {
    const res = await register('pool', HOST).expect(200);
    expect(verifyAgentToken(res.body.token)?.runnerClass).toBe(HOST);
    expect(
      getOrgsDb().prepare('SELECT runner_class, host_capacity FROM runner_agents').all(),
    ).toEqual([{ runner_class: HOST, host_capacity: JSON.stringify(hostCapacity) }]);
    for (const cls of [undefined, 'default', 'ondemand', 'macos', 'production-x']) {
      await register('pool', cls).expect(403);
    }
  });

  it('needs to know what a production host offers', async () => {
    for (const capacity of [null, {}, { ...hostCapacity, cpus: -1 }]) {
      await register('pool', HOST, capacity).expect(400);
    }
  });

  it('with the fleet token never gives a production host', async () => {
    await register('fleet', HOST).expect(403);
    await register('fleet', 'default').expect(200);
  });

  it('works on a Hub with no fleet, where the pool token cannot sign agent tokens', async () => {
    vi.stubEnv('FINALIZE_RUNNER_FLEET_TOKEN', '');
    vi.stubEnv('FINALIZE_RUNNER_TOKEN_SECRET', '');
    const { token } = (await register('pool', HOST).expect(200)).body as { token: string };
    expect(verifyAgentToken(token)?.runnerClass).toBe(HOST);
    const { createHmac } = await import('crypto');
    const body = token.split('.')[0];
    const forged = createHmac('sha256', 'pool').update(body).digest('base64url');
    expect(verifyAgentToken(`${body}.${forged}`)).toBeNull();
  });

  it('stays closed without either token', () => {
    expect(isRunnerFleetEnabled({})).toBe(false);
    expect(authenticateFleetToken('', { AGENT_HUB_PRODUCTION_POOL_TOKEN: '' }).ok).toBe(false);
  });
});
