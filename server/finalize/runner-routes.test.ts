import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import express, { type Express } from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { getOrgsDb, initOrgsDb, ORGS_DB_BUSY_TIMEOUT_MS, setOrgsDbPathForTests } from '../orgs.js';
import {
  cancelRunnerJob,
  enqueueRunnerJob,
  getRunnerJobStatus,
  runnerJobCleanupEvidence,
  reapExpiredRunnerLeases,
  reportRunnerJob,
} from './runner-queue.js';

// Mock Hub-driven task protection: by default the arm/clear calls resolve
// instantly ('skipped'), so every existing test is unaffected; the await-race
// test below overrides arm with a deferred promise to assert the claim handler
// blocks on it.
vi.mock('./hub-task-protection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hub-task-protection.js')>();
  return {
    ...actual,
    armHubTaskProtection: vi.fn(async () => 'skipped' as const),
    clearHubTaskProtection: vi.fn(async () => 'skipped' as const),
  };
});
import { armHubTaskProtection } from './hub-task-protection.js';
import { createRemoteRunnerBackend } from './runner-backend-remote.js';
import { httpTransport } from './runner-agent.js';
import { createJobChannel, getJobChannel, removeJobChannel } from './runner-job-channel.js';
import { detailIsSpotReclaim } from './spot-interruption.js';
import type { AddressInfo } from 'net';
import createRunnerRoutes, {
  parseResourceSummary,
  type JobResourcesEvent,
} from './runner-routes.js';
import type { EnvironmentBootEvent } from './environment-boot-metrics.js';
import type { RunnerLease } from './runner-backend.js';
import { verifyAgentToken } from './runner-auth.js';

const tick = () => new Promise((r) => setImmediate(r));
const FLEET = 'test-fleet-secret';

describe('parseResourceSummary', () => {
  it('accepts a well-formed summary', () => {
    expect(
      parseResourceSummary({
        peakMemBytes: 100,
        memTotalBytes: 200,
        peakCpuPercent: 50,
        avgCpuPercent: 10,
        samples: 3,
        durationMs: 5000,
      }),
    ).toEqual({
      peakMemBytes: 100,
      memTotalBytes: 200,
      peakCpuPercent: 50,
      avgCpuPercent: 10,
      samples: 3,
      durationMs: 5000,
    });
  });

  it('preserves null CPU and defaults samples/duration', () => {
    const r = parseResourceSummary({
      peakMemBytes: 1,
      memTotalBytes: 2,
      peakCpuPercent: null,
      avgCpuPercent: null,
    });
    expect(r).toMatchObject({
      peakCpuPercent: null,
      avgCpuPercent: null,
      samples: 0,
      durationMs: 0,
    });
  });

  it.each([
    null,
    undefined,
    'nope',
    {},
    { peakMemBytes: -1, memTotalBytes: 2 },
    { peakMemBytes: 1, memTotalBytes: 0 },
    { peakMemBytes: 'x', memTotalBytes: 2 },
  ])('rejects malformed input %j', (bad) => {
    expect(parseResourceSummary(bad)).toBeNull();
  });
});

describe('runner-routes (HTTP control plane)', () => {
  let dir: string;
  let app: Express;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'runner-routes-'));
    setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
    initOrgsDb();
    process.env.FINALIZE_RUNNER_FLEET_TOKEN = FLEET;
    process.env.FINALIZE_RUNNER_TOKEN_SECRET = 'test-secret';
    app = express()
      .use(express.json())
      .use(createRunnerRoutes({ claimWaitMs: 2000, pollWaitMs: 1500, leaseMs: 60_000 }));
  });

  afterEach(() => {
    setOrgsDbPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
    delete process.env.FINALIZE_RUNNER_FLEET_TOKEN;
    delete process.env.FINALIZE_RUNNER_TOKEN_SECRET;
  });

  const register = async (capabilities?: string[]): Promise<string> => {
    const r = await request(app)
      .post('/api/runners/register')
      .send({ fleetToken: FLEET, ...(capabilities ? { capabilities } : {}) });
    expect(r.status).toBe(200);
    return r.body.token as string;
  };

  const SPEC = {
    orgId: 'orgA',
    projectId: 'p1',
    runId: 'r1',
    jobId: 'e2e',
    matrixKey: '',
    image: 'img:latest',
    worktreePath: '/tmp/wt',
    composeProjectName: 'cp',
    env: { FOO: 'bar' },
    labels: {},
  };

  describe('environment jobs', () => {
    const enqEnv = () =>
      enqueueRunnerJob({
        orgId: 'orgA',
        projectId: 'p1',
        runId: 'prenv-1',
        jobId: 'pr-7',
        matrixKey: 'environment',
        image: 'img:latest',
        specJson: JSON.stringify({ kind: 'environment' }),
        kind: 'environment',
        now: Date.now(),
      });
    const claim = async (token: string) => {
      const r = await request(app)
        .post('/api/runners/claim')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(r.status).toBe(200);
      return r.body.jobId as string;
    };

    it('does not hand an environment job to an agent without the capability', async () => {
      const stale = await register(['bogus']);
      const id = enqEnv();
      const r = await request(app)
        .post('/api/runners/claim')
        .set('Authorization', `Bearer ${stale}`)
        .send({});
      expect(r.status).toBe(204);
      expect(await claim(await register(['environment']))).toBe(id);
    });

    it('records the reported upstream and survives the in-process channel being absent', async () => {
      const token = await register(['environment']);
      const id = enqEnv();
      expect(await claim(token)).toBe(id);
      // No job channel exists (as after a Hub restart): heartbeats still land.
      const hb = await request(app)
        .post(`/api/runners/jobs/${id}/heartbeat`)
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(hb.status).toBe(204);
      const ready = await request(app)
        .post(`/api/runners/jobs/${id}/environment`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'ready', host: '10.1.2.3', port: 32790 });
      expect(ready.status).toBe(204);
      expect(getRunnerJobStatus(id)).toMatchObject({
        state: 'running',
        endpoint: { host: '10.1.2.3', port: 32790 },
      });
    });

    describe('boot report', () => {
      const boots: EnvironmentBootEvent[] = [];
      const saveUrl = vi.fn(async (org: string, project: string) => `https://up/${org}/${project}`);
      beforeEach(() => {
        boots.length = 0;
        saveUrl.mockClear();
        app = express()
          .use(express.json())
          .use(
            createRunnerRoutes({
              claimWaitMs: 2000,
              onEnvironmentBoot: (e) => boots.push(e),
              layerCacheSaveUrl: saveUrl,
            }),
          );
      });
      const enqueue = (environment: object) =>
        enqueueRunnerJob({
          orgId: 'orgA',
          projectId: 'p1',
          runId: 'prenv-qa-1',
          jobId: 'qa-abc',
          matrixKey: 'environment',
          image: 'img:latest',
          specJson: JSON.stringify({ kind: 'environment', environment }),
          kind: 'environment',
          now: Date.now() - 5_000,
        });
      const report = (token: string, id: string, body: object) =>
        request(app)
          .post(`/api/runners/jobs/${id}/environment`)
          .set('Authorization', `Bearer ${token}`)
          .send(body);
      const READY = { status: 'ready', host: '10.1.2.3', port: 32790 };

      it('hands the timings on once, and answers with an upload URL for that project', async () => {
        const token = await register(['environment']);
        const id = enqueue({ layerCache: { restoreUrl: null } });
        await claim(token);
        const body = {
          ...READY,
          // What an agent sends is not trusted to name the project.
          projectId: 'p2',
          boot: { layerCache: 'miss', phases: { build: 1200.4, health: -1, bogus: 5 } },
        };
        const first = await report(token, id, body);
        expect(first.status).toBe(200);
        expect(first.body).toEqual({ layerCacheSaveUrl: 'https://up/orgA/p1' });
        await report(token, id, body).expect(200);
        expect(boots).toEqual([
          {
            orgId: 'orgA',
            projectId: 'p1',
            label: 'qa-abc',
            backend: 'remote',
            outcome: 'ready',
            boot: { layerCache: 'miss', phases: { build: 1200, queue: expect.any(Number) } },
          },
        ]);
        expect(boots[0].boot.phases.queue).toBeGreaterThanOrEqual(5_000);
      });

      it('records the wait for a runner for an agent that sends no timings', async () => {
        const token = await register(['environment']);
        const id = enqueue({});
        await claim(token);
        await report(token, id, READY).expect(204);
        expect(saveUrl).not.toHaveBeenCalled();
        expect(boots.map((b) => b.boot)).toEqual([
          { layerCache: 'off', phases: { queue: expect.any(Number) } },
        ]);
      });

      it('records a failed boot, and a lost one only with its timings', async () => {
        const token = await register(['environment']);
        for (const status of ['failed', 'lost']) {
          const id = enqueue({});
          await claim(token);
          await report(token, id, { status, detail: 'x' }).expect(204);
          await report(token, id, { status, detail: 'x' }).expect(204);
        }
        expect(boots.map((b) => b.outcome)).toEqual(['failed']);
        const id = enqueue({});
        await claim(token);
        const lost = { status: 'lost', detail: 'x', boot: { phases: { checkout: 9 } } };
        await report(token, id, lost).expect(204);
        expect(boots[1]).toMatchObject({ outcome: 'lost', boot: { phases: { checkout: 9 } } });
      });
    });

    it('rejects a bad endpoint and answers 410 once the environment was stopped', async () => {
      const token = await register(['environment']);
      const id = enqEnv();
      await claim(token);
      const bad = await request(app)
        .post(`/api/runners/jobs/${id}/environment`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'ready', host: 'x y', port: 0 });
      expect(bad.status).toBe(400);
      cancelRunnerJob({ jobId: id, now: Date.now() });
      const gone = await request(app)
        .post(`/api/runners/jobs/${id}/environment`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'ready', host: '10.1.2.3', port: 32790 });
      expect(gone.status).toBe(410);
      const hb = await request(app)
        .post(`/api/runners/jobs/${id}/heartbeat`)
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(hb.status).toBe(410);
    });

    it('records a failed bring-up, and a live environment whose agent finishes as lost', async () => {
      const token = await register(['environment']);
      const failed = enqEnv();
      await claim(token);
      await request(app)
        .post(`/api/runners/jobs/${failed}/environment`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'failed', detail: 'compose up failed' })
        .expect(204);
      expect(getRunnerJobStatus(failed)).toMatchObject({
        state: 'failed',
        detail: 'compose up failed',
      });
      await request(app)
        .post(`/api/runners/jobs/${failed}/finish`)
        .set('Authorization', `Bearer ${token}`)
        .send({})
        .expect(204);
      expect(getRunnerJobStatus(failed)?.state).toBe('failed');

      const live = enqEnv();
      await claim(token);
      await request(app)
        .post(`/api/runners/jobs/${live}/finish`)
        .set('Authorization', `Bearer ${token}`)
        .send({})
        .expect(204);
      expect(getRunnerJobStatus(live)?.state).toBe('lost');
    });

    it('records a verified cleanup only when the finishing agent states it', async () => {
      const token = await register(['environment']);
      const finish = async (body: object) => {
        const id = enqEnv();
        await claim(token);
        cancelRunnerJob({ jobId: id, now: Date.now() });
        await request(app)
          .post(`/api/runners/jobs/${id}/finish`)
          .set('Authorization', `Bearer ${token}`)
          .send(body)
          .expect(204);
        return runnerJobCleanupEvidence(id);
      };
      expect(await finish({})).toMatchObject({ confirmedAt: null });
      expect(await finish({ cleanupConfirmed: true })).toMatchObject({
        confirmedAt: expect.any(Number),
      });
    });

    it('accepts the cleanup of a dead agent’s environment from the next agent', async () => {
      const dead = await register(['environment']);
      const id = enqEnv();
      await claim(dead);
      const next = await register(['environment']);
      const report = (jobIds: unknown) =>
        request(app)
          .post('/api/runners/environments/cleaned')
          .set('Authorization', `Bearer ${next}`)
          .send({ jobIds });
      await report('x').expect(400);
      await report([id, 'unknown']).expect(204);
      expect(getRunnerJobStatus(id)).toMatchObject({ state: 'lost' });
      expect(runnerJobCleanupEvidence(id)).toMatchObject({ confirmedAt: expect.any(Number) });

      // A queued one was never on any host, so nobody can have cleaned it.
      const queued = enqEnv();
      await report([queued]).expect(204);
      expect(getRunnerJobStatus(queued)).toMatchObject({ state: 'queued' });
    });

    it('an environment that dies after ready is recorded as lost', async () => {
      const token = await register(['environment']);
      const id = enqEnv();
      await claim(token);
      await request(app)
        .post(`/api/runners/jobs/${id}/environment`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'ready', host: '10.1.2.3', port: 32790 })
        .expect(204);
      await request(app)
        .post(`/api/runners/jobs/${id}/environment`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'lost', detail: 'the environment container stopped' })
        .expect(204);
      expect(getRunnerJobStatus(id)).toMatchObject({
        state: 'lost',
        detail: 'the environment container stopped',
      });
    });
  });

  it('orgs.db waits out a locked writer instead of failing fast', () => {
    expect(getOrgsDb().pragma('busy_timeout', { simple: true })).toBe(ORGS_DB_BUSY_TIMEOUT_MS);
  });

  it('claim answers 503 on SQLITE_BUSY instead of an unhandled rejection that kills the Hub', async () => {
    const token = await register();
    // Fail fast so the test doesn't sit out the real 5s wait, then hold the
    // write lock from a second connection the way the checkpoint worker does.
    getOrgsDb().pragma('busy_timeout = 0');
    const holder = new Database(getOrgsDb().name);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      holder.exec('BEGIN IMMEDIATE');
      const res = await request(app)
        .post('/api/runners/claim')
        .set('authorization', `Bearer ${token}`)
        .send({});
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/busy/);
      await tick();
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
      holder.exec('ROLLBACK');
      holder.close();
    }
  });

  it('claim AWAITS task protection before returning the job (closes the claim→protect race)', async () => {
    const mockedArm = vi.mocked(armHubTaskProtection);
    let releaseArm!: () => void;
    let armSettled = false;
    // Deferred arm: stays pending until we release it. With the handler awaiting
    // the arm, the claim response can't be sent until then. (A fire-and-forget
    // `void arm()` would send the job immediately → this test would fail.)
    mockedArm.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseArm = () => {
            armSettled = true;
            resolve('armed');
          };
        }),
    );
    // Register WITH a task ARN so the claim handler looks it up and arms THIS task.
    const taskArn = 'arn:aws:ecs:us-east-2:1:task/test-fleet/abc123';
    const reg = await request(app)
      .post('/api/runners/register')
      .send({ fleetToken: FLEET, ecsTaskArn: taskArn });
    expect(reg.status).toBe(200);
    const token = reg.body.token as string;
    enqueueRunnerJob({
      orgId: 'orgA',
      projectId: 'p1',
      runId: 'r1',
      jobId: 'e2e',
      matrixKey: '',
      image: 'img:latest',
      specJson: '{}',
      now: Date.now(),
    });

    const claimP = request(app)
      .post('/api/runners/claim')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    let responded = false;
    void claimP.then(() => {
      responded = true;
    });

    // Ample time for the handler to claim + invoke arm. The claim must still be
    // BLOCKED on the (un-released) arm — that's the race being closed.
    await new Promise((r) => setTimeout(r, 50));
    expect(mockedArm).toHaveBeenCalledWith(taskArn, expect.anything(), { force: true });
    expect(responded).toBe(false);

    releaseArm();
    const claim = await claimP;
    expect(claim.status).toBe(200);
    expect(armSettled).toBe(true);
  });

  it('heartbeat with spotInterruption=true requeues the job immediately as a spot reclaim', async () => {
    const token = await register();
    enqueueRunnerJob({
      orgId: 'orgA',
      projectId: 'p1',
      runId: 'r1',
      jobId: 'e2e',
      matrixKey: '',
      image: 'img:latest',
      specJson: '{}',
      now: Date.now(),
    });
    const claim = await request(app)
      .post('/api/runners/claim')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(claim.status).toBe(200);
    const jobId = claim.body.jobId as string;
    const channel = createJobChannel(jobId);
    const failSpy = vi.spyOn(channel, 'fail');

    // End-to-end through express.json() parsing: the real transport body shape.
    const hb = await request(app)
      .post(`/api/runners/jobs/${jobId}/heartbeat`)
      .set('Authorization', `Bearer ${token}`)
      .send({ spotInterruption: true });
    // 410 tells the agent to kill the step now instead of running a duplicate.
    expect(hb.status).toBe(410);

    // The in-process channel fails right away with the spot_reclaimed marker, so
    // step-runner classifies the in-flight step as `spot_reclaimed` and the
    // per-instance retry re-queues it, without waiting for the kill + lease expiry.
    expect(failSpy).toHaveBeenCalledTimes(1);
    expect(detailIsSpotReclaim((failSpy.mock.calls[0]![0] as Error).message)).toBe(true);

    const row = getOrgsDb()
      .prepare('SELECT state, spot_interruption_at, detail FROM runner_jobs WHERE id=?')
      .get(jobId) as { state: string; spot_interruption_at: number | null; detail: string | null };
    expect(row.state).toBe('lost');
    expect(row.spot_interruption_at).not.toBeNull();
    expect(row.detail).toMatch(/spot interruption notice/);

    // Already terminal, so the reaper has nothing left to do for it.
    expect(reapExpiredRunnerLeases(Date.now() + 10 * 60_000)).toEqual([]);

    // A repeat report (the agent keeps re-sending the sticky flag) changes
    // nothing and keeps answering gone.
    const again = await request(app)
      .post(`/api/runners/jobs/${jobId}/heartbeat`)
      .set('Authorization', `Bearer ${token}`)
      .send({ spotInterruption: true });
    expect(again.status).toBe(410);
    expect(failSpy).toHaveBeenCalledTimes(1);
    removeJobChannel(jobId);
  });

  it('hands out no desktop job, and tells a runner still holding one to discard its home', async () => {
    const base = { orgId: 'orgA', projectId: 'p', runId: 'desk', jobId: 'desktop', image: 'img' };
    enqueueRunnerJob({
      ...base,
      id: 'desk-1',
      matrixKey: 'desktop',
      kind: 'desktop',
      specJson: '{}',
      now: 1,
    });
    const token = await register();
    const auth = { Authorization: `Bearer ${token}` };
    expect((await request(app).post('/api/runners/claim').set(auth).send({})).status).toBe(204);

    // As an older agent left it: claimed, then cancelled by the cleanup.
    const id = verifyAgentToken(token)!.agentId;
    getOrgsDb()
      .prepare("UPDATE runner_jobs SET state='claimed', claimed_by=? WHERE id='desk-1'")
      .run(id);
    cancelRunnerJob({ jobId: 'desk-1', detail: 'desktop removed', now: 2 });

    const home = '/api/runners/jobs/desk-1/desktop-home';
    const put = await request(app)
      .put(home)
      .set(auth)
      .set('content-type', 'application/gzip')
      .send(Buffer.alloc(256 * 1024));
    expect(put.status).toBe(410);
    const decision = await request(app).get(`${home}-decision`).set(auth);
    expect(decision.body).toEqual({ decision: 'discard' });
    expect((await request(app).get(`${home}-decision`)).status).toBe(401);
  });

  it('heartbeat answers 410 once the job is terminal so the agent stops its step', async () => {
    const token = await register();
    enqueueRunnerJob({
      orgId: 'orgA',
      projectId: 'p1',
      runId: 'r1',
      jobId: 'e2e',
      matrixKey: '',
      image: 'img:latest',
      specJson: '{}',
      now: Date.now(),
    });
    const claim = await request(app)
      .post('/api/runners/claim')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    const jobId = claim.body.jobId as string;
    const live = await request(app)
      .post(`/api/runners/jobs/${jobId}/heartbeat`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(live.status).toBe(204);

    reportRunnerJob({ jobId, state: 'cancelled', detail: 'stopped', now: Date.now() });
    const gone = await request(app)
      .post(`/api/runners/jobs/${jobId}/heartbeat`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(gone.status).toBe(410);
  });

  it('FINALIZE_SPOT_REQUEUE_ON_NOTICE=0 stamps the notice but keeps the job running', async () => {
    vi.stubEnv('FINALIZE_SPOT_REQUEUE_ON_NOTICE', '0');
    try {
      const token = await register();
      enqueueRunnerJob({
        orgId: 'orgA',
        projectId: 'p1',
        runId: 'r1',
        jobId: 'e2e',
        matrixKey: '',
        image: 'img:latest',
        specJson: '{}',
        now: Date.now(),
      });
      const claim = await request(app)
        .post('/api/runners/claim')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      const jobId = claim.body.jobId as string;
      const channel = createJobChannel(jobId);
      const failSpy = vi.spyOn(channel, 'fail');
      const hb = await request(app)
        .post(`/api/runners/jobs/${jobId}/heartbeat`)
        .set('Authorization', `Bearer ${token}`)
        .send({ spotInterruption: true });
      expect(hb.status).toBe(204);
      expect(failSpy).not.toHaveBeenCalled();
      const row = getOrgsDb()
        .prepare('SELECT state, spot_interruption_at FROM runner_jobs WHERE id=?')
        .get(jobId) as { state: string; spot_interruption_at: number | null };
      expect(row.state).not.toBe('lost');
      expect(row.spot_interruption_at).not.toBeNull();
      removeJobChannel(jobId);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('heartbeat without the flag does not stamp a spot interruption', async () => {
    const token = await register();
    enqueueRunnerJob({
      orgId: 'orgA',
      projectId: 'p1',
      runId: 'r1',
      jobId: 'e2e',
      matrixKey: '',
      image: 'img:latest',
      specJson: '{}',
      now: Date.now(),
    });
    const claim = await request(app)
      .post('/api/runners/claim')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    const jobId = claim.body.jobId as string;
    const hb = await request(app)
      .post(`/api/runners/jobs/${jobId}/heartbeat`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(hb.status).toBe(204);
    const row = getOrgsDb()
      .prepare('SELECT spot_interruption_at FROM runner_jobs WHERE id=?')
      .get(jobId) as { spot_interruption_at: number | null };
    expect(row.spot_interruption_at).toBeNull();
  });

  it('rejects register with a bad fleet token and claim without an agent token', async () => {
    expect(
      (await request(app).post('/api/runners/register').send({ fleetToken: 'nope' })).status,
    ).toBe(401);
    expect((await request(app).post('/api/runners/claim').send({})).status).toBe(401);
  });

  it('refuses to register a native (macos) runner with the shared global token', async () => {
    // The global token cannot authorize a same-UID native runner — that would let
    // job code that reads it register agents for any tenant.
    const r = await request(app)
      .post('/api/runners/register')
      .send({ fleetToken: FLEET, runnerClass: 'macos' });
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/org-scoped/i);
  });

  it('registers a native runner with an org-scoped token, pinned to that org', async () => {
    process.env.FINALIZE_RUNNER_ORG_FLEET_TOKENS = JSON.stringify({ acme: 'acme-secret' });
    try {
      // An org-scoped token pins the agent to its org regardless of the requested
      // scope, and only for the native class it was issued for.
      const r = await request(app)
        .post('/api/runners/register')
        .send({ fleetToken: 'acme-secret', runnerClass: 'macos', orgScope: 'shared' });
      expect(r.status).toBe(200);
      const payload = verifyAgentToken(r.body.token as string);
      expect(payload).not.toBeNull();
      expect(payload!.orgScope).toBe('acme'); // pinned, not the requested 'shared'
      expect(payload!.runnerClass).toBe('macos');
    } finally {
      delete process.env.FINALIZE_RUNNER_ORG_FLEET_TOKENS;
    }
  });

  it('still registers a default (DinD) runner with the shared global token', async () => {
    const r = await request(app)
      .post('/api/runners/register')
      .send({ fleetToken: FLEET, runnerClass: 'default', orgScope: 'shared' });
    expect(r.status).toBe(200);
    const payload = verifyAgentToken(r.body.token as string);
    expect(payload!.orgScope).toBe('shared');
    expect(payload!.runnerClass).toBe('default');
  });

  it('full path: register → claim → poll(run_step) → logs → step-result → 410-on-release', async () => {
    const token = await register();
    const backend = createRemoteRunnerBackend({ acquireTimeoutMs: 3000 });
    let lease!: RunnerLease;
    const acquireP = backend.acquire(SPEC).then((l) => (lease = l));

    const claim = await request(app)
      .post('/api/runners/claim')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(claim.status).toBe(200);
    const jobId = claim.body.jobId as string;
    expect(claim.body.spec.jobId).toBe('e2e');
    expect(claim.body.spec.env).toEqual({ FOO: 'bar' });

    // The poll must actually be in flight for the channel to attach (which
    // unblocks acquire); Promise.all fires it concurrently with acquire+spawn.
    let step!: ReturnType<RunnerLease['spawnStep']>;
    const [poll] = await Promise.all([
      request(app)
        .post(`/api/runners/jobs/${jobId}/poll`)
        .set('Authorization', `Bearer ${token}`)
        .send(),
      (async () => {
        await acquireP;
        step = lease.spawnStep({
          step: { name: 's', run: 'echo hi' },
          index: 0,
          cwd: '/tmp/wt',
          env: { FOO: 'bar' },
        });
      })(),
    ]);
    expect(poll.body).toEqual({
      type: 'run_step',
      stepIndex: 0,
      run: 'echo hi',
      env: { FOO: 'bar' },
    });

    let out = '';
    step.stdout!.on('data', (d) => (out += d.toString()));
    const closes: Array<number | null> = [];
    step.on('close', (c) => closes.push(c));
    await request(app)
      .post(`/api/runners/jobs/${jobId}/logs`)
      .set('Authorization', `Bearer ${token}`)
      .send({ frames: [{ seq: 0, stepIndex: 0, stream: 'stdout', data: 'hi\n' }] });
    await request(app)
      .post(`/api/runners/jobs/${jobId}/step-result`)
      .set('Authorization', `Bearer ${token}`)
      .send({ stepIndex: 0, exitCode: 0 });
    await tick();
    expect(out).toBe('hi\n');
    expect(closes).toEqual([0]);

    // Release disposes the channel; the agent's next poll gets 410 = "job done,
    // tear down" (the reliable teardown signal, race-free vs the finish directive).
    await lease.release();
    expect(getJobChannel(jobId)).toBeUndefined();
    const gone = await request(app)
      .post(`/api/runners/jobs/${jobId}/poll`)
      .set('Authorization', `Bearer ${token}`)
      .send();
    expect(gone.status).toBe(410);
  });

  // Claim attaches immediately so Hub acquire is not blocked on DinD/worktree
  // bring-up. A hung bring-up used to keep heartbeats alive while Hub steps sat
  // `queued` forever (stranded matrix shards after siblings passed).
  it('claim attaches the channel so acquire unblocks before the first poll', async () => {
    const token = await register();
    const backend = createRemoteRunnerBackend({ acquireTimeoutMs: 5_000 });
    const acquireP = backend.acquire(SPEC);

    const claim = await request(app)
      .post('/api/runners/claim')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    expect(claim.status).toBe(200);
    const jobId = claim.body.jobId as string;
    expect(getJobChannel(jobId)?.isAttached).toBe(true);

    // Acquire must resolve without any poll — agent is still "bringing up".
    const lease = await acquireP;

    const step = lease.spawnStep({
      step: { name: 't', run: 'true' },
      index: 0,
      cwd: '/tmp',
      env: {},
    });
    const closes: Array<number | null> = [];
    step.on('close', (c) => closes.push(c));

    const poll = await request(app)
      .post(`/api/runners/jobs/${jobId}/poll`)
      .set('Authorization', `Bearer ${token}`)
      .send();
    expect(poll.status).toBe(200);
    expect(poll.body.type).toBe('run_step');

    await request(app)
      .post(`/api/runners/jobs/${jobId}/step-result`)
      .set('Authorization', `Bearer ${token}`)
      .send({ stepIndex: 0, exitCode: 0 });
    await tick();
    expect(closes).toEqual([0]);
    await lease.release();
  });

  // Bring-up failure AFTER claim-time attach: acquire already resolved; POST
  // /error must fail in-flight steps and mark the queue row lost.
  it('agent POST /error after claim-attach fails in-flight steps and marks the job lost', async () => {
    const token = await register();
    const backend = createRemoteRunnerBackend({ acquireTimeoutMs: 5_000 });
    const lease = await (async () => {
      const acquireP = backend.acquire(SPEC);
      const claim = await request(app)
        .post('/api/runners/claim')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(claim.status).toBe(200);
      return { jobId: claim.body.jobId as string, lease: await acquireP };
    })();
    const { jobId } = lease;

    const step = lease.lease.spawnStep({
      step: { name: 't', run: 'true' },
      index: 0,
      cwd: '/tmp',
      env: {},
    });
    const errors: Error[] = [];
    step.on('error', (err) => errors.push(err));

    const errRes = await request(app)
      .post(`/api/runners/jobs/${jobId}/error`)
      .set('Authorization', `Bearer ${token}`)
      .send({ detail: 'inner dockerd not ready within 120s' });
    expect(errRes.status).toBe(204);
    await tick();
    expect(errors.some((e) => /inner dockerd not ready/.test(e.message))).toBe(true);

    // Production always releases the acquired lease in job-runner's finally.
    // That cleanup must not overwrite the error route's terminal `lost` state.
    await lease.lease.release();

    const row = getOrgsDb()
      .prepare('SELECT state, detail FROM runner_jobs WHERE id=?')
      .get(jobId) as { state: string; detail: string | null };
    expect(row.state).toBe('lost');
    expect(row.detail).toBe('inner dockerd not ready within 120s');
    expect(getJobChannel(jobId)).toBeUndefined();
  });

  // Reviewer ask (card #1184): exercise the REAL httpTransport.reportError against
  // the REAL route over real HTTP — not supertest's .send() defaults — so the wire
  // contract is proven end-to-end: the transport's application/json content type
  // must make express.json() populate req.body.detail, otherwise the route silently
  // drops the bring-up detail and falls back to a generic message.
  it('real httpTransport.reportError reaches the route and its detail is parsed (not dropped)', async () => {
    const server = app.listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const reg = await request(app).post('/api/runners/register').send({ fleetToken: FLEET });
      expect(reg.status).toBe(200);
      const token = reg.body.token as string;
      enqueueRunnerJob({
        orgId: 'orgA',
        projectId: 'p1',
        runId: 'r1',
        jobId: 'e2e',
        matrixKey: '',
        image: 'img:latest',
        specJson: '{}',
        now: Date.now(),
      });
      const claim = await request(app)
        .post('/api/runners/claim')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(claim.status).toBe(200);
      const jobId = claim.body.jobId as string;

      // The real transport: real fetch, real headers (content type via shared auth).
      await httpTransport(base, token).reportError(jobId, 'inner dockerd not ready within 120s');

      const row = getOrgsDb()
        .prepare('SELECT state, detail FROM runner_jobs WHERE id=?')
        .get(jobId) as { state: string; detail: string | null };
      expect(row.state).toBe('lost');
      // The crux: req.body.detail was parsed (content type honored) → the specific
      // detail is persisted, NOT the 'runner agent reported a job error' fallback.
      expect(row.detail).toBe('inner dockerd not ready within 120s');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reports a job resource summary on finish, resolved to its run/job context', async () => {
    const events: JobResourcesEvent[] = [];
    const cbApp = express()
      .use(express.json())
      .use(
        createRunnerRoutes({
          claimWaitMs: 2000,
          pollWaitMs: 1500,
          leaseMs: 60_000,
          onJobResources: (e) => events.push(e),
        }),
      );
    const r = await request(cbApp).post('/api/runners/register').send({ fleetToken: FLEET });
    const token = r.body.token as string;
    const backend = createRemoteRunnerBackend({ acquireTimeoutMs: 3000 });
    let lease!: RunnerLease;
    const acquireP = backend.acquire(SPEC).then((l) => (lease = l));
    const claim = await request(cbApp)
      .post('/api/runners/claim')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    const jobId = claim.body.jobId as string;
    await Promise.all([
      request(cbApp)
        .post(`/api/runners/jobs/${jobId}/poll`)
        .set('Authorization', `Bearer ${token}`)
        .send(),
      acquireP,
    ]);

    const finish = await request(cbApp)
      .post(`/api/runners/jobs/${jobId}/finish`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        exitCode: 0,
        resourceSummary: {
          peakMemBytes: 1_700_000_000,
          memTotalBytes: 32_000_000_000,
          peakCpuPercent: 72.5,
          avgCpuPercent: 18.1,
          samples: 9,
          durationMs: 45_000,
        },
      });
    expect(finish.status).toBe(204);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      projectId: 'p1',
      runId: 'r1',
      jobName: 'e2e',
      matrixKey: '',
      summary: { peakMemBytes: 1_700_000_000, peakCpuPercent: 72.5 },
    });
    await lease.release();
  });

  it('bringup forwards the agent phase timings to the job channel, dropping junk', async () => {
    const cbApp = express()
      .use(express.json())
      .use(createRunnerRoutes({ claimWaitMs: 2000, pollWaitMs: 1500, leaseMs: 60_000 }));
    const r = await request(cbApp).post('/api/runners/register').send({ fleetToken: FLEET });
    const token = r.body.token as string;
    const backend = createRemoteRunnerBackend({ acquireTimeoutMs: 3000 });
    const acquireP = backend.acquire(SPEC);
    const claim = await request(cbApp)
      .post('/api/runners/claim')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    const jobId = claim.body.jobId as string;
    const lease = await acquireP;

    const res = await request(cbApp)
      .post(`/api/runners/jobs/${jobId}/bringup`)
      .set('Authorization', `Bearer ${token}`)
      .send({ timings: { materialize: 4100, chown: -5, container_start: 'slow', bogus: 1 } });
    expect(res.status).toBe(204);
    expect(getJobChannel(jobId)!.bringup).toEqual({ materialize: 4100 });

    const unauth = await request(cbApp)
      .post(`/api/runners/jobs/${jobId}/bringup`)
      .send({ timings: { materialize: 1 } });
    expect(unauth.status).toBe(401);
    await lease.release();
  });

  it('finish without a resource summary is a clean 204 (no callback)', async () => {
    const events: JobResourcesEvent[] = [];
    const cbApp = express()
      .use(express.json())
      .use(
        createRunnerRoutes({
          claimWaitMs: 2000,
          pollWaitMs: 1500,
          leaseMs: 60_000,
          onJobResources: (e) => events.push(e),
        }),
      );
    const r = await request(cbApp).post('/api/runners/register').send({ fleetToken: FLEET });
    const token = r.body.token as string;
    const backend = createRemoteRunnerBackend({ acquireTimeoutMs: 3000 });
    let lease!: RunnerLease;
    const acquireP = backend.acquire(SPEC).then((l) => (lease = l));
    const claim = await request(cbApp)
      .post('/api/runners/claim')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    const jobId = claim.body.jobId as string;
    await Promise.all([
      request(cbApp)
        .post(`/api/runners/jobs/${jobId}/poll`)
        .set('Authorization', `Bearer ${token}`)
        .send(),
      acquireP,
    ]);
    const finish = await request(cbApp)
      .post(`/api/runners/jobs/${jobId}/finish`)
      .set('Authorization', `Bearer ${token}`)
      .send({ exitCode: 0 });
    expect(finish.status).toBe(204);
    expect(events).toHaveLength(0);
    await lease.release();
  });

  it("forbids another agent from touching a job it didn't claim (403)", async () => {
    const tokenA = await register();
    const tokenB = await register();
    const backend = createRemoteRunnerBackend({ acquireTimeoutMs: 3000 });
    let lease!: RunnerLease;
    const acquireP = backend.acquire(SPEC).then((l) => (lease = l));

    const claim = await request(app)
      .post('/api/runners/claim')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({});
    const jobId = claim.body.jobId as string;

    // Fire agent A's poll (attaches → unblocks acquire) concurrently.
    const [, forbidden] = await Promise.all([
      request(app)
        .post(`/api/runners/jobs/${jobId}/poll`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send(),
      (async () => {
        await acquireP;
        // Agent B never claimed this job → forbidden.
        const res = await request(app)
          .post(`/api/runners/jobs/${jobId}/logs`)
          .set('Authorization', `Bearer ${tokenB}`)
          .send({ frames: [] });
        await lease.release();
        return res;
      })(),
    ]);
    expect(forbidden.status).toBe(403);
  });
});
