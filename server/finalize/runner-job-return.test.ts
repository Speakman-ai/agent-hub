import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import express, { type Express } from 'express';
import request from 'supertest';
import { getOrgsDb, initOrgsDb, setOrgsDbPathForTests } from '../orgs.js';
import { enqueueRunnerJob, probeRunnerJobLoss, reapExpiredRunnerLeases } from './runner-queue.js';

vi.mock('./hub-task-protection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hub-task-protection.js')>();
  return {
    ...actual,
    armHubTaskProtection: vi.fn(async () => 'skipped' as const),
    clearHubTaskProtection: vi.fn(async () => 'skipped' as const),
  };
});
vi.mock('./runner-fleet-scaler.js', () => ({ reconcileFleetCapacity: vi.fn(async () => {}) }));

import { armHubTaskProtection } from './hub-task-protection.js';
import { createRemoteRunnerBackend } from './runner-backend-remote.js';
import { AGENT_SHUTDOWN_DETAIL } from './runner-agent.js';
import { getJobChannel } from './runner-job-channel.js';
import { detailIsSpotReclaim } from './spot-interruption.js';
import {
  DEFAULT_MAX_RETURNS_BEFORE_START,
  detailIsReturnedBeforeStart,
  resolveMaxReturnsBeforeStart,
} from './runner-job-return.js';
import createRunnerRoutes from './runner-routes.js';
import type { RunnerLease } from './runner-backend.js';
import {
  classifyDeployRunnerLoss,
  isUndeliveredDeployRunnerLoss,
} from '../deploy/deploy-runner-loss.js';

const tick = () => new Promise((r) => setImmediate(r));
const FLEET = 'test-fleet-secret';

const SPEC = {
  orgId: 'orgA',
  projectId: 'p1',
  runId: 'r1',
  jobId: 'e2e',
  matrixKey: '',
  image: 'img:latest',
  worktreePath: '/tmp/wt',
  composeProjectName: 'cp',
  env: {},
  labels: {},
};

describe('a runner returns a claimed job before it started', () => {
  let dir: string;
  let app: Express;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'runner-job-return-'));
    setOrgsDbPathForTests(path.join(dir, 'orgs.db'));
    initOrgsDb();
    process.env.FINALIZE_RUNNER_FLEET_TOKEN = FLEET;
    process.env.FINALIZE_RUNNER_TOKEN_SECRET = 'test-secret';
    delete process.env.FINALIZE_RUNNER_MAX_RETURNS_BEFORE_START;
    app = express()
      .use(express.json())
      .use(createRunnerRoutes({ claimWaitMs: 500, pollWaitMs: 200, leaseMs: 60_000 }));
  });

  afterEach(() => {
    setOrgsDbPathForTests(null);
    rmSync(dir, { recursive: true, force: true });
    delete process.env.FINALIZE_RUNNER_FLEET_TOKEN;
    delete process.env.FINALIZE_RUNNER_TOKEN_SECRET;
    delete process.env.FINALIZE_RUNNER_MAX_RETURNS_BEFORE_START;
  });

  const register = async (): Promise<string> => {
    const r = await request(app).post('/api/runners/register').send({ fleetToken: FLEET });
    expect(r.status).toBe(200);
    return r.body.token as string;
  };

  const claim = async (token: string) => {
    const r = await request(app)
      .post('/api/runners/claim')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    return r;
  };

  const returnJob = (token: string, jobId: string, body: Record<string, unknown>) =>
    request(app)
      .post(`/api/runners/jobs/${jobId}/error`)
      .set('Authorization', `Bearer ${token}`)
      .send(body);

  const row = (jobId: string) =>
    getOrgsDb()
      .prepare('SELECT state, claimed_by, detail, attempt FROM runner_jobs WHERE id=?')
      .get(jobId) as {
      state: string;
      claimed_by: string | null;
      detail: string | null;
      attempt: number;
    };

  /** Acquire through the real remote backend and have `token` claim it. */
  const acquireAndClaim = async (
    token: string,
    opts: { acquireTimeoutMs?: number } = {},
  ): Promise<{ jobId: string; lease: RunnerLease }> => {
    const backend = createRemoteRunnerBackend({ acquireTimeoutMs: opts.acquireTimeoutMs ?? 5_000 });
    const acquireP = backend.acquire(SPEC);
    const c = await claim(token);
    expect(c.status).toBe(200);
    return { jobId: c.body.jobId as string, lease: await acquireP };
  };

  it('requeues the job and the step runs on another runner without failing', async () => {
    const stopping = await register();
    const healthy = await register();
    const { jobId, lease } = await acquireAndClaim(stopping);

    const step = lease.spawnStep({
      step: { name: 't', run: 'true' },
      index: 0,
      cwd: '/tmp',
      env: {},
    });
    const errors: Error[] = [];
    const closes: Array<number | null> = [];
    const logs: string[] = [];
    step.on('error', (e) => errors.push(e));
    step.on('close', (c) => closes.push(c));
    step.stderr?.on('data', (d) => logs.push(String(d)));

    // An agent from before the structured flag sends only the detail string.
    const back = await returnJob(stopping, jobId, { detail: AGENT_SHUTDOWN_DETAIL });
    expect(back.status).toBe(204);
    await tick();
    expect(errors).toEqual([]);
    expect(row(jobId)).toMatchObject({ state: 'queued', claimed_by: null });
    expect(logs.join('')).toMatch(/requeued/);

    // Another runner picks it up and gets the step the first one never ran.
    const second = await claim(healthy);
    expect(second.status).toBe(200);
    expect(second.body.jobId).toBe(jobId);
    const poll = await request(app)
      .post(`/api/runners/jobs/${jobId}/poll`)
      .set('Authorization', `Bearer ${healthy}`)
      .send();
    expect(poll.body.type).toBe('run_step');
    await request(app)
      .post(`/api/runners/jobs/${jobId}/step-result`)
      .set('Authorization', `Bearer ${healthy}`)
      .send({ stepIndex: 0, exitCode: 0 });
    await tick();
    expect(closes).toEqual([0]);
    expect(errors).toEqual([]);
    await lease.release();
    expect(row(jobId).state).toBe('succeeded');
  });

  it('a requeued job is not reaped while it waits for a runner', async () => {
    const stopping = await register();
    const { jobId, lease } = await acquireAndClaim(stopping);
    await returnJob(stopping, jobId, { detail: 'stopping', returnedBeforeStart: true });
    expect(reapExpiredRunnerLeases(Date.now() + 60 * 60_000)).toEqual([]);
    expect(row(jobId).state).toBe('queued');
    await lease.release();
  });

  it('a step timing out while its returned job waits reads as runner loss', async () => {
    const stopping = await register();
    const { jobId, lease } = await acquireAndClaim(stopping);
    await returnJob(stopping, jobId, { detail: 'x', returnedBeforeStart: true });
    expect(probeRunnerJobLoss(jobId, Date.now())).toMatchObject({ state: 'queued', lost: true });
    await lease.release();
  });

  it('a job nobody has claimed yet is not read as lost', () => {
    const jobId = enqueueRunnerJob({
      orgId: 'orgA',
      projectId: 'p1',
      runId: 'r1',
      jobId: 'e2e',
      matrixKey: '',
      image: 'img:latest',
      specJson: '{}',
      now: Date.now(),
    });
    expect(probeRunnerJobLoss(jobId, Date.now())).toMatchObject({ state: 'queued', lost: false });
  });

  it('the returning agent loses access to the job', async () => {
    const stopping = await register();
    const { jobId, lease } = await acquireAndClaim(stopping);
    await returnJob(stopping, jobId, { detail: 'x', returnedBeforeStart: true });
    const poll = await request(app)
      .post(`/api/runners/jobs/${jobId}/poll`)
      .set('Authorization', `Bearer ${stopping}`)
      .send();
    expect(poll.status).toBe(403);
    await lease.release();
  });

  it('falls back to the lost-job path after the bound, saying how many times it was returned', async () => {
    process.env.FINALIZE_RUNNER_MAX_RETURNS_BEFORE_START = '2';
    const tokens = [await register(), await register(), await register()];
    const { jobId, lease } = await acquireAndClaim(tokens[0]!);
    const step = lease.spawnStep({
      step: { name: 't', run: 'true' },
      index: 0,
      cwd: '/tmp',
      env: {},
    });
    const errors: Error[] = [];
    step.on('error', (e) => errors.push(e));

    await returnJob(tokens[0]!, jobId, {
      detail: AGENT_SHUTDOWN_DETAIL,
      returnedBeforeStart: true,
    });
    expect(row(jobId).state).toBe('queued');
    expect((await claim(tokens[1]!)).body.jobId).toBe(jobId);
    await returnJob(tokens[1]!, jobId, {
      detail: AGENT_SHUTDOWN_DETAIL,
      returnedBeforeStart: true,
    });
    expect(row(jobId).state).toBe('queued');
    expect((await claim(tokens[2]!)).body.jobId).toBe(jobId);
    await returnJob(tokens[2]!, jobId, {
      detail: AGENT_SHUTDOWN_DETAIL,
      returnedBeforeStart: true,
    });
    await tick();

    expect(row(jobId).state).toBe('lost');
    expect(row(jobId).detail).toMatch(/returned 3 times/);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/returned 3 times/);
    // Deploys still read this as a loss before the step reached any runner.
    expect(detailIsReturnedBeforeStart(errors[0]!.message)).toBe(true);
    await lease.release();
  });

  it('fails with the queue time limit when nobody claims the returned job', async () => {
    const stopping = await register();
    const { jobId, lease } = await acquireAndClaim(stopping, { acquireTimeoutMs: 150 });
    const step = lease.spawnStep({
      step: { name: 't', run: 'true' },
      index: 0,
      cwd: '/tmp',
      env: {},
    });
    const errors: Error[] = [];
    step.on('error', (e) => errors.push(e));
    await returnJob(stopping, jobId, { detail: 'x', returnedBeforeStart: true });
    expect(row(jobId).state).toBe('queued');
    await new Promise((r) => setTimeout(r, 300));
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/no runner-agent claimed.*returned 1 time/);
    expect(row(jobId).state).toBe('lost');
    await lease.release();
  });

  it('does not requeue once a step reached the runner', async () => {
    const token = await register();
    const { jobId, lease } = await acquireAndClaim(token);
    const step = lease.spawnStep({
      step: { name: 't', run: 'true' },
      index: 0,
      cwd: '/tmp',
      env: {},
    });
    const errors: Error[] = [];
    step.on('error', (e) => errors.push(e));
    await request(app)
      .post(`/api/runners/jobs/${jobId}/poll`)
      .set('Authorization', `Bearer ${token}`)
      .send();
    await returnJob(token, jobId, { detail: AGENT_SHUTDOWN_DETAIL, returnedBeforeStart: true });
    await tick();
    expect(row(jobId).state).toBe('lost');
    expect(errors).toHaveLength(1);
    await lease.release();
  });

  it('a job lost mid-run keeps today’s lost path and classification', async () => {
    const token = await register();
    const { jobId, lease } = await acquireAndClaim(token);
    const step = lease.spawnStep({
      step: { name: 't', run: 'true' },
      index: 0,
      cwd: '/tmp',
      env: {},
    });
    const errors: Error[] = [];
    step.on('error', (e) => errors.push(e));
    await request(app)
      .post(`/api/runners/jobs/${jobId}/poll`)
      .set('Authorization', `Bearer ${token}`)
      .send();
    await returnJob(token, jobId, { detail: 'docker exec failed' });
    await tick();
    expect(row(jobId)).toMatchObject({ state: 'lost', detail: 'docker exec failed' });
    expect(errors[0]!.message).toBe('runner agent lost — docker exec failed');
    expect(detailIsSpotReclaim(errors[0]!.message)).toBe(false);
    await lease.release();
  });

  it('a started job lost after a Spot notice is reported as a Spot reclaim', async () => {
    process.env.FINALIZE_SPOT_REQUEUE_ON_NOTICE = '0';
    try {
      const token = await register();
      const { jobId, lease } = await acquireAndClaim(token);
      const step = lease.spawnStep({
        step: { name: 't', run: 'true' },
        index: 0,
        cwd: '/tmp',
        env: {},
      });
      const errors: Error[] = [];
      step.on('error', (e) => errors.push(e));
      await request(app)
        .post(`/api/runners/jobs/${jobId}/poll`)
        .set('Authorization', `Bearer ${token}`)
        .send();
      await request(app)
        .post(`/api/runners/jobs/${jobId}/heartbeat`)
        .set('Authorization', `Bearer ${token}`)
        .send({ spotInterruption: true });
      await returnJob(token, jobId, { detail: 'docker daemon went away' });
      await tick();
      expect(errors).toHaveLength(1);
      expect(detailIsSpotReclaim(errors[0]!.message)).toBe(true);
      await lease.release();
    } finally {
      delete process.env.FINALIZE_SPOT_REQUEUE_ON_NOTICE;
    }
  });

  describe('agent disconnects while the claim waits on task protection', () => {
    /** Claim over real HTTP, drop the connection while protection is being set, then let it finish. */
    const claimAndHangUp = async (port: number, token: string): Promise<void> => {
      let releaseArm!: () => void;
      const armGate = new Promise<void>((r) => {
        releaseArm = r;
      });
      let armEntered!: () => void;
      const entered = new Promise<void>((r) => {
        armEntered = r;
      });
      vi.mocked(armHubTaskProtection).mockImplementationOnce(async () => {
        armEntered();
        await armGate;
        return 'skipped';
      });
      const ctl = new AbortController();
      const p = fetch(`http://127.0.0.1:${port}/api/runners/claim`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
        signal: ctl.signal,
      }).catch(() => null);
      await entered;
      ctl.abort();
      await p;
      await new Promise((r) => setTimeout(r, 50));
      releaseArm();
      await new Promise((r) => setTimeout(r, 50));
    };

    const withServer = async (fn: (port: number) => Promise<void>): Promise<void> => {
      const server = app.listen(0);
      try {
        await fn((server.address() as { port: number }).port);
      } finally {
        // The aborted fetch leaves a keep-alive socket that close() would wait out.
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    };

    it('puts the job back in the queue while under the bound', async () => {
      const token = await register();
      const backend = createRemoteRunnerBackend({ acquireTimeoutMs: 5_000 });
      const acquireP = backend.acquire(SPEC);
      acquireP.catch(() => {});
      const jobId = (getOrgsDb().prepare('SELECT id FROM runner_jobs').get() as { id: string }).id;
      await withServer((port) => claimAndHangUp(port, token));
      expect(row(jobId)).toMatchObject({ state: 'queued', claimed_by: null, attempt: 1 });

      // A healthy runner still gets it and acquire completes.
      const next = await claim(await register());
      expect(next.body.jobId).toBe(jobId);
      const lease = await acquireP;
      await lease.release();
    });

    it('applies the bound: past it the job is lost with the return count', async () => {
      process.env.FINALIZE_RUNNER_MAX_RETURNS_BEFORE_START = '1';
      const token = await register();
      const backend = createRemoteRunnerBackend({ acquireTimeoutMs: 5_000 });
      const acquireP = backend.acquire(SPEC);
      const outcome = acquireP.then(
        () => null,
        (e: Error) => e.message,
      );
      const jobId = (getOrgsDb().prepare('SELECT id FROM runner_jobs').get() as { id: string }).id;
      await withServer(async (port) => {
        await claimAndHangUp(port, token);
        expect(row(jobId).state).toBe('queued');
        await claimAndHangUp(port, token);
      });
      expect(row(jobId).state).toBe('lost');
      expect(row(jobId).detail).toMatch(/returned 2 times/);
      expect(await outcome).toMatch(/returned 2 times/);
    });

    it('with requeue disabled the first disconnect is a loss', async () => {
      process.env.FINALIZE_RUNNER_MAX_RETURNS_BEFORE_START = '0';
      const token = await register();
      const backend = createRemoteRunnerBackend({ acquireTimeoutMs: 5_000 });
      backend.acquire(SPEC).catch(() => {});
      const jobId = (getOrgsDb().prepare('SELECT id FROM runner_jobs').get() as { id: string }).id;
      await withServer((port) => claimAndHangUp(port, token));
      expect(row(jobId)).toMatchObject({ state: 'lost' });
      expect(row(jobId).detail).toMatch(/returned 1 time\b/);
    });
  });

  it('a claim long-poll whose agent hung up does not take a job', async () => {
    const token = await register();
    const server = app.listen(0);
    try {
      const { port } = server.address() as { port: number };
      // The agent's task is killed while its claim long-poll waits on an empty queue.
      const ctl = new AbortController();
      const p = fetch(`http://127.0.0.1:${port}/api/runners/claim`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
        signal: ctl.signal,
      }).catch(() => null);
      await new Promise((r) => setTimeout(r, 100));
      ctl.abort();
      await p;
      await new Promise((r) => setTimeout(r, 50));
      const jobId = enqueueRunnerJob({
        orgId: 'orgA',
        projectId: 'p1',
        runId: 'r1',
        jobId: 'e2e',
        matrixKey: '',
        image: 'img:latest',
        specJson: '{}',
        now: Date.now(),
      });
      // Longer than the claim loop's 500ms tick and its 500ms wait.
      await new Promise((r) => setTimeout(r, 700));
      expect(row(jobId)).toMatchObject({ state: 'queued', claimed_by: null });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('getJobChannel survives a requeue so the waiting step keeps its handle', async () => {
    const stopping = await register();
    const { jobId, lease } = await acquireAndClaim(stopping);
    await returnJob(stopping, jobId, { detail: 'x', returnedBeforeStart: true });
    expect(getJobChannel(jobId)).toBeDefined();
    await lease.release();
  });
});

describe('returned-before-start rule', () => {
  it('reads the bound from env with a small default', () => {
    expect(resolveMaxReturnsBeforeStart({})).toBe(DEFAULT_MAX_RETURNS_BEFORE_START);
    expect(resolveMaxReturnsBeforeStart({ FINALIZE_RUNNER_MAX_RETURNS_BEFORE_START: '5' })).toBe(5);
    expect(resolveMaxReturnsBeforeStart({ FINALIZE_RUNNER_MAX_RETURNS_BEFORE_START: '0' })).toBe(0);
    expect(resolveMaxReturnsBeforeStart({ FINALIZE_RUNNER_MAX_RETURNS_BEFORE_START: 'x' })).toBe(
      DEFAULT_MAX_RETURNS_BEFORE_START,
    );
  });

  it('the agent hand-back text matches the shared rule', () => {
    expect(detailIsReturnedBeforeStart(AGENT_SHUTDOWN_DETAIL)).toBe(true);
    expect(detailIsReturnedBeforeStart('inner dockerd not ready')).toBe(false);
  });

  it('deploys still treat a hand-back loss as undelivered', () => {
    const message = `runner agent lost — ${AGENT_SHUTDOWN_DETAIL}`;
    const loss = classifyDeployRunnerLoss({ exitCode: -1, spawnError: message });
    expect(loss).not.toBeNull();
    expect(isUndeliveredDeployRunnerLoss({ exitCode: -1, spawnError: message }, loss!)).toBe(true);
  });
});
