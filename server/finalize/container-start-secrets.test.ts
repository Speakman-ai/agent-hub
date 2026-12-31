/** A job container that cannot start, with secrets in its environment. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('child_process', async (original) => ({
  ...(await original<typeof import('child_process')>()),
  execFile,
}));

import '../test/setup.js';
import { getOrgsDb, initOrgsDb } from '../orgs.js';
import { composeDispatchBody } from './fix-dispatch.js';
import type { StepLogSnapshot } from './finalize-log-store.js';
import { startJobContainer } from './job-container.js';
import { createLocalRunnerBackend } from './runner-backend-local.js';
import { createRemoteRunnerBackend } from './runner-backend-remote.js';
import { realDockerOps, runClaimedJobWithRecovery, type AgentTransport } from './runner-agent.js';
import { getRunnerJobLogsDb } from './runner-logs-db.js';
import createRunnerRoutes from './runner-routes.js';
import { runStepsSequence, type SpawnStepFn, type StepRunnerDeps } from './step-runner.js';

const SECRETS = {
  GH_TOKEN: 'fake-gh-token-0001',
  EXPO_TOKEN: 'fake-expo-token-0002',
  SIGNING_KEY: '-----BEGIN KEY-----\nfakekeyline0003\n-----END KEY-----',
};
const VALUES = ['fake-gh-token-0001', 'fake-expo-token-0002', 'fakekeyline0003'];
const expectClean = (what: unknown): void => {
  const text = typeof what === 'string' ? what : JSON.stringify(what);
  for (const value of VALUES) expect(text.includes(value)).toBe(false);
};
const OLD_ERROR =
  'failed to start job container finalize-r: Command failed: docker run -d --privileged ' +
  `--cgroupns=host --name finalize-r ${Object.entries(SECRETS)
    .map(([k, v]) => `-e ${k}=${v}`)
    .join(' ')} -e CUT=fake`;

const logged: unknown[][] = [];

beforeEach(() => {
  initOrgsDb();
  logged.length = 0;
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args));
  }
  // What Node does: the message is the command line and then stderr.
  execFile.mockReset().mockImplementation((file: string, args: string[], _opts, done) => {
    const stderr = `docker: Error response from daemon: no space left (${SECRETS.GH_TOKEN})\n`;
    const err = new Error(`Command failed: ${[file, ...args].join(' ')}\n${stderr}`);
    done(Object.assign(err, { code: 125, killed: false, signal: null }), '', stderr);
  });
});
afterEach(() => vi.restoreAllMocks());

const container = {
  containerName: 'finalize-r',
  image: 'img',
  worktreePath: '/tmp/wt',
  composeProjectName: 'p',
  env: { ...SECRETS, FOO: 'plain' },
};

const failure = (run: Promise<unknown>): Promise<Error> =>
  run.then(
    () => Promise.reject(new Error('it started')),
    (err: Error) => err,
  );

/** Everything the step runner hands on for a step that could not run. */
async function runStep(spawnStep: SpawnStepFn, env: NodeJS.ProcessEnv = SECRETS) {
  const run = () => vi.fn(() => ({ changes: 1 }));
  const stmt = () => ({ run: run(), get: vi.fn(() => ({ loop_round: 1 })), all: vi.fn(() => []) });
  const stmts = new Proxy({} as Record<string, ReturnType<typeof stmt>>, {
    get: (all, name: string) => (all[name] ??= stmt()),
  });
  const uploads: StepLogSnapshot[] = [];
  const broadcast = vi.fn();
  const result = await runStepsSequence(
    {
      stmts,
      broadcast,
      spawnStep,
      logStore: {
        write: async (_run: string, _step: number, snapshot: StepLogSnapshot) => {
          uploads.push(snapshot);
          return { storage_kind: 'local', storage_bucket: null, storage_region: null };
        },
        read: async () => null,
      },
    } as unknown as StepRunnerDeps,
    {
      runId: 'r',
      sessionId: 's',
      worktreePath: '/tmp/wt',
      steps: [{ name: 'test', run: 'npm test' }],
      timeoutMinutes: 5,
      env,
    },
  );
  await vi.waitFor(() => expect(uploads).toHaveLength(1));
  return { result, uploads, sent: broadcast.mock.calls };
}

const fixMessage = (result: Awaited<ReturnType<typeof runStep>>['result']): string =>
  composeDispatchBody({ failedStep: { ...result.failedStep!, phase: 'tasks' } });

describe('on this machine', () => {
  it('the error has the container, the exit code and what Docker said, and no variable', async () => {
    const err = await failure(startJobContainer(container));
    expect(err.message).toBe(
      'failed to start job container finalize-r: docker exited with code 125: ' +
        'docker: Error response from daemon: no space left (***)',
    );
    expectClean(err.stack!);
  });

  it('gives docker the values in its environment, not on its command line', async () => {
    await failure(startJobContainer(container));
    const [, args, opts] = execFile.mock.calls[0]!;
    expectClean(args);
    expect(args[args.indexOf('GH_TOKEN') - 1]).toBe('-e');
    expect(opts.env).toMatchObject(SECRETS);
  });

  it('the runner backend passes on nothing more', async () => {
    const backend = createLocalRunnerBackend({ materialize: async () => undefined as never });
    const err = await failure(
      backend.acquire({
        ...{ orgId: 'o', projectId: 'p', runId: 'secret-run', jobId: 'test', matrixKey: '' },
        ...{ image: 'img', worktreePath: '/tmp/wt', composeProjectName: 'p', env: SECRETS },
      } as never),
    );
    expect(err.message).toContain('docker exited with code 125');
    expectClean(err.message);
    expectClean(logged);
  });
});

describe('on a remote runner', () => {
  it('the agent reports and logs the failure without variables', async () => {
    const reported: string[] = [];
    const transport = {
      reportError: async (_job: string, detail: string) => void reported.push(detail),
    } as unknown as AgentTransport;
    await runClaimedJobWithRecovery(transport, 'j', () =>
      realDockerOps().startContainer(
        { runId: 'r', jobId: 'test', matrixKey: '', image: 'img', env: SECRETS } as never,
        '/tmp/wt',
      ),
    );
    expect(reported[0]).toContain('docker exited with code 125');
    expect(logged.length).toBeGreaterThan(0);
    expectClean([reported, logged]);
  });

  it('the Hub masks what an agent of an earlier release sends', async () => {
    process.env.FINALIZE_RUNNER_FLEET_TOKEN = 'fleet';
    process.env.FINALIZE_RUNNER_TOKEN_SECRET = 'signing';
    try {
      const app = express();
      app.use(express.json());
      app.use(createRunnerRoutes({ claimWaitMs: 200, pollWaitMs: 50 }));
      const post = (path: string, body: object, token = '') =>
        request(app)
          .post(`/api/runners/${path}`)
          .set('Authorization', `Bearer ${token}`)
          .send(body);
      const { token } = (await post('register', { fleetToken: 'fleet', orgScope: 'shared' })).body;
      const acquiring = createRemoteRunnerBackend({ acquireTimeoutMs: 5_000 }).acquire({
        ...{ orgId: 'o', projectId: 'p', runId: 'r2', jobId: 'test', matrixKey: '' },
        ...{ image: 'img', worktreePath: '/tmp/wt', composeProjectName: 'p', env: SECRETS },
      } as never);
      const { jobId } = (await post('claim', {}, token)).body;
      const lease = await acquiring;

      // Without the variables in the step's environment only the Hub's masking is left.
      const step = runStep(lease.spawnStep, {});
      const frame = { seq: 0, stepIndex: 1, stream: 'stderr', data: `${SECRETS.GH_TOKEN}\n` };
      expect((await post(`jobs/${jobId}/logs`, { frames: [frame] }, token)).status).toBe(204);
      expect((await post(`jobs/${jobId}/error`, { detail: OLD_ERROR }, token)).status).toBe(204);

      const { result, uploads, sent } = await step;
      expect(result.infraErrorDetail).toContain('failed to start job container finalize-r');
      expectClean([result, uploads, sent, fixMessage(result), logged]);
      expectClean(getOrgsDb().prepare('SELECT detail FROM runner_jobs').all());
      const spool = getRunnerJobLogsDb().prepare('SELECT data FROM runner_job_logs').all();
      expect(spool).toHaveLength(1);
      expectClean(spool);
    } finally {
      delete process.env.FINALIZE_RUNNER_FLEET_TOKEN;
      delete process.env.FINALIZE_RUNNER_TOKEN_SECRET;
    }
  });
});

describe('step runner, whatever the error says', () => {
  it('masks step output, the fix message and the logs', async () => {
    const { result, uploads, sent } = await runStep(() => {
      throw new Error(`${OLD_ERROR}\nretry with ${SECRETS.EXPO_TOKEN}`);
    });
    expect(uploads[0]!.lines[0]!.text).toContain('[spawn-error] failed to start job container');
    const message = fixMessage(result);
    expect(message).toContain('failed to start job container finalize-r');
    expectClean([result, uploads, sent, message, logged]);
  });
});
