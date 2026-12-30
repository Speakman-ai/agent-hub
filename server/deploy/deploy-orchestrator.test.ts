/**
 * Phase 3 orchestrator.
 *
 * Exercised against the shared test DB (test/setup.ts) with a FAKE RunnerBackend
 * — no real CLI/container is ever spawned (the global guard would throw). The
 * fake lease's spawnStep drives an EventEmitter-backed child so the streaming /
 * exit-code logic runs end-to-end.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter, Readable } from 'stream';
import { getDb, getStmts } from '../db.js';
import { wipeTables } from '../test/destructive-db.js';
import {
  getDeploymentEnvironment,
  listDeploymentReleaseItems,
  listDeploymentSteps,
  listDeploymentApprovals,
  createDeployment,
  addDeploymentStep,
  ensureDeploymentEnvironment,
  ensureDeploymentReleaseItem,
  acquireEnvironmentLock,
  setDeploymentReleaseItemInclusion,
  updateDeploymentStatus,
  updateDeploymentStepStatus,
  setDeploymentStepGithubRun,
} from './deployment-store.js';
import { parseDeployConfig } from './deploy-config.js';
import { compileGithubWorkflowRun, GITHUB_RUN_MARKER } from './github-workflow-step.js';
import {
  approveDeployment,
  cancelDeployment,
  recoverInFlightDeployments,
  triggerDeployment,
  EnvironmentBusyError,
  type DeploymentApprovalError,
  type DeployOrchestratorDeps,
} from './deploy-orchestrator.js';
import type { SpawnedStep, SpawnStepFn } from '../finalize/step-runner.js';
import type { RunnerJobLossProbe } from '../finalize/runner-queue.js';
import { AGENT_SHUTDOWN_DETAIL } from '../finalize/runner-agent.js';
import type { JobClaimSpec, RunnerBackend, RunnerLease } from '../finalize/runner-backend.js';
import {
  convertSupportTicketToCard,
  createSupportTicket,
  getSupportTicket,
  unlinkSupportTicketFromCard,
} from '../support-tickets-store.js';
import { addReleaseDigestRecipient } from '../release-notification-settings.js';
import { listReleaseNotificationOutboxByDeployment } from '../release-notification-outbox.js';
import { replaceEnvironmentSecrets } from './deployment-env-secrets-store.js';
import { replacePreviewSecrets } from '../preview/preview-secrets-store.js';

const PROJECT = 'proj-deploy-orch';
const OTHER_PROJECT = 'proj-deploy-other';
const WORKTREE = '/tmp/deploy-orch-fake';

let prevAcquireBackoff: string | undefined;
beforeEach(() => {
  // Zero the deploy runner-acquire retry backoff so tests that exercise an
  // acquire FAILURE (which now auto-retries transient losses) don't sleep the
  // real 2s default between attempts and blow past the fast `waitFor` polls.
  prevAcquireBackoff = process.env.DEPLOY_ACQUIRE_BACKOFF_MS;
  process.env.DEPLOY_ACQUIRE_BACKOFF_MS = '0';
  // wipeTables refuses to run against a non-scratch (non-tmpdir) database —
  // see server/test/destructive-db.ts and the 2026-07-01 prod wipe incident.
  wipeTables(getDb(), [
    'release_notification_outbox',
    'deployment_release_items',
    'deployment_approvals',
    'deployment_steps',
    'deployments',
    'deployment_environments',
    'deployment_env_secrets',
    'worktree_preview_secrets',
    'finalize_runs',
    'release_digest_recipients',
    'release_notification_settings',
    'support_tickets',
    'kanban_cards',
    'kanban_columns',
    'kanban_boards',
  ]);
});

afterEach(() => {
  if (prevAcquireBackoff === undefined) delete process.env.DEPLOY_ACQUIRE_BACKOFF_MS;
  else process.env.DEPLOY_ACQUIRE_BACKOFF_MS = prevAcquireBackoff;
});

const CONFIG = parseDeployConfig(`
version: 1
environments:
  dev:
    steps:
      - name: build
        run: ./build.sh
      - name: ship
        run: ./ship.sh
  prod:
    approval: true
    steps:
      - run: ./deploy-prod.sh
`);

const HOST_CONFIG = parseDeployConfig(`
version: 1
environments:
  dev:
    runs-on: host
    steps:
      - name: build
        run: ./build.sh
      - name: ship
        run: ./ship.sh
`);

const RELEASE_CONFIG = parseDeployConfig(`
version: 1
environments:
  production:
    steps:
      - run: ./deploy-prod.sh
`);

const REVIEW_RELEASE_CONFIG = parseDeployConfig(`
version: 1
environments:
  production:
    approval: true
    steps:
      - run: ./deploy-prod.sh
`);

const GITHUB_WORKFLOW_CONFIG = parseDeployConfig(`
version: 1
environments:
  production:
    steps:
      - name: trigger-release
        github_workflow:
          workflow: release-all.yml
          ref: main
          inputs:
            bump: patch
`);

/** A scripted fake child: per-step exit codes + optional output, in call order. */
interface StepScript {
  exitCode: number;
  stdout?: string;
  /** Never emit close — used to exercise the timeout path. */
  hang?: boolean;
  /**
   * Emit `error` instead of `close` — how a runner-agent that died under the
   * step surfaces (`RunnerJobChannel.fail()` → `RemoteSpawnedStep.fail()`).
   */
  error?: string;
  /** Queue-row loss evidence, exposed the way the remote backend wires it. */
  probe?: Partial<RunnerJobLossProbe>;
  dispatched?: boolean;
}

interface FakeBackend {
  backend: RunnerBackend;
  acquireCalls: JobClaimSpec[];
  released: number;
  spawnArgs: Array<{ run: string; cwd: string; env: NodeJS.ProcessEnv | undefined }>;
  killed: NodeJS.Signals[];
}

function makeFakeBackend(
  scripts: StepScript[],
  opts: {
    acquireDelay?: Promise<void>;
    /** Throw from `acquire` on this 1-based call index and every one after it. */
    failAcquireFrom?: number;
  } = {},
): FakeBackend {
  const acquireCalls: JobClaimSpec[] = [];
  const spawnArgs: Array<{ run: string; cwd: string; env: NodeJS.ProcessEnv | undefined }> = [];
  const killed: NodeJS.Signals[] = [];
  let released = 0;
  let stepIdx = 0;

  const lease: RunnerLease = {
    spawnStep({ step, cwd, env }) {
      const script = scripts[stepIdx++] ?? { exitCode: 0 };
      spawnArgs.push({ run: step.run, cwd, env });
      const stdout = new Readable({ read() {} });
      const stderr = new Readable({ read() {} });
      const emitter = new EventEmitter();
      const child: SpawnedStep = {
        stdout,
        stderr,
        on(event: 'close' | 'exit' | 'error', listener: (arg: never) => void) {
          emitter.on(event, listener as never);
          return child;
        },
        kill(signal?: NodeJS.Signals) {
          killed.push(signal ?? 'SIGTERM');
          // A killed (timed-out) child closes with null exit.
          setImmediate(() => emitter.emit('close', null));
          return true;
        },
      };
      if (script.dispatched !== undefined) {
        child.wasDispatched = () => script.dispatched!;
      }
      if (script.probe) {
        const evidence = script.probe;
        child.probeRunnerLoss = () => ({
          state: 'running',
          lost: false,
          leaseExpired: false,
          spotInterrupted: false,
          heartbeatAt: null,
          detail: null,
          ...evidence,
        });
      }
      // Drive output + close asynchronously so the consumer wires listeners first.
      setImmediate(() => {
        if (script.stdout) stdout.push(script.stdout);
        if (script.error) emitter.emit('error', new Error(script.error));
        else if (!script.hang) emitter.emit('close', script.exitCode);
      });
      return child;
    },
    async release() {
      released++;
    },
  };

  const backend: RunnerBackend = {
    kind: 'fake',
    async acquire(spec) {
      acquireCalls.push(spec);
      if (opts.acquireDelay) await opts.acquireDelay;
      if (opts.failAcquireFrom && acquireCalls.length >= opts.failAcquireFrom) {
        throw new Error('no runner-agent claimed job within 1000ms');
      }
      return lease;
    },
  };

  return {
    backend,
    acquireCalls,
    get released() {
      return released;
    },
    spawnArgs,
    killed,
  };
}

interface FakeHostSpawner {
  spawnStep: SpawnStepFn;
  spawnArgs: Array<{ run: string; cwd: string; env: NodeJS.ProcessEnv | undefined }>;
}

/**
 * In-process host spawner for `runs-on: host` deploys — the injectable
 * {@link DeployOrchestratorDeps.hostSpawnStep}. Drives the same EventEmitter-
 * backed fake child as the fake lease so the streaming / exit-code logic runs
 * end-to-end WITHOUT spawning a real `bash` (which the global guard forbids).
 */
function makeHostSpawner(scripts: StepScript[]): FakeHostSpawner {
  const spawnArgs: FakeHostSpawner['spawnArgs'] = [];
  let stepIdx = 0;
  const spawnStep: SpawnStepFn = ({ step, cwd, env }) => {
    const script = scripts[stepIdx++] ?? { exitCode: 0 };
    spawnArgs.push({ run: step.run, cwd, env });
    const stdout = new Readable({ read() {} });
    const stderr = new Readable({ read() {} });
    const emitter = new EventEmitter();
    const child: SpawnedStep = {
      stdout,
      stderr,
      on(event: 'close' | 'exit' | 'error', listener: (arg: never) => void) {
        emitter.on(event, listener as never);
        return child;
      },
      kill() {
        setImmediate(() => emitter.emit('close', null));
        return true;
      },
    };
    setImmediate(() => {
      if (script.stdout) stdout.push(script.stdout);
      if (script.error) emitter.emit('error', new Error(script.error));
      else if (!script.hang) emitter.emit('close', script.exitCode);
    });
    return child;
  };
  return { spawnStep, spawnArgs };
}

function makeDeps(
  backend: RunnerBackend,
  broadcast = vi.fn(),
  collectReleaseRangeLinks?: DeployOrchestratorDeps['collectReleaseRangeLinks'],
): DeployOrchestratorDeps {
  return {
    broadcast,
    runnerBackend: backend,
    env: { PATH: '/usr/bin' },
    // Default to the legacy single-ref behavior so tests never shell out to a
    // real `git` against the fake WORKTREE path. Tests that exercise the
    // commit-range resolver inject their own stub.
    collectReleaseRangeLinks:
      collectReleaseRangeLinks ?? (async ({ currentRef }) => ({ refs: [currentRef], prUrls: [] })),
  };
}

function makeGithubWorkflowDeps(backend: RunnerBackend): DeployOrchestratorDeps {
  return {
    ...makeDeps(backend),
    resolveProjectGithubRepo: () => 'owner/repo',
  };
}

function createLinkedCard(
  projectId: string,
  supportTicketId: string,
  opts: { prUrl?: string; sessionId?: string } = {},
): string {
  const stmts = getStmts();
  const boardId = `board-${randomUUID()}`;
  const columnId = `col-${randomUUID()}`;
  const cardId = `card-${randomUUID()}`;
  stmts.createKanbanBoard.run(boardId, projectId, 'Board', 'TST');
  stmts.createKanbanColumn.run(columnId, boardId, 'Done', 0, '#10B981');
  stmts.createKanbanCard.run(
    cardId,
    columnId,
    boardId,
    'Linked fix',
    '',
    'medium',
    null,
    null,
    opts.sessionId ?? null,
    null,
    'test',
    null,
    0,
  );
  stmts.linkKanbanCardSupportTicket.run(supportTicketId, supportTicketId, cardId);
  if (opts.prUrl) stmts.setCardPrUrl.run(opts.prUrl, cardId);
  return cardId;
}

function seedPushedFinalizeRun(input: {
  projectId: string;
  cardId: string;
  sessionId?: string | null;
  branch?: string;
  headSha: string;
  validatedHeadSha?: string | null;
  prUrl?: string | null;
}): string {
  const id = `run-${randomUUID()}`;
  getStmts().insertFinalizeRun.run(
    id,
    input.cardId,
    input.sessionId ?? null,
    input.projectId,
    input.branch ?? 'feature/test',
    input.headSha,
    `idem-${id}`,
    'ready_to_push',
    null,
    'ui_button',
    '/tmp/worktree',
    'user-1',
    'Agent Hub Dev',
    'dev@example.com',
    null,
    Date.now(),
    'full',
  );
  if (input.validatedHeadSha) {
    getDb()
      .prepare('UPDATE finalize_runs SET validated_head_sha = ? WHERE id = ?')
      .run(input.validatedHeadSha, id);
  }
  if (input.prUrl) getStmts().updateFinalizeRunPrUrl.run(input.prUrl, id);
  getStmts().markFinalizeRunPushed.run(id);
  return id;
}

function seedInterruptedWorkflowDeployment(input: {
  run: string;
  githubWorkflow?: { workflow: string; ref: string; pollIntervalSeconds?: number };
  githubRunId?: string | null;
}): { deploymentId: string; stepId: string } {
  ensureDeploymentEnvironment(PROJECT, 'dev');
  const deployment = createDeployment({
    projectId: PROJECT,
    environment: 'dev',
    ref: 'sha-recover',
    status: 'running',
    meta: {
      agentHubDeploymentPlan: {
        version: 1,
        worktreePath: WORKTREE,
        cleanupWorktreeOnTerminal: false,
        environment: {
          name: 'dev',
          approval: false,
          runsOn: 'ubuntu-24.04',
          timeoutMinutes: 60,
          steps: [
            {
              name: 'Release',
              run: input.run,
              ...(input.githubWorkflow ? { githubWorkflow: input.githubWorkflow } : {}),
            },
          ],
        },
      },
    },
  });
  expect(acquireEnvironmentLock(PROJECT, 'dev', deployment.id)).toBe(true);
  const step = addDeploymentStep({
    deploymentId: deployment.id,
    name: 'Release',
    stepOrder: 1,
  });
  updateDeploymentStatus(deployment.id, 'running');
  updateDeploymentStepStatus(step.id, 'running');
  if (input.githubRunId) setDeploymentStepGithubRun(step.id, { runId: input.githubRunId });
  return { deploymentId: deployment.id, stepId: step.id };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('timed out waiting for condition');
}

describe('triggerDeployment — happy path', () => {
  it('runs steps in order, marks success, records live ref, releases lock', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const broadcast = vi.fn();
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-abc',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend, broadcast),
    );

    expect(dep.status).toBe('success');
    expect(dep.started_at).toBeTruthy();
    expect(dep.completed_at).toBeTruthy();

    const steps = listDeploymentSteps(dep.id);
    expect(steps.map((s) => s.status)).toEqual(['success', 'success']);

    // Steps ran in declared order in the worktree.
    expect(fb.spawnArgs.map((s) => s.run)).toEqual(['./build.sh', './ship.sh']);
    expect(fb.spawnArgs.every((s) => s.cwd === WORKTREE)).toBe(true);

    // Live ref recorded; lock released (idle).
    const env = getDeploymentEnvironment(PROJECT, 'dev')!;
    expect(env.current_ref).toBe('sha-abc');
    expect(env.current_deployment_id).toBe(dep.id);
    expect(env.active_deployment_id).toBeNull();

    // Lease torn down; live progress broadcast.
    expect(fb.released).toBe(1);
    expect(
      broadcast.mock.calls.some(([m]) => (m as { type: string }).type === 'deployment_update'),
    ).toBe(true);
  });

  it('does not restore missing checkouts during normal deployment execution', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const prepareRecoveryCheckout = vi.fn(async () => ({
      worktreePath: '/tmp/recovered-normal-deploy-worktree',
      cleanupWorktreeOnTerminal: true,
    }));
    const missingWorktree = `/tmp/missing-normal-deploy-${randomUUID()}`;

    await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-normal',
        worktreePath: missingWorktree,
        config: CONFIG,
      },
      {
        ...makeDeps(fb.backend),
        prepareRecoveryCheckout,
      },
    );

    expect(prepareRecoveryCheckout).not.toHaveBeenCalled();
    expect(fb.acquireCalls[0].worktreePath).toBe(missingWorktree);
    expect(fb.spawnArgs.every((arg) => arg.cwd === missingWorktree)).toBe(true);
  });

  it('forces the unconstrained resource profile on the lease', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    await triggerDeployment(
      { projectId: PROJECT, environment: 'dev', ref: 'r1', worktreePath: WORKTREE, config: CONFIG },
      makeDeps(fb.backend),
    );
    expect(fb.acquireCalls).toHaveLength(1);
    expect(fb.acquireCalls[0].resourceProfile).toBe('unconstrained');
    expect(fb.acquireCalls[0].runId).toBeTruthy();
  });

  it('queues a Linux deploy on the on-demand runner class when that pool exists', async () => {
    const saved = {
      cluster: process.env.FINALIZE_FLEET_ECS_CLUSTER,
      service: process.env.FINALIZE_FLEET_ONDEMAND_ECS_SERVICE,
      explicit: process.env.FINALIZE_DEPLOY_RUNNER_CLASS,
    };
    delete process.env.FINALIZE_DEPLOY_RUNNER_CLASS;
    try {
      delete process.env.FINALIZE_FLEET_ONDEMAND_ECS_SERVICE;
      const spot = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
      await triggerDeployment(
        {
          projectId: PROJECT,
          environment: 'dev',
          ref: 'r1',
          worktreePath: WORKTREE,
          config: CONFIG,
        },
        makeDeps(spot.backend),
      );
      expect(spot.acquireCalls[0].runnerClass).toBe('default');

      process.env.FINALIZE_FLEET_ECS_CLUSTER = 'hub-finalize-runner';
      process.env.FINALIZE_FLEET_ONDEMAND_ECS_SERVICE = 'hub-finalize-runner-agent-ondemand';
      const od = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
      await triggerDeployment(
        {
          projectId: PROJECT,
          environment: 'dev',
          ref: 'r2',
          worktreePath: WORKTREE,
          config: CONFIG,
        },
        makeDeps(od.backend),
      );
      expect(od.acquireCalls[0].runnerClass).toBe('ondemand');
    } finally {
      for (const [k, v] of [
        ['FINALIZE_FLEET_ECS_CLUSTER', saved.cluster],
        ['FINALIZE_FLEET_ONDEMAND_ECS_SERVICE', saved.service],
        ['FINALIZE_DEPLOY_RUNNER_CLASS', saved.explicit],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('starts from a minimal allowlisted env — never the Hub process.env', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    // Source env carries an allowlisted var AND Hub-only secrets that must NOT
    // reach deploy commands.
    await triggerDeployment(
      { projectId: PROJECT, environment: 'dev', ref: 'r', worktreePath: WORKTREE, config: CONFIG },
      {
        broadcast: vi.fn(),
        runnerBackend: fb.backend,
        env: {
          PATH: '/usr/bin',
          AWS_SECRET_ACCESS_KEY: 'hub-infra-cred',
          STRIPE_API_KEY: 'sk_live_leak',
          OPENAI_API_KEY: 'sk-leak',
        },
      },
    );

    const spec = fb.acquireCalls[0];
    expect(spec.minimalEnv).toBe(true);
    // Allowlisted basics pass through…
    expect(spec.env?.PATH).toBe('/usr/bin');
    // …Hub-only credentials do NOT.
    expect(spec.env?.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(spec.env?.STRIPE_API_KEY).toBeUndefined();
    expect(spec.env?.OPENAI_API_KEY).toBeUndefined();
    // The same minimal env reaches the step spawn (no Hub creds at exec time).
    expect(fb.spawnArgs[0].env?.STRIPE_API_KEY).toBeUndefined();
    expect(fb.spawnArgs[0].env?.PATH).toBe('/usr/bin');
  });

  it('survives a throwing broadcast — state + lock stay authoritative', async () => {
    // A flaky WebSocket fanout must NOT reject the deploy path or strand the lock.
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const broadcast = vi.fn(() => {
      throw new Error('ws fanout exploded');
    });
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-ok',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      { broadcast, runnerBackend: fb.backend, env: { PATH: '/usr/bin' } },
    );

    // Deploy still ran to a terminal success despite every broadcast throwing.
    expect(dep.status).toBe('success');
    expect(listDeploymentSteps(dep.id).map((s) => s.status)).toEqual(['success', 'success']);
    // Live ref recorded; env lock released (not stranded by the broadcast failure).
    const env = getDeploymentEnvironment(PROJECT, 'dev')!;
    expect(env.current_ref).toBe('sha-ok');
    expect(env.active_deployment_id).toBeNull();
    expect(broadcast).toHaveBeenCalled(); // it WAS called (and threw), but was swallowed
  });
});

describe('triggerDeployment — runs-on: host (native, no container/runner)', () => {
  it('runs steps in-process on the host, never acquiring a runner', async () => {
    const host = makeHostSpawner([{ exitCode: 0 }, { exitCode: 0 }]);
    // A fake backend whose acquire MUST NOT be called on the host path.
    const fb = makeFakeBackend([]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-host',
        worktreePath: WORKTREE,
        config: HOST_CONFIG,
      },
      { ...makeDeps(fb.backend), hostSpawnStep: host.spawnStep },
    );

    expect(dep.status).toBe('success');
    // No runner was ever leased or torn down.
    expect(fb.acquireCalls).toHaveLength(0);
    expect(fb.released).toBe(0);
    // Steps ran in declared order, in the Hub-local worktree, via the host spawner.
    expect(host.spawnArgs.map((s) => s.run)).toEqual(['./build.sh', './ship.sh']);
    expect(host.spawnArgs.every((s) => s.cwd === WORKTREE)).toBe(true);
    // Live ref recorded; env lock released.
    const env = getDeploymentEnvironment(PROJECT, 'dev')!;
    expect(env.current_ref).toBe('sha-host');
    expect(env.active_deployment_id).toBeNull();
  });

  it('runs host steps from the minimal allowlisted env — never the Hub process.env', async () => {
    const host = makeHostSpawner([{ exitCode: 0 }, { exitCode: 0 }]);
    const fb = makeFakeBackend([]);
    await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'r',
        worktreePath: WORKTREE,
        config: HOST_CONFIG,
      },
      {
        broadcast: vi.fn(),
        runnerBackend: fb.backend,
        hostSpawnStep: host.spawnStep,
        env: { PATH: '/usr/bin', AWS_SECRET_ACCESS_KEY: 'hub-infra-cred' },
      },
    );
    // Allowlisted basics reach the step; Hub-only credentials do not.
    expect(host.spawnArgs[0].env?.PATH).toBe('/usr/bin');
    expect(host.spawnArgs[0].env?.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it('fails a step on the host path and skips the rest (fail-fast)', async () => {
    const host = makeHostSpawner([{ exitCode: 1, stdout: 'boom' }]);
    const fb = makeFakeBackend([]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'r',
        worktreePath: WORKTREE,
        config: HOST_CONFIG,
      },
      { ...makeDeps(fb.backend), hostSpawnStep: host.spawnStep },
    );
    expect(dep.status).toBe('error');
    expect(listDeploymentSteps(dep.id).map((s) => s.status)).toEqual(['error', 'skipped']);
    expect(fb.acquireCalls).toHaveLength(0);
  });

  it('still rejects a non-host null-image label with unsupported runs-on', async () => {
    const badConfig = parseDeployConfig(`
version: 1
environments:
  dev:
    runs-on: definitely-not-a-runner
    steps:
      - run: ./a.sh
`);
    const host = makeHostSpawner([]);
    const fb = makeFakeBackend([]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'r',
        worktreePath: WORKTREE,
        config: badConfig,
      },
      { ...makeDeps(fb.backend), hostSpawnStep: host.spawnStep },
    );
    expect(dep.status).toBe('error');
    expect(dep.error).toContain('unsupported runs-on');
    // Neither the runner nor the host spawner ran.
    expect(fb.acquireCalls).toHaveLength(0);
    expect(host.spawnArgs).toHaveLength(0);
  });
});

const MACOS_CONFIG = parseDeployConfig(`
version: 1
environments:
  hexnode:
    runs-on: macos-latest
    steps:
      - name: build
        run: ./scripts/deploy-ios.sh
`);

describe('triggerDeployment — runs-on: macos-* (native macOS runner)', () => {
  const trigger = (deps: DeployOrchestratorDeps) =>
    triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'hexnode',
        ref: 'sha-ios',
        worktreePath: WORKTREE,
        config: MACOS_CONFIG,
      },
      deps,
    );

  it('dispatches to a remote fleet that advertises darwin, with the macOS runs-on label', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const backend: RunnerBackend = {
      ...fb.backend,
      kind: 'remote',
      nativeHostPlatforms: ['linux', 'darwin'],
      runsNativeJobsRemotely: true,
    };
    const host = makeHostSpawner([]);
    const dep = await trigger({
      ...makeDeps(backend),
      hostSpawnStep: host.spawnStep,
      orgId: 'org-mac',
    });

    expect(dep.status).toBe('success');
    expect(fb.acquireCalls).toHaveLength(1);
    expect(fb.acquireCalls[0].runsOn).toBe('macos-latest');
    expect(fb.acquireCalls[0].image).toBe('');
    expect(fb.acquireCalls[0].orgId).toBe('org-mac');
    expect(fb.spawnArgs.map((s) => s.run)).toEqual(['./scripts/deploy-ios.sh']);
    expect(host.spawnArgs).toHaveLength(0);
  });

  it('runs in-process on a local backend whose host is darwin', async () => {
    const fb = makeFakeBackend([]);
    const backend: RunnerBackend = {
      ...fb.backend,
      kind: 'local',
      nativeHostPlatforms: ['darwin'],
    };
    const host = makeHostSpawner([{ exitCode: 0 }]);
    const dep = await trigger({ ...makeDeps(backend), hostSpawnStep: host.spawnStep });

    expect(dep.status).toBe('success');
    expect(fb.acquireCalls).toHaveLength(0);
    expect(host.spawnArgs.map((s) => s.run)).toEqual(['./scripts/deploy-ios.sh']);
  });

  it('fails fast with a macOS-runner reason when the backend has no darwin host', async () => {
    const fb = makeFakeBackend([]);
    const backend: RunnerBackend = { ...fb.backend, kind: 'local', nativeHostPlatforms: ['linux'] };
    const host = makeHostSpawner([]);
    const dep = await trigger({ ...makeDeps(backend), hostSpawnStep: host.spawnStep });

    expect(dep.status).toBe('error');
    expect(dep.error).toContain('requires a macOS runner');
    expect(dep.error).not.toContain('unsupported runs-on');
    expect(fb.acquireCalls).toHaveLength(0);
    expect(host.spawnArgs).toHaveLength(0);
    expect(getDeploymentEnvironment(PROJECT, 'hexnode')!.active_deployment_id).toBeNull();
  });
});

describe('triggerDeployment — runner acquire retry (transient fleet loss)', () => {
  const LOST_BEFORE_ATTACH =
    'runner-agent lost before attach for job production (abc): runner agent lost — ' +
    'lease expired with no heartbeat (agent crashed, was killed, or lost contact with the Hub)';

  // The global beforeEach zeroes DEPLOY_ACQUIRE_BACKOFF_MS so these acquire-
  // failure tests don't sleep the real 2s default between retries.

  /** Wrap a fake backend so its acquire throws `failFirst` transient losses first. */
  function withTransientAcquireFailures(fb: FakeBackend, failFirst: number): RunnerBackend {
    let acquireN = 0;
    return {
      kind: 'fake',
      async acquire(spec) {
        acquireN++;
        if (acquireN <= failFirst) throw new Error(LOST_BEFORE_ATTACH);
        return fb.backend.acquire(spec);
      },
    };
  }

  it('recovers a deploy when a transient loss precedes a successful acquire', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const backend = withTransientAcquireFailures(fb, 1); // lost once, then attaches
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-retry',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(backend),
    );

    // The retry attached and the pipeline ran to success.
    expect(dep.status).toBe('success');
    expect(listDeploymentSteps(dep.id).map((s) => s.status)).toEqual(['success', 'success']);
    // Live ref recorded; env lock released.
    const env = getDeploymentEnvironment(PROJECT, 'dev')!;
    expect(env.current_ref).toBe('sha-retry');
    expect(env.active_deployment_id).toBeNull();
  });

  it('terminalizes after exhausting attempts on a persistent loss, releasing the lock', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const backend = withTransientAcquireFailures(fb, 99); // never attaches
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-doomed',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(backend),
    );

    // Deployment errored with the surfaced acquire failure…
    expect(dep.status).toBe('error');
    expect(dep.error).toContain('failed to start deploy runner');
    expect(dep.error).toContain('lost before attach');
    // …the first unstarted step carries the error…
    expect(listDeploymentSteps(dep.id)[0]).toMatchObject({ status: 'error' });
    // …and the env lock is released (not stranded), so the env can deploy again.
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
    expect(acquireEnvironmentLock(PROJECT, 'dev', 'next-deploy')).toBe(true);
  });

  it('does NOT retry a deterministic worktree-bundle failure', async () => {
    let acquireN = 0;
    const backend: RunnerBackend = {
      kind: 'fake',
      async acquire() {
        acquireN++;
        throw new Error('fatal: Refusing to create empty bundle');
      },
    };
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-bundle',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(backend),
    );

    expect(dep.status).toBe('error');
    expect(dep.error).toContain('Refusing to create empty bundle');
    expect(acquireN).toBe(1); // fell through immediately, no retry
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
  });

  it('preserves the cancelled terminal (not error) when cancelled during acquire retry', async () => {
    // A transient loss on the first acquire, then the deployment is cancelled
    // before the retry. `acquireRunnerWithRetry` throws (its pre-attempt guard),
    // the orchestrator's catch calls `fail()` — which must KEEP the `cancelled`
    // status rather than overwriting it with the generic acquire `error`.
    let deps: DeployOrchestratorDeps;
    let acquireN = 0;
    const backend: RunnerBackend = {
      kind: 'fake',
      async acquire(spec) {
        acquireN++;
        // Cancel the in-flight deployment mid-acquire (spec.runId === deploymentId),
        // then fail transiently so the loop would otherwise retry.
        cancelDeployment({ deploymentId: spec.runId }, deps);
        throw new Error(LOST_BEFORE_ATTACH);
      },
    };
    deps = makeDeps(backend);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-cancel',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      deps,
    );

    // Cancelled state preserved — NOT converted to `error`.
    expect(dep.status).toBe('cancelled');
    expect(dep.error).not.toContain('failed to start deploy runner');
    // The guard stopped the retry before a second acquire.
    expect(acquireN).toBe(1);
    // Env lock still released, so the environment is free to deploy again.
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
    expect(acquireEnvironmentLock(PROJECT, 'dev', 'after-cancel')).toBe(true);
  });
});

describe('triggerDeployment — mid-run runner loss (agent crashes under a step)', () => {
  const LOSS_MESSAGE =
    'runner agent lost — lease expired with no heartbeat (agent crashed, was killed, or lost contact with the Hub)';

  it('resumes the interrupted step on a fresh runner and completes the deploy', async () => {
    // Step 1 dies with the runner mid-flight, then succeeds on the replacement.
    const fb = makeFakeBackend([
      { exitCode: -1, error: LOSS_MESSAGE, probe: { state: 'lost', lost: true } },
      { exitCode: 0 },
      { exitCode: 0 },
    ]);

    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-loss',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('success');
    // A replacement runner was leased, and the dead one was torn down.
    expect(fb.acquireCalls.length).toBe(2);
    expect(fb.released).toBe(2);
    // The interrupted step re-ran, then the deploy carried on.
    expect(fb.spawnArgs.map((s) => s.run)).toEqual(['./build.sh', './build.sh', './ship.sh']);

    const steps = listDeploymentSteps(dep.id);
    expect(steps.map((s) => s.status)).toEqual(['success', 'success']);
    // The dead runner's failure is not left behind on the recovered step.
    expect(steps[0].error).toBeNull();
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.current_ref).toBe('sha-loss');
  });

  it('does not retry a step that genuinely exited non-zero', async () => {
    const fb = makeFakeBackend([{ exitCode: 3, stdout: 'boom\n' }]);

    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-fail',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('error');
    expect(fb.acquireCalls.length).toBe(1);
    expect(fb.spawnArgs.length).toBe(1);
    expect(dep.error).toContain('exit 3');
  });

  it('gives up once the shared retry budget is spent and names the loss', async () => {
    // Every attempt loses its runner: original + the two default retries.
    const fb = makeFakeBackend(
      Array.from({ length: 4 }, () => ({
        exitCode: -1,
        error: LOSS_MESSAGE,
        probe: { state: 'lost' as const, lost: true, spotInterrupted: true },
      })),
    );

    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-loss-loop',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('error');
    // Original acquire + DEFAULT_DEPLOY_RUNNER_LOSS_RETRIES replacements.
    expect(fb.acquireCalls.length).toBe(3);
    expect(fb.spawnArgs.length).toBe(3);
    expect(dep.error).toContain('runner lost (spot_reclaimed)');

    const steps = listDeploymentSteps(dep.id);
    expect(steps[0].status).toBe('error');
    // The operator reads runner loss, not a raw spawn-error string.
    expect(steps[0].error).toContain('runner lost mid-step (spot_reclaimed)');
    expect(steps[0].error).toContain('after 2 retries on a fresh runner');
    expect(steps[0].error).not.toContain('failed to spawn');
    expect(steps[1].status).toBe('skipped');
    // Env lock released, so the environment is free to deploy again.
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
  });

  it('respects DEPLOY_RUNNER_LOSS_MAX_RETRIES=0 (retry disabled)', async () => {
    const fb = makeFakeBackend([{ exitCode: -1, error: LOSS_MESSAGE }]);
    const deps = makeDeps(fb.backend);
    deps.env = { PATH: '/usr/bin', DEPLOY_RUNNER_LOSS_MAX_RETRIES: '0' };

    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-loss-off',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      deps,
    );

    expect(dep.status).toBe('error');
    expect(fb.acquireCalls.length).toBe(1);
    expect(listDeploymentSteps(dep.id)[0].error).toContain('no retry budget remained');
  });

  it('fails the deploy when no replacement runner can be acquired', async () => {
    const fb = makeFakeBackend([{ exitCode: -1, error: LOSS_MESSAGE }], { failAcquireFrom: 2 });

    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-loss-noagent',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('error');
    expect(dep.error).toContain('runner lost, no replacement available');
    expect(listDeploymentSteps(dep.id)[0].error).toContain(
      'no replacement runner could be acquired',
    );
    // Env lock released despite the second failure.
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
  });

  it('rides out runners that hand the job back on shutdown without spending the loss budget', async () => {
    // An ECS scale-in: each draining agent claims the job and returns it on
    // SIGTERM. More hand-backs than the mid-run budget allows, then a healthy one.
    const SHUTDOWN_MESSAGE = `runner agent lost — ${AGENT_SHUTDOWN_DETAIL}`;
    const fb = makeFakeBackend([
      {
        exitCode: -1,
        error: SHUTDOWN_MESSAGE,
        dispatched: false,
        probe: { state: 'lost', lost: true, detail: AGENT_SHUTDOWN_DETAIL },
      },
      { exitCode: -1, error: SHUTDOWN_MESSAGE, dispatched: false },
      // No delivery evidence from the backend: the hand-back text alone counts.
      { exitCode: -1, error: SHUTDOWN_MESSAGE },
      { exitCode: -1, error: SHUTDOWN_MESSAGE, dispatched: false },
      { exitCode: 0 },
      { exitCode: 0 },
    ]);

    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-scale-in',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('success');
    expect(fb.acquireCalls.length).toBe(5);
    expect(listDeploymentSteps(dep.id).map((s) => s.status)).toEqual(['success', 'success']);
  });

  it('still fails a real mid-step loss once its budget is spent after hand-backs', async () => {
    const SHUTDOWN_MESSAGE = `runner agent lost — ${AGENT_SHUTDOWN_DETAIL}`;
    const fb = makeFakeBackend([
      { exitCode: -1, error: SHUTDOWN_MESSAGE, dispatched: false },
      { exitCode: -1, error: LOSS_MESSAGE, dispatched: true },
      { exitCode: -1, error: LOSS_MESSAGE, dispatched: true },
      { exitCode: -1, error: LOSS_MESSAGE, dispatched: true },
    ]);

    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-scale-in-then-crash',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('error');
    // 1 hand-back retry + 2 mid-run retries.
    expect(fb.acquireCalls.length).toBe(4);
    expect(dep.error).toContain('runner lost (agent_lost)');
  });

  it('caps hand-back retries with DEPLOY_RUNNER_UNDELIVERED_MAX_RETRIES', async () => {
    const SHUTDOWN_MESSAGE = `runner agent lost — ${AGENT_SHUTDOWN_DETAIL}`;
    const fb = makeFakeBackend(
      Array.from({ length: 5 }, () => ({
        exitCode: -1,
        error: SHUTDOWN_MESSAGE,
        dispatched: false,
      })),
    );
    const deps = makeDeps(fb.backend);
    deps.env = { PATH: '/usr/bin', DEPLOY_RUNNER_UNDELIVERED_MAX_RETRIES: '1' };

    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-scale-in-cap',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      deps,
    );

    expect(dep.status).toBe('error');
    expect(fb.acquireCalls.length).toBe(2);
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
  });

  it('retries the approved workflow when lost runners never received the command', async () => {
    const fb = makeFakeBackend([
      { exitCode: -1, error: LOSS_MESSAGE, dispatched: false },
      { exitCode: -1, error: LOSS_MESSAGE, dispatched: false },
      { exitCode: 0 },
    ]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'sha-loss',
        worktreePath: WORKTREE,
        config: GITHUB_WORKFLOW_CONFIG,
      },
      makeGithubWorkflowDeps(fb.backend),
    );
    expect(dep.status).toBe('success');
    expect(fb.acquireCalls).toHaveLength(3);
    expect(fb.spawnArgs.map((step) => step.run)).toEqual([
      fb.spawnArgs[0].run,
      fb.spawnArgs[0].run,
      fb.spawnArgs[0].run,
    ]);
    expect(fb.spawnArgs[2].run).toContain("-f 'bump=patch'");
  });

  it('keeps recovering when a replacement dies before receiving its recovery command', async () => {
    const fb = makeFakeBackend([
      {
        exitCode: -1,
        error: LOSS_MESSAGE,
        dispatched: true,
        stdout: `${GITHUB_RUN_MARKER}{"runId":"991"}\n`,
      },
      { exitCode: -1, error: LOSS_MESSAGE, dispatched: false },
      { exitCode: 0 },
    ]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'sha-loss',
        worktreePath: WORKTREE,
        config: GITHUB_WORKFLOW_CONFIG,
      },
      makeGithubWorkflowDeps(fb.backend),
    );
    expect(dep.status).toBe('success');
    for (const step of fb.spawnArgs.slice(1)) {
      expect(step.run).not.toContain('gh workflow run');
      expect(step.run).toContain("RUN_ID='991'");
    }
  });

  it('retains the runner-loss cause when recovery fails', async () => {
    const fb = makeFakeBackend([
      { exitCode: -1, error: LOSS_MESSAGE },
      { exitCode: 1, stdout: 'github_workflow recovery: no matching run\n' },
    ]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'sha-loss',
        worktreePath: WORKTREE,
        config: GITHUB_WORKFLOW_CONFIG,
      },
      makeGithubWorkflowDeps(fb.backend),
    );
    expect(dep.status).toBe('error');
    const step = listDeploymentSteps(dep.id)[0];
    expect(step.error).toContain('lease expired');
    expect(step.error).toContain('no matching run');
  });

  it('re-attaches a github_workflow step instead of dispatching it twice', async () => {
    const fb = makeFakeBackend([
      { exitCode: -1, error: LOSS_MESSAGE },
      { exitCode: 0, stdout: `${GITHUB_RUN_MARKER} {"runId":"991","conclusion":"success"}\n` },
    ]);

    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'sha-wf-loss',
        worktreePath: WORKTREE,
        config: GITHUB_WORKFLOW_CONFIG,
      },
      { ...makeDeps(fb.backend), resolveProjectGithubRepo: () => 'acme/webapp' },
    );

    expect(dep.status).toBe('success');
    expect(fb.spawnArgs.length).toBe(2);
    // First attempt dispatches; the resumed attempt watches instead, so the
    // interrupted deploy is never dispatched to GitHub a second time.
    expect(fb.spawnArgs[0].run).toContain('gh workflow run');
    expect(fb.spawnArgs[1].run).not.toContain('gh workflow run');
    expect(fb.spawnArgs[1].run).toContain('github_workflow recovery');
  });
});

describe('triggerDeployment — github_workflow step (dispatch + poll)', () => {
  const WF_CONFIG = parseDeployConfig(`
version: 1
environments:
  dev:
    steps:
      - name: Release
        github_workflow:
          workflow: release.yml
          ref: main
`);

  const marker = (payload: object): string => `${GITHUB_RUN_MARKER}${JSON.stringify(payload)}\n`;

  it('persists the dispatched run (url/id/conclusion) on a successful workflow run', async () => {
    const fb = makeFakeBackend([
      {
        exitCode: 0,
        stdout: marker({
          runId: '4242',
          url: 'https://github.com/o/r/actions/runs/4242',
          status: 'completed',
          conclusion: 'success',
        }),
      },
    ]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-wf',
        worktreePath: WORKTREE,
        config: WF_CONFIG,
      },
      makeGithubWorkflowDeps(fb.backend),
    );

    expect(dep.status).toBe('success');
    const step = listDeploymentSteps(dep.id)[0];
    expect(step.status).toBe('success');
    expect(step.github_run_id).toBe('4242');
    expect(step.github_run_url).toBe('https://github.com/o/r/actions/runs/4242');
    expect(step.github_conclusion).toBe('success');
    // No release-version marker in the output → no version stamped on the deploy.
    expect(JSON.parse(dep.meta as string).releaseVersion).toBeUndefined();

    // The compiled dispatch+poll script ran (not a plain `run`), against the
    // explicit branch/tag ref from the step config.
    expect(fb.spawnArgs[0].run).toContain('gh run watch');
    expect(fb.spawnArgs[0].run).toContain(`REF='main'`);
  });

  it('records the published release version on the deployment meta from the run output', async () => {
    const fb = makeFakeBackend([
      {
        exitCode: 0,
        stdout:
          marker({ runId: '4242', status: 'completed', conclusion: 'success' }) +
          `::agent-hub-release-version::v2.31.18\n`,
      },
    ]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'ea464fe6296bfdf78b07fb18d37e44f4b653dea4',
        worktreePath: WORKTREE,
        config: WF_CONFIG,
      },
      makeGithubWorkflowDeps(fb.backend),
    );

    expect(dep.status).toBe('success');
    const meta = JSON.parse(dep.meta as string);
    expect(meta.releaseVersion).toBe('v2.31.18');
  });

  it('fails the deploy AND records the run when the workflow concludes failure', async () => {
    const fb = makeFakeBackend([
      {
        exitCode: 1,
        stdout: marker({
          runId: '77',
          url: 'https://github.com/o/r/actions/runs/77',
          status: 'completed',
          conclusion: 'failure',
        }),
      },
    ]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-wf-fail',
        worktreePath: WORKTREE,
        config: WF_CONFIG,
      },
      makeGithubWorkflowDeps(fb.backend),
    );

    expect(dep.status).toBe('error');
    const step = listDeploymentSteps(dep.id)[0];
    expect(step.status).toBe('error');
    // Run linkage is still surfaced on the failed step.
    expect(step.github_run_id).toBe('77');
    expect(step.github_run_url).toBe('https://github.com/o/r/actions/runs/77');
    expect(step.github_conclusion).toBe('failure');
  });
});

describe('triggerDeployment — github_workflow step error reporting', () => {
  const marker = (payload: object): string => `${GITHUB_RUN_MARKER}${JSON.stringify(payload)}\n`;
  const config = parseDeployConfig(`
version: 1
environments:
  production:
    timeout_minutes: 30
    steps:
      - name: trigger-release-all
        github_workflow:
          workflow: release-all.yml
          ref: main
`);
  const RUN_URL = 'https://github.com/o/r/actions/runs/49902668469';
  const JOB_URL = `${RUN_URL}/job/153795303831`;
  const BUDGET_MS = 30 * 60_000;
  // First read sets the deadline; later reads leave 20ms so the hung step times out.
  const nearlyExpired = (): (() => number) => {
    let calls = 0;
    return () => (calls++ === 0 ? 0 : BUDGET_MS - 20);
  };

  it('keeps the timeout and adds the failed workflow run and job links', async () => {
    const fb = makeFakeBackend([
      {
        exitCode: 0,
        hang: true,
        stdout: marker({
          runId: '49902668469',
          url: RUN_URL,
          status: 'completed',
          conclusion: 'failure',
          failedJobs: [
            {
              name: 'ECR push and prod sandbox / Build + push image',
              url: JOB_URL,
              conclusion: 'failure',
            },
          ],
        }),
      },
    ]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'sha-release',
        worktreePath: WORKTREE,
        config,
      },
      { ...makeGithubWorkflowDeps(fb.backend), now: nearlyExpired() },
    );

    expect(dep.status).toBe('error');
    expect(dep.error).toBe(
      `timed out after 30m on step "trigger-release-all"; ` +
        `GitHub workflow run 49902668469 concluded failure (${RUN_URL}); ` +
        `failed job "ECR push and prod sandbox / Build + push image": ${JOB_URL}`,
    );
    const step = listDeploymentSteps(dep.id)[0];
    expect(step.error).toContain('step timed out (deployment 30m budget)');
    expect(step.error).toContain(JOB_URL);
    expect(step.github_conclusion).toBe('failure');
  });

  it('names a job that failed while the watch was still blocked', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'deploy-watch-timeout-'));
    const run = (conclusion: string, failedJobs: object[]) =>
      JSON.stringify({ runId: '77', url: RUN_URL, status: 'in_progress', conclusion, failedJobs });
    // The first view is the marker printed before the watch; the job fails after it.
    const gh = `#!/usr/bin/env bash
cd "${dir}"
case "$1 $2" in
  "workflow run") touch dispatched ;;
  "run list") if [ -f dispatched ]; then echo 77; else echo '[]'; fi ;;
  "run watch") touch watching; exec /bin/sleep 30 ;;
  "run view")
    if [ -f watching ]; then echo '${run('', [{ name: 'Build image', url: JOB_URL, conclusion: 'failure' }])}'
    else echo '${run('', [])}'; fi ;;
  *) echo '[]' ;;
esac
`;
    writeFileSync(path.join(dir, 'gh'), gh, { mode: 0o755 });
    writeFileSync(path.join(dir, 'sleep'), '#!/usr/bin/env bash\nexec /bin/sleep 0.05\n', {
      mode: 0o755,
    });
    const children: ChildProcess[] = [];
    const markers: string[] = [];
    const lease: RunnerLease = {
      spawnStep({ step }) {
        const child = spawn('bash', ['-euo', 'pipefail', '-c', step.run], {
          cwd: dir,
          env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        });
        children.push(child);
        child.stdout!.on('data', (chunk) => markers.push(String(chunk)));
        return {
          stdout: child.stdout,
          stderr: child.stderr,
          on: (event: string, listener: (...a: any[]) => void) => child.on(event, listener),
          kill: () => process.kill(-child.pid!, 'SIGKILL'),
        } as SpawnedStep;
      },
      async release() {},
    };
    let calls = 0;
    try {
      const dep = await triggerDeployment(
        {
          projectId: PROJECT,
          environment: 'production',
          ref: 'sha-release',
          worktreePath: WORKTREE,
          config,
        },
        {
          ...makeGithubWorkflowDeps({ kind: 'fake', acquire: async () => lease }),
          now: () => (calls++ === 0 ? 0 : BUDGET_MS - 3000),
        },
      );

      expect(markers.join('').split(GITHUB_RUN_MARKER)[1]).toContain('"failedJobs":[]');
      expect(dep.error).toBe(
        `timed out after 30m on step "trigger-release-all"; ` +
          `GitHub workflow run 77 had not concluded (${RUN_URL}); ` +
          `failed job "Build image": ${JOB_URL}`,
      );
      expect(listDeploymentSteps(dep.id)[0].error).toContain(JOB_URL);
    } finally {
      for (const child of children) {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it('reports a bare timeout when no workflow run was resolved', async () => {
    const fb = makeFakeBackend([{ exitCode: 0, hang: true, stdout: 'Dispatching workflow ...\n' }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'sha-release',
        worktreePath: WORKTREE,
        config,
      },
      { ...makeGithubWorkflowDeps(fb.backend), now: nearlyExpired() },
    );

    expect(dep.status).toBe('error');
    expect(dep.error).toBe('timed out after 30m on step "trigger-release-all"');
  });

  it('names the failed job on a non-zero exit as well', async () => {
    // Enough trailing output to push the marker out of the retained step tail.
    const afterMarker = Array.from({ length: 80 }, (_, i) => `post-run log ${i}\n`).join('');
    const fb = makeFakeBackend([
      {
        exitCode: 1,
        stdout:
          marker({
            runId: '77',
            url: 'https://github.com/o/r/actions/runs/77',
            conclusion: 'failure',
            failedJobs: [{ name: 'Build', url: 'https://github.com/o/r/actions/runs/77/job/1' }],
          }) + afterMarker,
      },
    ]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'sha-release',
        worktreePath: WORKTREE,
        config,
      },
      makeGithubWorkflowDeps(fb.backend),
    );

    expect(dep.error).toBe(
      'step "trigger-release-all" failed (exit 1); GitHub workflow run 77 concluded failure ' +
        '(https://github.com/o/r/actions/runs/77); failed job "Build": https://github.com/o/r/actions/runs/77/job/1',
    );
    const step = listDeploymentSteps(dep.id)[0];
    expect(step.error).not.toContain(GITHUB_RUN_MARKER);
    expect(step.error!.split('\n')[0]).toBe(
      'exited 1; GitHub workflow run 77 concluded failure (https://github.com/o/r/actions/runs/77); ' +
        'failed job "Build": https://github.com/o/r/actions/runs/77/job/1',
    );
  });
});

describe('recoverInFlightDeployments', () => {
  const marker = (payload: object): string => `${GITHUB_RUN_MARKER}${JSON.stringify(payload)}\n`;

  it('resumes an interrupted github_workflow step from its persisted run id', async () => {
    const { deploymentId } = seedInterruptedWorkflowDeployment({
      run: compileGithubWorkflowRun({ workflow: 'release.yml', ref: 'main' }),
      githubWorkflow: { workflow: 'release.yml', ref: 'main' },
      githubRunId: '4242',
    });
    const fb = makeFakeBackend([
      {
        exitCode: 0,
        stdout: marker({
          runId: '4242',
          url: 'https://github.com/o/r/actions/runs/4242',
          status: 'completed',
          conclusion: 'success',
        }),
      },
    ]);

    const recovered = recoverInFlightDeployments(makeGithubWorkflowDeps(fb.backend));
    expect(recovered.map((deployment) => deployment.id)).toEqual([deploymentId]);
    await waitFor(() => listDeploymentSteps(deploymentId)[0].status === 'success');

    expect(fb.spawnArgs[0].run).toContain(`RUN_ID='4242'`);
    expect(fb.spawnArgs[0].run).toContain('gh run watch "${RUN_ID}"');
    expect(fb.spawnArgs[0].run).not.toContain('gh workflow run');
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
    expect(listDeploymentSteps(deploymentId)[0]).toMatchObject({
      status: 'success',
      github_run_id: '4242',
      github_run_url: 'https://github.com/o/r/actions/runs/4242',
      github_conclusion: 'success',
    });
  });

  it('restores a missing recovery checkout before reattaching to a GitHub workflow run', async () => {
    const { deploymentId } = seedInterruptedWorkflowDeployment({
      run: compileGithubWorkflowRun({ workflow: 'release.yml', ref: 'main' }),
      githubWorkflow: { workflow: 'release.yml', ref: 'main' },
      githubRunId: '5151',
    });
    const fb = makeFakeBackend([
      {
        exitCode: 0,
        stdout: marker({
          runId: '5151',
          url: 'https://github.com/o/r/actions/runs/5151',
          status: 'completed',
          conclusion: 'success',
        }),
      },
    ]);
    const prepareRecoveryCheckout = vi.fn(async () => ({
      worktreePath: '/tmp/recovered-deploy-worktree',
      cleanupWorktreeOnTerminal: false,
    }));

    recoverInFlightDeployments({
      ...makeGithubWorkflowDeps(fb.backend),
      prepareRecoveryCheckout,
    });
    await waitFor(() => listDeploymentSteps(deploymentId)[0].status === 'success');

    expect(prepareRecoveryCheckout).toHaveBeenCalledWith({
      projectId: PROJECT,
      ref: 'sha-recover',
    });
    expect(fb.spawnArgs[0]).toMatchObject({
      cwd: '/tmp/recovered-deploy-worktree',
    });
    expect(fb.spawnArgs[0].run).toContain(`RUN_ID='5151'`);
  });

  it('marks a previously running step errored when recovery cannot start a runner', async () => {
    const { deploymentId } = seedInterruptedWorkflowDeployment({
      run: compileGithubWorkflowRun({ workflow: 'release.yml', ref: 'main' }),
      githubWorkflow: { workflow: 'release.yml', ref: 'main' },
      githubRunId: '6161',
    });
    const backend: RunnerBackend = {
      kind: 'fake',
      async acquire() {
        throw new Error('checkout vanished');
      },
    };

    recoverInFlightDeployments(makeGithubWorkflowDeps(backend));
    await waitFor(() => listDeploymentSteps(deploymentId)[0].status === 'error');

    expect(listDeploymentSteps(deploymentId)[0]).toMatchObject({
      status: 'error',
      error: expect.stringContaining('checkout vanished'),
    });
  });

  it('rediscovers legacy interrupted github_workflow steps without dispatching again', async () => {
    const { deploymentId } = seedInterruptedWorkflowDeployment({
      run: compileGithubWorkflowRun({ workflow: 'release-all.yml', ref: 'main' }),
    });
    const fb = makeFakeBackend([
      {
        exitCode: 0,
        stdout: marker({
          runId: '777',
          url: 'https://github.com/o/r/actions/runs/777',
          status: 'completed',
          conclusion: 'success',
        }),
      },
    ]);

    recoverInFlightDeployments(makeGithubWorkflowDeps(fb.backend));
    await waitFor(() => listDeploymentSteps(deploymentId)[0].status === 'success');

    expect(fb.spawnArgs[0].run).toContain(`WORKFLOW='release-all.yml'`);
    expect(fb.spawnArgs[0].run).toContain(`REF='main'`);
    expect(fb.spawnArgs[0].run).toContain('gh run list --workflow "${WORKFLOW}"');
    expect(fb.spawnArgs[0].run).not.toContain('gh workflow run');
    expect(listDeploymentSteps(deploymentId)[0].github_run_id).toBe('777');
  });
});

describe('triggerDeployment — GitHub auth of the triggering user', () => {
  it('injects the initiating user GitHub token into the deploy step env', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const resolveGithubToken = vi.fn(async () => 'ghu_user_token');
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-gh',
        worktreePath: WORKTREE,
        config: CONFIG,
        triggeredBy: 'user-42',
      },
      {
        broadcast: vi.fn(),
        runnerBackend: fb.backend,
        env: { PATH: '/usr/bin' },
        resolveGithubToken,
      },
    );

    expect(dep.status).toBe('success');
    // Resolver was asked for the user who triggered the deploy.
    expect(resolveGithubToken).toHaveBeenCalledWith('user-42');
    // Token reaches both the lease spec env and the per-step spawn env so
    // `gh` / `git push` authenticate as that user inside the runner.
    const spec = fb.acquireCalls[0];
    expect(spec.env?.GH_TOKEN).toBe('ghu_user_token');
    expect(spec.env?.GITHUB_TOKEN).toBe('ghu_user_token');
    expect(fb.spawnArgs[0].env?.GH_TOKEN).toBe('ghu_user_token');
    // A process-scoped git credential helper for github.com is wired up.
    const keys = Object.keys(spec.env ?? {}).filter((k) => k.startsWith('GIT_CONFIG_KEY_'));
    const helperWired = keys.some((k) => spec.env?.[k] === 'credential.https://github.com.helper');
    expect(helperWired).toBe(true);
  });

  it('injects no GitHub token for a system/push-driven deploy (no triggeredBy)', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const resolveGithubToken = vi.fn(async () => 'ghu_should_not_be_used');
    await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-sys',
        worktreePath: WORKTREE,
        config: CONFIG,
        // no triggeredBy → system-initiated; never borrow an arbitrary identity
      },
      {
        broadcast: vi.fn(),
        runnerBackend: fb.backend,
        env: { PATH: '/usr/bin' },
        resolveGithubToken,
      },
    );

    expect(resolveGithubToken).not.toHaveBeenCalled();
    expect(fb.acquireCalls[0].env?.GH_TOKEN).toBeUndefined();
    expect(fb.spawnArgs[0].env?.GH_TOKEN).toBeUndefined();
  });

  it('swallows a resolver failure — deploy still runs without a token', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const resolveGithubToken = vi.fn(async () => {
      throw new Error('orgs.db unreachable');
    });
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-throw',
        worktreePath: WORKTREE,
        config: CONFIG,
        triggeredBy: 'user-99',
      },
      {
        broadcast: vi.fn(),
        runnerBackend: fb.backend,
        env: { PATH: '/usr/bin' },
        resolveGithubToken,
      },
    );

    expect(dep.status).toBe('success');
    expect(resolveGithubToken).toHaveBeenCalledWith('user-99');
    expect(fb.acquireCalls[0].env?.GH_TOKEN).toBeUndefined();
  });
});

describe('runDeployment — GH_REPO injection (self-hosted-forge gh targeting)', () => {
  it('injects the project GitHub repo as GH_REPO into the deploy step env', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const resolveProjectGithubRepo = vi.fn(() => 'Speakman-ai/agent-hub');
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-ghrepo',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      {
        broadcast: vi.fn(),
        runnerBackend: fb.backend,
        env: { PATH: '/usr/bin' },
        resolveProjectGithubRepo,
      },
    );

    expect(dep.status).toBe('success');
    expect(resolveProjectGithubRepo).toHaveBeenCalledWith(PROJECT);
    // GH_REPO reaches the lease spec env AND the per-step spawn env so `gh`
    // targets GitHub even when the checkout's `origin` is the Hub git forge.
    expect(fb.acquireCalls[0].env?.GH_REPO).toBe('Speakman-ai/agent-hub');
    expect(fb.spawnArgs[0].env?.GH_REPO).toBe('Speakman-ai/agent-hub');
  });

  it('injects no GH_REPO when the project has no configured GitHub repo', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const resolveProjectGithubRepo = vi.fn(() => null);
    await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-norepo',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      {
        broadcast: vi.fn(),
        runnerBackend: fb.backend,
        env: { PATH: '/usr/bin' },
        resolveProjectGithubRepo,
      },
    );

    expect(resolveProjectGithubRepo).toHaveBeenCalledWith(PROJECT);
    expect(fb.acquireCalls[0].env?.GH_REPO).toBeUndefined();
  });

  it('retargets github_workflow deploy steps to the configured GitHub repo', async () => {
    const fb = makeFakeBackend([
      {
        exitCode: 0,
        stdout:
          '::agent-hub-github-run::{"runId":"123","url":"https://github.com/Speakman-ai/agent-hub/actions/runs/123","status":"completed","conclusion":"success"}\n',
      },
    ]);
    const resolveProjectGithubRepo = vi.fn(() => 'Speakman-ai/agent-hub');
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'sha-release',
        worktreePath: WORKTREE,
        config: GITHUB_WORKFLOW_CONFIG,
      },
      {
        broadcast: vi.fn(),
        runnerBackend: fb.backend,
        env: { PATH: '/usr/bin' },
        resolveProjectGithubRepo,
      },
    );

    expect(dep.status).toBe('success');
    expect(fb.acquireCalls[0].env?.GH_REPO).toBe('Speakman-ai/agent-hub');
    expect(fb.spawnArgs[0].env?.GH_REPO).toBe('Speakman-ai/agent-hub');
    expect(fb.spawnArgs[0].run).toContain('gh workflow run "${WORKFLOW}" --ref "${REF}"');
  });

  it('fails github_workflow deploy steps before runner acquire when GH_REPO is missing', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'sha-release-missing-repo',
        worktreePath: WORKTREE,
        config: GITHUB_WORKFLOW_CONFIG,
      },
      {
        broadcast: vi.fn(),
        runnerBackend: fb.backend,
        env: { PATH: '/usr/bin' },
        resolveProjectGithubRepo: vi.fn(() => null),
      },
    );
    const steps = listDeploymentSteps(dep.id);

    expect(dep.status).toBe('error');
    expect(dep.error).toContain('github_workflow deploy steps require GH_REPO');
    expect(steps[0].status).toBe('error');
    expect(fb.acquireCalls).toHaveLength(0);
  });

  it('fails github_workflow deploy steps before runner acquire when GH_REPO is malformed', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'sha-release-bad-repo',
        worktreePath: WORKTREE,
        config: GITHUB_WORKFLOW_CONFIG,
      },
      {
        broadcast: vi.fn(),
        runnerBackend: fb.backend,
        env: { PATH: '/usr/bin' },
        resolveProjectGithubRepo: vi.fn(() => 'https://github.com/Speakman-ai/agent-hub'),
      },
    );

    expect(dep.status).toBe('error');
    expect(dep.error).toContain('GH_REPO in [HOST/]OWNER/REPO form');
    expect(fb.acquireCalls).toHaveLength(0);
  });

  it('injects GH_REPO for a gated environment resumed via approveDeployment', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const resolveProjectGithubRepo = vi.fn(() => 'Speakman-ai/agent-hub');
    const deps: DeployOrchestratorDeps = {
      broadcast: vi.fn(),
      runnerBackend: fb.backend,
      env: { PATH: '/usr/bin' },
      resolveProjectGithubRepo,
    };
    const gated = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'prod',
        ref: 'sha-gated',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      deps,
    );
    expect(gated.status).toBe('awaiting_approval');

    await approveDeployment(
      { deploymentId: gated.id, approverUserId: 'admin-1', approverRole: 'Admin' },
      deps,
    );

    expect(fb.acquireCalls[0].env?.GH_REPO).toBe('Speakman-ai/agent-hub');
  });
});

describe('triggerDeployment — environment-scoped secrets', () => {
  it('injects only the deploying environment secrets, overriding project secrets', async () => {
    replacePreviewSecrets(PROJECT, [
      { key: 'AWS_ACCESS_KEY_ID', value: 'project-wide-key' },
      { key: 'SHARED_FLAG', value: 'on', kind: 'plain' },
    ]);
    replaceEnvironmentSecrets(PROJECT, 'dev', [
      { key: 'AWS_ACCESS_KEY_ID', value: 'dev-deploy-key' },
      { key: 'DEV_ONLY', value: 'dev-value' },
    ]);
    replaceEnvironmentSecrets(PROJECT, 'prod', [{ key: 'PROD_ONLY', value: 'prod-value' }]);

    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-env',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('success');
    const env = fb.spawnArgs[0].env!;
    expect(env.AWS_ACCESS_KEY_ID).toBe('dev-deploy-key');
    expect(env.DEV_ONLY).toBe('dev-value');
    expect(env.SHARED_FLAG).toBe('on');
    expect(env.PROD_ONLY).toBeUndefined();
    expect(fb.acquireCalls[0].env?.DEV_ONLY).toBe('dev-value');
  });

  it('redacts secret-kind environment values from step output', async () => {
    replaceEnvironmentSecrets(PROJECT, 'dev', [
      { key: 'DEPLOY_TOKEN', value: 'tok-s3cr3t-value' },
      { key: 'REGION', value: 'us-east-1', kind: 'plain' },
    ]);
    const fb = makeFakeBackend([
      { exitCode: 2, stdout: 'using tok-s3cr3t-value in us-east-1\nfailed\n' },
    ]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-red',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('error');
    const step = listDeploymentSteps(dep.id)[0];
    expect(step.error).toContain('using *** in us-east-1');
    expect(step.error).not.toContain('tok-s3cr3t-value');
  });
});

describe('triggerDeployment — environment secret failures', () => {
  it('fails before acquiring a runner when an environment secret is corrupt', async () => {
    replacePreviewSecrets(PROJECT, [{ key: 'AWS_ACCESS_KEY_ID', value: 'project-wide-key' }]);
    replaceEnvironmentSecrets(PROJECT, 'dev', [
      { key: 'AWS_ACCESS_KEY_ID', value: 'dev-deploy-key' },
    ]);
    getDb()
      .prepare(`UPDATE deployment_env_secrets SET value_ciphertext = 'x:y:z' WHERE project_id = ?`)
      .run(PROJECT);

    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-bad',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('error');
    expect(dep.error).toContain('AWS_ACCESS_KEY_ID');
    expect(dep.error).not.toContain('project-wide-key');
    expect(fb.acquireCalls).toHaveLength(0);
    expect(fb.spawnArgs).toHaveLength(0);
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
  });

  it('redacts the shortest accepted secret value from step output', async () => {
    replaceEnvironmentSecrets(PROJECT, 'dev', [{ key: 'PIN', value: 'k9x2' }]);
    const fb = makeFakeBackend([{ exitCode: 1, stdout: 'pin=k9x2\n' }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-pin',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    const step = listDeploymentSteps(dep.id)[0];
    expect(step.error).toContain('pin=***');
    expect(step.error).not.toContain('k9x2');
  });
});

describe('triggerDeployment — failure', () => {
  it('fails fast on a non-zero step, skips the rest, marks error', async () => {
    const fb = makeFakeBackend([{ exitCode: 3, stdout: 'boom\n' }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'sha-x',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('error');
    expect(dep.error).toContain('build');
    const steps = listDeploymentSteps(dep.id);
    expect(steps[0].status).toBe('error');
    expect(steps[0].exit_code).toBe(3);
    expect(steps[0].error).toContain('boom');
    expect(steps[1].status).toBe('skipped'); // never ran

    // The second step's command never spawned.
    expect(fb.spawnArgs.map((s) => s.run)).toEqual(['./build.sh']);

    // No live ref recorded; lock released.
    const env = getDeploymentEnvironment(PROJECT, 'dev')!;
    expect(env.current_ref).toBeNull();
    expect(env.active_deployment_id).toBeNull();
    expect(fb.released).toBe(1);
  });

  it('marks error and releases the lock when the runner acquire fails', async () => {
    const broadcast = vi.fn();
    const backend: RunnerBackend = {
      kind: 'fake',
      async acquire() {
        throw new Error('no runner available');
      },
    };
    const dep = await triggerDeployment(
      { projectId: PROJECT, environment: 'dev', ref: 'r', worktreePath: WORKTREE, config: CONFIG },
      { broadcast, runnerBackend: backend, env: {} },
    );
    expect(dep.status).toBe('error');
    expect(dep.error).toContain('no runner available');
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
    // Step rows are terminalized, not left "waiting": first errored, rest skipped.
    const steps = listDeploymentSteps(dep.id);
    expect(steps[0].status).toBe('error');
    expect(steps[0].error).toContain('no runner available');
    expect(steps[1].status).toBe('skipped');
    expect(steps.every((s) => s.status !== 'pending')).toBe(true);
  });

  it('terminalizes step rows on an unsupported runs-on (no step left pending)', async () => {
    const badConfig = parseDeployConfig(`
version: 1
environments:
  dev:
    runs-on: definitely-not-a-runner
    steps:
      - run: ./a.sh
      - run: ./b.sh
`);
    const fb = makeFakeBackend([]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'r',
        worktreePath: WORKTREE,
        config: badConfig,
      },
      makeDeps(fb.backend),
    );
    expect(dep.status).toBe('error');
    expect(dep.error).toContain('unsupported runs-on');
    const steps = listDeploymentSteps(dep.id);
    expect(steps.map((s) => s.status)).toEqual(['error', 'skipped']);
    // Never reached the runner.
    expect(fb.acquireCalls).toHaveLength(0);
  });

  it('bounds retained step output for a newline-less stream (no unbounded buffer)', async () => {
    // A step that floods stdout with no newline must not retain the whole stream.
    const flood = 'x'.repeat(300_000);
    const fb = makeFakeBackend([{ exitCode: 1, stdout: flood }]);
    const dep = await triggerDeployment(
      { projectId: PROJECT, environment: 'dev', ref: 'r', worktreePath: WORKTREE, config: CONFIG },
      makeDeps(fb.backend),
    );
    expect(dep.status).toBe('error');
    const steps = listDeploymentSteps(dep.id);
    // The persisted error keeps only a bounded tail, far below the 300KB input.
    expect(steps[0].status).toBe('error');
    expect(steps[0].error!.length).toBeLessThan(100_000);
  });

  it('releases the lock when pre-lease setup throws AFTER the running transition', async () => {
    // Simulate `resolveRunnerBackend()` (or any setup step) throwing after the
    // deployment is marked `running`. A throwing getter trips inside the wrapped
    // setup region — before this was caught, the deploy would reject stuck at
    // `running` with the env lock held forever (every future deploy → 409).
    const broadcast = vi.fn();
    const deps: DeployOrchestratorDeps = {
      broadcast,
      env: {},
      get runnerBackend(): RunnerBackend {
        throw new Error('runner backend misconfigured');
      },
    };
    const dep = await triggerDeployment(
      { projectId: PROJECT, environment: 'dev', ref: 'r', worktreePath: WORKTREE, config: CONFIG },
      deps,
    );
    expect(dep.status).toBe('error');
    expect(dep.error).toContain('runner backend misconfigured');
    // Lock released — the env is NOT left busy.
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
  });
});

describe('triggerDeployment — concurrency lock', () => {
  it('rejects a trigger while another deploy holds the env lock', async () => {
    // Pre-seed an in-flight deploy holding the dev lock.
    ensureDeploymentEnvironment(PROJECT, 'dev');
    const inflight = createDeployment({
      projectId: PROJECT,
      environment: 'dev',
      ref: 'old',
      status: 'running',
    });
    expect(acquireEnvironmentLock(PROJECT, 'dev', inflight.id)).toBe(true);

    const fb = makeFakeBackend([{ exitCode: 0 }]);
    await expect(
      triggerDeployment(
        {
          projectId: PROJECT,
          environment: 'dev',
          ref: 'new',
          worktreePath: WORKTREE,
          config: CONFIG,
        },
        makeDeps(fb.backend),
      ),
    ).rejects.toBeInstanceOf(EnvironmentBusyError);

    // The rejected trigger never acquired a runner.
    expect(fb.acquireCalls).toHaveLength(0);
  });

  it('different environments deploy independently (lock is per-env)', async () => {
    ensureDeploymentEnvironment(PROJECT, 'dev');
    const inflight = createDeployment({
      projectId: PROJECT,
      environment: 'dev',
      ref: 'old',
      status: 'running',
    });
    acquireEnvironmentLock(PROJECT, 'dev', inflight.id);

    // prod is gated → parks awaiting_approval without running, but is NOT blocked
    // by dev's lock.
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'prod',
        ref: 'p1',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );
    expect(dep.status).toBe('awaiting_approval');
  });
});

describe('triggerDeployment — gated environment', () => {
  it('parks at awaiting_approval, holds the lock, runs no steps', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'prod',
        ref: 'p1',
        worktreePath: WORKTREE,
        config: CONFIG,
        triggeredBy: 'u1',
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('awaiting_approval');
    expect(dep.started_at).toBeNull();
    // Steps registered (pending) but none executed.
    expect(listDeploymentSteps(dep.id).map((s) => s.status)).toEqual(['pending']);
    expect(fb.acquireCalls).toHaveLength(0);
    // Lock held by this deployment — env stays serialized.
    expect(getDeploymentEnvironment(PROJECT, 'prod')!.active_deployment_id).toBe(dep.id);
  });

  it('bypasses the approval gate for a schedule trigger and runs immediately', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'prod',
        ref: 'sched-sha',
        worktreePath: WORKTREE,
        config: CONFIG,
        trigger: 'schedule',
        triggeredBy: 'system-owner',
      },
      makeDeps(fb.backend),
    );

    // Gated env (approval: true) but automated schedule runs the pipeline.
    expect(dep.status).toBe('success');
    expect(dep.started_at).toBeTruthy();
    expect(dep.completed_at).toBeTruthy();
    expect(fb.spawnArgs.map((s) => s.run)).toEqual(['./deploy-prod.sh']);
    // No approval row is written for a bypassed schedule run.
    expect(listDeploymentApprovals(dep.id)).toHaveLength(0);
    // Lock released after the successful run and the ref recorded live.
    const env = getDeploymentEnvironment(PROJECT, 'prod')!;
    expect(env.current_ref).toBe('sched-sha');
    expect(env.active_deployment_id).toBeNull();
  });

  it('bypasses the approval gate for a release-gate trigger and runs immediately', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'prod',
        ref: 'release-gate-sha',
        worktreePath: WORKTREE,
        config: CONFIG,
        trigger: 'release_gate',
        triggeredBy: 'gate-owner',
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('success');
    expect(dep.started_at).toBeTruthy();
    expect(dep.completed_at).toBeTruthy();
    expect(fb.spawnArgs.map((s) => s.run)).toEqual(['./deploy-prod.sh']);
    expect(listDeploymentApprovals(dep.id)).toHaveLength(0);
    const env = getDeploymentEnvironment(PROJECT, 'prod')!;
    expect(env.current_ref).toBe('release-gate-sha');
    expect(env.active_deployment_id).toBeNull();
  });

  it('still parks manual/push/rollback triggers at awaiting_approval', async () => {
    for (const trigger of ['manual', 'push', 'rollback'] as const) {
      const fb = makeFakeBackend([{ exitCode: 0 }]);
      const dep = await triggerDeployment(
        {
          projectId: PROJECT,
          environment: 'prod',
          ref: `ref-${trigger}`,
          worktreePath: WORKTREE,
          config: CONFIG,
          trigger,
          triggeredBy: 'u1',
        },
        makeDeps(fb.backend),
      );

      expect(dep.status).toBe('awaiting_approval');
      expect(fb.acquireCalls).toHaveLength(0);
      // Release the lock parked by this trigger before the next iteration.
      cancelDeployment({ deploymentId: dep.id }, makeDeps(fb.backend));
    }
  });

  it('records Admin/Owner approval, then resumes and runs the parked deployment', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const parked = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'prod',
        ref: 'prod-sha',
        worktreePath: WORKTREE,
        config: CONFIG,
        triggeredBy: 'admin-1',
      },
      makeDeps(fb.backend),
    );

    expect(parked.status).toBe('awaiting_approval');
    expect(fb.acquireCalls).toHaveLength(0);

    const approved = await approveDeployment(
      {
        deploymentId: parked.id,
        approverUserId: 'admin-1',
        approverRole: 'Admin',
        note: 'release approved',
      },
      makeDeps(fb.backend),
    );

    expect(approved.status).toBe('success');
    expect(approved.started_at).toBeTruthy();
    expect(approved.completed_at).toBeTruthy();
    expect(fb.spawnArgs.map((s) => s.run)).toEqual(['./deploy-prod.sh']);

    const approvals = listDeploymentApprovals(parked.id);
    expect(approvals).toHaveLength(1);
    expect(approvals[0].approver_user_id).toBe('admin-1');
    expect(approvals[0].approver_role).toBe('Admin');
    expect(approvals[0].decision).toBe('approved');
    expect(approvals[0].note).toBe('release approved');
    expect(approvals[0].created_at).toBeTruthy();

    const env = getDeploymentEnvironment(PROJECT, 'prod')!;
    expect(env.current_ref).toBe('prod-sha');
    expect(env.current_deployment_id).toBe(parked.id);
    expect(env.active_deployment_id).toBeNull();
  });

  it('allows the triggering Owner to self-approve v1 gated deploys', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const parked = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'prod',
        ref: 'prod-self',
        worktreePath: WORKTREE,
        config: CONFIG,
        triggeredBy: 'owner-1',
      },
      makeDeps(fb.backend),
    );

    const approved = await approveDeployment(
      {
        deploymentId: parked.id,
        approverUserId: 'owner-1',
        approverRole: 'Owner',
      },
      makeDeps(fb.backend),
    );

    expect(approved.status).toBe('success');
    expect(listDeploymentApprovals(parked.id)[0].approver_user_id).toBe('owner-1');
  });

  it('resumes from the trigger-time plan, not a later deploy.yaml or checkout supplied at approval', async () => {
    const triggerConfig = parseDeployConfig(`
version: 1
environments:
  prod:
    approval: true
    steps:
      - name: original
        run: ./deploy-original.sh
`);
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const parked = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'prod',
        ref: 'prod-bound',
        worktreePath: '/tmp/original-worktree',
        config: triggerConfig,
      },
      makeDeps(fb.backend),
    );

    // Simulate a changed in-memory deploy.yaml after the deploy parked. Approval
    // must use the snapshot persisted with the deployment, not this newer plan.
    triggerConfig.environments.get('prod')!.steps[0] = {
      name: 'changed',
      run: './deploy-changed.sh',
    };

    const approved = await approveDeployment(
      {
        deploymentId: parked.id,
        approverUserId: 'admin-1',
        approverRole: 'Admin',
      },
      makeDeps(fb.backend),
    );

    expect(approved.status).toBe('success');
    expect(fb.spawnArgs.map((s) => s.run)).toEqual(['./deploy-original.sh']);
    expect(fb.spawnArgs.map((s) => s.cwd)).toEqual(['/tmp/original-worktree']);
  });

  it('allows only one concurrent approval caller to claim and run a parked deployment', async () => {
    let releaseAcquire!: () => void;
    const acquireDelay = new Promise<void>((resolve) => {
      releaseAcquire = resolve;
    });
    const fb = makeFakeBackend([{ exitCode: 0 }], { acquireDelay });
    const parked = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'prod',
        ref: 'prod-race',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    const first = approveDeployment(
      {
        deploymentId: parked.id,
        approverUserId: 'admin-1',
        approverRole: 'Admin',
      },
      makeDeps(fb.backend),
    );
    await waitFor(() => fb.acquireCalls.length === 1);

    await expect(
      approveDeployment(
        {
          deploymentId: parked.id,
          approverUserId: 'admin-2',
          approverRole: 'Owner',
        },
        makeDeps(fb.backend),
      ),
    ).rejects.toMatchObject({
      name: 'DeploymentApprovalError',
      reason: 'invalid_status',
    } satisfies Partial<DeploymentApprovalError>);

    expect(listDeploymentApprovals(parked.id).map((a) => a.approver_user_id)).toEqual(['admin-1']);
    expect(fb.acquireCalls).toHaveLength(1);

    releaseAcquire();
    await expect(first).resolves.toMatchObject({ status: 'success' });
    expect(listDeploymentApprovals(parked.id).map((a) => a.approver_user_id)).toEqual(['admin-1']);
  });

  it('rejects non-admin approval without recording approval or running steps', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const parked = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'prod',
        ref: 'prod-no',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    await expect(
      approveDeployment(
        {
          deploymentId: parked.id,
          approverUserId: 'user-1',
          approverRole: 'User',
        },
        makeDeps(fb.backend),
      ),
    ).rejects.toMatchObject({
      name: 'DeploymentApprovalError',
      reason: 'forbidden',
    } satisfies Partial<DeploymentApprovalError>);

    expect(listDeploymentApprovals(parked.id)).toHaveLength(0);
    expect(fb.acquireCalls).toHaveLength(0);
    expect(listDeploymentSteps(parked.id).map((s) => s.status)).toEqual(['pending']);
    expect(getDeploymentEnvironment(PROJECT, 'prod')!.active_deployment_id).toBe(parked.id);
  });

  it('approval:false runs immediately and records no approval rows', async () => {
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const dep = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'dev-direct',
        worktreePath: WORKTREE,
        config: CONFIG,
      },
      makeDeps(fb.backend),
    );

    expect(dep.status).toBe('success');
    expect(fb.spawnArgs.map((s) => s.run)).toEqual(['./build.sh', './ship.sh']);
    expect(listDeploymentApprovals(dep.id)).toHaveLength(0);
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
  });

  it('marks included project support tickets released only after production succeeds', async () => {
    const ticket = createSupportTicket({
      projectId: PROJECT,
      body: 'please notify me',
      reporterEmail: 'direct@example.com',
    });
    const cardTicket = createSupportTicket({
      projectId: PROJECT,
      body: 'linked through card',
      reporterEmail: 'card@example.com',
    });
    const cardId = createLinkedCard(PROJECT, cardTicket.id);
    addReleaseDigestRecipient({ projectId: PROJECT, email: 'digest@example.com' });
    const otherTicket = createSupportTicket({ projectId: OTHER_PROJECT, body: 'other direct' });
    const otherCardTicket = createSupportTicket({
      projectId: OTHER_PROJECT,
      body: 'other card',
    });
    const otherCardId = createLinkedCard(OTHER_PROJECT, otherCardTicket.id);
    const devBackend = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);

    const dev = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'dev',
        ref: 'dev-sha',
        worktreePath: WORKTREE,
        config: CONFIG,
        meta: { cardIds: [cardId, otherCardId], supportTicketIds: [ticket.id, otherTicket.id] },
      },
      makeDeps(devBackend.backend),
    );
    expect(getSupportTicket(ticket.id)!.released_to_prod_at).toBeNull();
    expect(getSupportTicket(cardTicket.id)!.released_to_prod_at).toBeNull();
    expect(getSupportTicket(otherTicket.id)!.released_to_prod_at).toBeNull();
    expect(getSupportTicket(otherCardTicket.id)!.released_to_prod_at).toBeNull();
    expect(listDeploymentReleaseItems(dev.id)).toEqual([]);

    const prodBackend = makeFakeBackend([{ exitCode: 0 }]);
    const broadcast = vi.fn();
    const prod = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'prod-sha',
        worktreePath: WORKTREE,
        config: RELEASE_CONFIG,
        meta: { cardIds: [cardId, otherCardId], supportTicketIds: [ticket.id, otherTicket.id] },
      },
      makeDeps(prodBackend.backend, broadcast),
    );

    const released = getSupportTicket(ticket.id)!;
    const cardReleased = getSupportTicket(cardTicket.id)!;
    expect(prod.status).toBe('success');
    expect(released.fixed_at).toBeTruthy();
    expect(released.released_to_prod_at).toBeTruthy();
    expect(released.release_deployment_id).toBe(prod.id);
    expect(released.customer_notified_at).toBeNull();
    expect(cardReleased.release_deployment_id).toBe(prod.id);
    expect(getSupportTicket(otherTicket.id)!.released_to_prod_at).toBeNull();
    expect(getSupportTicket(otherCardTicket.id)!.released_to_prod_at).toBeNull();
    expect(
      listDeploymentReleaseItems(prod.id).map((item) => ({
        card_id: item.card_id,
        support_ticket_id: item.support_ticket_id,
      })),
    ).toEqual([{ card_id: cardId, support_ticket_id: cardTicket.id }]);
    const outboxRows = listReleaseNotificationOutboxByDeployment(prod.id);
    expect(outboxRows.map((row) => row.notification_type).sort()).toEqual([
      'release_digest',
      'ticket_release',
    ]);
    expect(outboxRows.find((row) => row.notification_type === 'ticket_release')).toMatchObject({
      recipient_email: 'card@example.com',
      support_ticket_id: cardTicket.id,
      status: 'pending',
      attempts: 0,
    });
    expect(outboxRows.find((row) => row.notification_type === 'release_digest')).toMatchObject({
      recipient_email: 'digest@example.com',
      support_ticket_id: null,
      // No digest model in this test, so the digest is held rather than sent as a raw list.
      status: 'error',
      last_error: 'digest_generation_failed',
      attempts: 0,
    });
    const releaseBroadcasts = broadcast.mock.calls
      .map(([msg]) => msg as { type?: string; ticket?: { id?: string; release_state?: string } })
      .filter((msg) => msg.type === 'support_ticket_updated');
    expect(releaseBroadcasts.map((msg) => msg.ticket?.id).sort()).toEqual(
      [ticket.id, cardTicket.id].sort(),
    );
    expect(releaseBroadcasts.every((msg) => msg.ticket?.release_state === 'released_to_prod')).toBe(
      true,
    );
  });

  it('derives release items from pushed Finalize metadata when explicit links are partial', async () => {
    const ticket = createSupportTicket({ projectId: PROJECT, body: 'fixed through finalize' });
    const cardId = createLinkedCard(PROJECT, ticket.id, {
      sessionId: 'session-finalize',
      prUrl: 'https://github.example/acme/app/pull/42',
    });
    seedPushedFinalizeRun({
      projectId: PROJECT,
      cardId,
      sessionId: 'session-finalize',
      branch: 'feature/release-candidate',
      headSha: 'prod-ref-sha',
      prUrl: 'https://github.example/acme/app/pull/42',
    });
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    try {
      const prod = await triggerDeployment(
        {
          projectId: PROJECT,
          environment: 'production',
          ref: 'prod-ref-sha',
          worktreePath: WORKTREE,
          config: RELEASE_CONFIG,
          meta: {
            cardIds: ['missing-card'],
            prUrls: ['https://github.example/acme/app/pull/42'],
          },
        },
        makeDeps(makeFakeBackend([{ exitCode: 0 }]).backend),
      );

      expect(prod.status).toBe('success');
      expect(listDeploymentReleaseItems(prod.id).map((item) => item.card_id)).toEqual([cardId]);
      expect(getSupportTicket(ticket.id)!.release_deployment_id).toBe(prod.id);
      expect(info).toHaveBeenCalledWith(expect.stringContaining('missingExplicitCards=1'));
      expect(info).toHaveBeenCalledWith(expect.stringContaining(`deployment=${prod.id}`));
    } finally {
      info.mockRestore();
    }
  });

  it('derives release items from the deploy commit range when the deployed ref is a post-merge main SHA', async () => {
    // Regression: a "deploy main" production run records `deployment.ref` = the
    // post-merge main HEAD SHA, which NEVER equals a finalize run's pre-merge
    // head SHA (and squash-merge deletes the branch). Before the range
    // resolver, the single deployed SHA matched no finalize linkage, so ZERO
    // release items were recorded — the reported "no release items" bug. The
    // range collector surfaces the in-range feature-branch SHA (merge method)
    // and the native PR URL parsed from the squash subject (squash method); both
    // must resolve their cards.
    const mergeTicket = createSupportTicket({
      projectId: PROJECT,
      body: 'shipped via merge commit',
    });
    const squashTicket = createSupportTicket({ projectId: PROJECT, body: 'shipped via squash' });
    const mergeCardId = createLinkedCard(PROJECT, mergeTicket.id, { sessionId: 'session-merge' });
    const squashCardId = createLinkedCard(PROJECT, squashTicket.id, {
      prUrl: '/projects/' + PROJECT + '/pulls/77',
    });
    seedPushedFinalizeRun({
      projectId: PROJECT,
      cardId: mergeCardId,
      sessionId: 'session-merge',
      branch: 'agent-hub/dev/session-merge',
      headSha: 'feature-tip-sha', // reachable in the range as a merge second parent
    });

    // The deployed ref is a brand-new main SHA that matches NOTHING directly.
    const rangeLinks: DeployOrchestratorDeps['collectReleaseRangeLinks'] = async ({
      previousRef,
      currentRef,
    }) => {
      expect(previousRef).toBe('main-sha-prev');
      expect(currentRef).toBe('main-sha-new');
      return {
        refs: ['main-sha-new', 'feature-tip-sha'],
        prUrls: ['/projects/' + PROJECT + '/pulls/77'],
      };
    };

    // Seed a prior production deploy so the environment has a previous ref.
    const first = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'main-sha-prev',
        worktreePath: WORKTREE,
        config: RELEASE_CONFIG,
      },
      makeDeps(makeFakeBackend([{ exitCode: 0 }]).backend),
    );
    expect(first.status).toBe('success');

    const prod = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'main-sha-new',
        worktreePath: WORKTREE,
        config: RELEASE_CONFIG,
      },
      makeDeps(makeFakeBackend([{ exitCode: 0 }]).backend, vi.fn(), rangeLinks),
    );

    expect(prod.status).toBe('success');
    expect(
      listDeploymentReleaseItems(prod.id)
        .map((item) => item.card_id)
        .sort(),
    ).toEqual([mergeCardId, squashCardId].sort());
    expect(getSupportTicket(mergeTicket.id)!.release_deployment_id).toBe(prod.id);
    expect(getSupportTicket(squashTicket.id)!.release_deployment_id).toBe(prod.id);
  });

  it('derives release items when the production deploy ref is a Finalize branch name', async () => {
    const ticket = createSupportTicket({ projectId: PROJECT, body: 'fixed from branch deploy' });
    const cardId = createLinkedCard(PROJECT, ticket.id, { sessionId: 'session-branch' });
    seedPushedFinalizeRun({
      projectId: PROJECT,
      cardId,
      sessionId: 'session-branch',
      branch: 'feature/release-candidate',
      headSha: 'branch-head-sha',
    });

    const prod = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'feature/release-candidate',
        worktreePath: WORKTREE,
        config: RELEASE_CONFIG,
      },
      makeDeps(makeFakeBackend([{ exitCode: 0 }]).backend),
    );

    expect(prod.status).toBe('success');
    expect(listDeploymentReleaseItems(prod.id).map((item) => item.card_id)).toEqual([cardId]);
    expect(getSupportTicket(ticket.id)!.release_deployment_id).toBe(prod.id);
  });

  it('uses adjusted deployment release items as the final production inclusion set', async () => {
    const includedTicket = createSupportTicket({ projectId: PROJECT, body: 'ship this' });
    const excludedTicket = createSupportTicket({ projectId: PROJECT, body: 'not this one' });
    const untouchedTicket = createSupportTicket({ projectId: PROJECT, body: 'auto-resolved card' });
    const directTicket = createSupportTicket({ projectId: PROJECT, body: 'direct ticket include' });
    const includedCardId = createLinkedCard(PROJECT, includedTicket.id);
    const excludedCardId = createLinkedCard(PROJECT, excludedTicket.id);
    const untouchedCardId = createLinkedCard(PROJECT, untouchedTicket.id);
    const fb = makeFakeBackend([{ exitCode: 0 }]);

    const parked = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'prod-sha',
        worktreePath: WORKTREE,
        config: REVIEW_RELEASE_CONFIG,
        meta: {
          cardIds: [includedCardId, excludedCardId, untouchedCardId],
          supportTicketIds: [directTicket.id, excludedTicket.id],
        },
      },
      makeDeps(fb.backend),
    );
    expect(parked.status).toBe('awaiting_approval');

    ensureDeploymentReleaseItem({ deploymentId: parked.id, cardId: includedCardId });
    setDeploymentReleaseItemInclusion({
      deploymentId: parked.id,
      cardId: excludedCardId,
      inclusionStatus: 'excluded',
      adjustedBy: 'user-1',
      note: 'internal-only change',
      meta: { source: 'test' },
    });

    const broadcast = vi.fn();
    const approved = await approveDeployment(
      {
        deploymentId: parked.id,
        approverUserId: 'user-1',
        approverRole: 'Admin',
      },
      makeDeps(fb.backend, broadcast),
    );

    expect(approved.status).toBe('success');
    expect(getSupportTicket(includedTicket.id)!.release_deployment_id).toBe(parked.id);
    expect(getSupportTicket(untouchedTicket.id)!.release_deployment_id).toBe(parked.id);
    expect(getSupportTicket(directTicket.id)!.release_deployment_id).toBe(parked.id);
    expect(getSupportTicket(excludedTicket.id)!.released_to_prod_at).toBeNull();
    expect(
      listDeploymentReleaseItems(parked.id)
        .map((item) => ({ cardId: item.card_id, inclusionStatus: item.inclusion_status }))
        .sort((a, b) => String(a.cardId).localeCompare(String(b.cardId))),
    ).toEqual(
      [
        { cardId: excludedCardId, inclusionStatus: 'excluded' },
        { cardId: includedCardId, inclusionStatus: 'included' },
        { cardId: untouchedCardId, inclusionStatus: 'included' },
      ].sort((a, b) => a.cardId.localeCompare(b.cardId)),
    );
    const releasedTicketIds = broadcast.mock.calls
      .map(([msg]) => msg as { type?: string; ticket?: { id?: string } })
      .filter((msg) => msg.type === 'support_ticket_updated')
      .map((msg) => msg.ticket?.id);
    expect(releasedTicketIds).toContain(includedTicket.id);
    expect(releasedTicketIds).toContain(untouchedTicket.id);
    expect(releasedTicketIds).toContain(directTicket.id);
    expect(releasedTicketIds).not.toContain(excludedTicket.id);
  });

  it('does not release a ticket a person moved off the card after it was recorded', async () => {
    const report = (body: string) =>
      createSupportTicket({ projectId: PROJECT, body, reporterEmail: `${body}@example.com` });
    const [moved, stays] = [report('moved'), report('stays')];
    const [movedCard, staysCard] = [
      createLinkedCard(PROJECT, moved.id),
      createLinkedCard(PROJECT, stays.id),
    ];
    const otherCard = createLinkedCard(PROJECT, report('other').id);
    convertSupportTicketToCard(moved.id, movedCard);
    convertSupportTicketToCard(stays.id, staysCard);
    const fb = makeFakeBackend([{ exitCode: 0 }]);
    const parked = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'prod-sha',
        worktreePath: WORKTREE,
        config: REVIEW_RELEASE_CONFIG,
        meta: { cardIds: [movedCard, staysCard] },
      },
      makeDeps(fb.backend),
    );
    for (const cardId of [movedCard, staysCard]) {
      ensureDeploymentReleaseItem({ deploymentId: parked.id, cardId });
    }
    unlinkSupportTicketFromCard(moved.id, movedCard);
    convertSupportTicketToCard(moved.id, otherCard);

    const approved = await approveDeployment(
      { deploymentId: parked.id, approverUserId: 'user-1', approverRole: 'Admin' },
      makeDeps(fb.backend),
    );
    expect(approved.status).toBe('success');
    expect(getSupportTicket(stays.id)!.release_deployment_id).toBe(parked.id);
    expect(getSupportTicket(moved.id)).toMatchObject({
      release_deployment_id: null,
      released_to_prod_at: null,
    });
    expect(
      listReleaseNotificationOutboxByDeployment(parked.id).map((row) => row.recipient_email),
    ).toEqual(['stays@example.com']);
  });

  it('does not release explicit support tickets linked to excluded cards', async () => {
    const excludedTicket = createSupportTicket({ projectId: PROJECT, body: 'do not ship' });
    const excludedCardId = createLinkedCard(PROJECT, excludedTicket.id);
    getDb()
      .prepare(
        `UPDATE kanban_columns
            SET name = 'In Progress'
          WHERE id = (SELECT column_id FROM kanban_cards WHERE id = ?)`,
      )
      .run(excludedCardId);
    const fb = makeFakeBackend([{ exitCode: 0 }]);

    const parked = await triggerDeployment(
      {
        projectId: PROJECT,
        environment: 'production',
        ref: 'prod-sha',
        worktreePath: WORKTREE,
        config: REVIEW_RELEASE_CONFIG,
        meta: { supportTicketIds: [excludedTicket.id] },
      },
      makeDeps(fb.backend),
    );
    expect(parked.status).toBe('awaiting_approval');

    setDeploymentReleaseItemInclusion({
      deploymentId: parked.id,
      cardId: excludedCardId,
      inclusionStatus: 'excluded',
      adjustedBy: 'user-1',
      note: 'not in this release',
      supportTicketId: null,
      meta: { source: 'test' },
    });

    const broadcast = vi.fn();
    const approved = await approveDeployment(
      {
        deploymentId: parked.id,
        approverUserId: 'user-1',
        approverRole: 'Admin',
      },
      makeDeps(fb.backend, broadcast),
    );

    expect(approved.status).toBe('success');
    expect(getSupportTicket(excludedTicket.id)!.released_to_prod_at).toBeNull();
    expect(getSupportTicket(excludedTicket.id)!.release_deployment_id).toBeNull();
    expect(
      listDeploymentReleaseItems(parked.id).find((item) => item.card_id === excludedCardId),
    ).toMatchObject({
      inclusion_status: 'excluded',
      support_ticket_id: null,
    });
    expect(
      broadcast.mock.calls.some(([msg]) => {
        const event = msg as { type?: string; ticket?: { id?: string } };
        return event.type === 'support_ticket_updated' && event.ticket?.id === excludedTicket.id;
      }),
    ).toBe(false);
  });
});

describe('triggerDeployment — unknown environment', () => {
  it('throws DeployConfigError(unknown_environment) before any DB write', async () => {
    const fb = makeFakeBackend([]);
    await expect(
      triggerDeployment(
        { projectId: PROJECT, environment: 'qa', ref: 'r', worktreePath: WORKTREE, config: CONFIG },
        makeDeps(fb.backend),
      ),
    ).rejects.toMatchObject({ reason: 'unknown_environment' });
  });
});

describe('triggerDeployment — timeout', () => {
  it('marks the deploy error and skips steps once the env budget is exhausted', async () => {
    // Advancing clock: the first call (deadline) reads 0, every later call
    // reads past the 60m budget, so the budget is already blown when the first
    // step is about to run — no real long timer, fully deterministic.
    let calls = 0;
    const now = () => (calls++ === 0 ? 0 : 61 * 60_000);
    const fb = makeFakeBackend([{ exitCode: 0 }, { exitCode: 0 }]);
    const broadcast = vi.fn();
    const dep = await triggerDeployment(
      { projectId: PROJECT, environment: 'dev', ref: 'r', worktreePath: WORKTREE, config: CONFIG },
      { broadcast, runnerBackend: fb.backend, env: {}, now },
    );

    expect(dep.status).toBe('error');
    expect(dep.error).toMatch(/timed out/i);
    // No step ever spawned (budget blown before the first one).
    expect(fb.spawnArgs).toHaveLength(0);
    const steps = listDeploymentSteps(dep.id);
    expect(steps[0].status).toBe('error');
    expect(steps[1].status).toBe('skipped');
    expect(getDeploymentEnvironment(PROJECT, 'dev')!.active_deployment_id).toBeNull();
    expect(fb.released).toBe(1);
  });
});
