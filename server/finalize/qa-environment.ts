/**
 * Boots, tracks and removes the isolated environment a Finalize QA run or a
 * readiness check tests:
 * the project's own stack at exactly one commit, in a container of its own.
 *
 * The number of live environments is limited (qa-environment-slots.ts). One over
 * the limit stays `pending` with a `waitingReason`, and has created nothing yet.
 *
 * One environment exists per (run, commit, attempt). Its row is written with a
 * hard deadline and the runner ref before anything starts, and it stays owed a
 * teardown until the runner confirms the container, volume and checkout are
 * gone (what counts as confirmation is defined in pr-environment-runner.ts).
 * Nothing is kept for debugging: the log is saved on the row first.
 *
 * Nothing here runs on its own timer. Whoever waits drives the polling, and
 * `reconcile`, called at boot and every minute, covers every row nobody waits
 * on: owners that ended, deadlines, lost runners and unconfirmed teardowns.
 */
import { randomUUID } from 'crypto';
import type { FinalizeQaEnvironmentSource } from '../../shared/utils/finalizeQa.js';
import type { Project } from '../types.js';
import type {
  EnvironmentRunnerStatus,
  EnvironmentUpstream,
  ManagedEnvironmentRunner,
} from '../preview/pr-environment-runner.js';
import { sleepUnlessAborted } from './abortable-sleep.js';
import type {
  QaEnvironment,
  QaEnvironmentOwnerGone,
  QaEnvironmentOwnerKind,
  QaEnvironmentPort,
  QaEnvironmentStopReason,
  QaEnvironmentStore,
} from './qa-environment-store.js';
import {
  QA_HUB_CONTACT_TIMEOUT_MS,
  environmentBringupLimitMs,
  isInfrastructureBringupError,
  type RunnerEnvironmentSpec,
} from './runner-environment.js';
import type { QaEnvironmentSlots } from './qa-environment-slots.js';
import { DEFAULT_RUNNER_CLASS } from './runner-images.js';

export type {
  QaEnvironment,
  QaEnvironmentPort,
  QaEnvironmentStopReason,
} from './qa-environment-store.js';

const MINUTE_MS = 60_000;

/** How long an environment may wait for a runner before it counts as lost. */
export const QA_ENVIRONMENT_QUEUE_TIMEOUT_MS = 30 * MINUTE_MS;

/** Deadline allowance for shipping the code, starting the container and finishing up. */
export const QA_ENVIRONMENT_DEADLINE_SLACK_MS = 30 * MINUTE_MS;

const CLEANUP_BACKOFF_BASE_MS = 15_000;
const CLEANUP_BACKOFF_MAX_MS = 15 * MINUTE_MS;

/** Longest a teardown waits for a start that is still in flight before it is retried later. */
const LAUNCH_SETTLE_MS = 30_000;
const TEARDOWN_TIMEOUT_MS = 10 * MINUTE_MS;

const POLL_MS = 3_000;
const LOG_PAGES_PER_READ = 100;

/** What to boot, resolved from the project's config at the commit under test. */
export interface QaEnvironmentPlan {
  spec: RunnerEnvironmentSpec;
  /** Decrypted environment for the stack. Never stored on the row. */
  env: Record<string, string>;
  /** Set when the app has more than one port to open. */
  ports?: QaEnvironmentPort[];
}

export interface QaEnvironmentPlanRequest {
  project: Project;
  sourcePath: string;
  headSha: string;
}

/**
 * Turns one kind of project config into a plan. Throws
 * {@link QaEnvironmentConfigError} when the project's config is at fault; any
 * other error counts as infrastructure.
 */
export type QaEnvironmentPlanResolver = (
  req: QaEnvironmentPlanRequest,
) => Promise<QaEnvironmentPlan>;

export class QaEnvironmentConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QaEnvironmentConfigError';
  }
}

/** The run ended (or its session was archived) before an environment was recorded. */
export class QaEnvironmentOwnerGoneError extends Error {
  constructor(readonly reason: QaEnvironmentOwnerGone) {
    super(`No QA environment was started: ${reason.replace(/_/g, ' ')}.`);
    this.name = 'QaEnvironmentOwnerGoneError';
  }
}

export interface QaEnvironmentStartInput {
  /** What `runId` is the id of. Defaults to a Finalize run. */
  ownerKind?: QaEnvironmentOwnerKind;
  runId: string;
  sessionId: string | null;
  project: Project;
  /** From `decideFinalizeQa`. */
  environment: FinalizeQaEnvironmentSource;
  /** `FinalizeSource.path`: the worktree that holds the commit. */
  sourcePath: string;
  /** Full SHA of the commit under test. */
  headSha: string;
  /** Raise to get a fresh environment for the same commit (after `lost`). */
  attempt?: number;
  /** `finalizeQa.timeoutMinutes`: how long the QA run may use the environment. */
  qaTimeoutMinutes: number;
  /** Aborting it stops the environment, also while it waits for a slot. */
  signal?: AbortSignal;
}

export interface QaEnvironmentServiceDeps {
  store: QaEnvironmentStore;
  /** The runner new environments use, or the one an existing row was started on. */
  runner: (kind?: 'local' | 'remote') => ManagedEnvironmentRunner;
  /** Plan resolver per config kind. A kind without one is refused. */
  resolvers: Partial<Record<FinalizeQaEnvironmentSource, QaEnvironmentPlanResolver>>;
  /** The org whose database `store` is. */
  orgId: string;
  slots: QaEnvironmentSlots;
  /**
   * An environment began to wait for a slot, waits for another reason, or (null)
   * stopped waiting: launched, ended, or given up.
   */
  onWait?: (env: QaEnvironment, reason: string | null) => void;
  now?: () => number;
  pollMs?: number;
  launchSettleMs?: number;
  teardownTimeoutMs?: number;
  log?: (msg: string) => void;
}

export interface QaEnvironmentService {
  /**
   * Record an environment and start it in the background, or once it gets a
   * slot (`waitingReason` says so until then). Returns the existing
   * one when (run, commit, attempt) was already started. A config that cannot
   * boot comes back as `failed`; it does not throw.
   */
  start(input: QaEnvironmentStartInput): Promise<QaEnvironment>;
  /** The row as last recorded, without asking the runner. */
  get(id: string): QaEnvironment | null;
  /** Ask the runner, record the answer and return it. Detects a `ready` stack that died. */
  status(id: string): Promise<QaEnvironment | null>;
  /**
   * Resolve once the environment is `ready`, `failed`, `lost` or `stopped`.
   * Rejects with the signal's reason on abort, which does not stop the
   * environment.
   */
  waitUntilSettled(id: string, opts?: { signal?: AbortSignal }): Promise<QaEnvironment>;
  /** Where the Hub reaches the app. Null unless it is ready right now. */
  upstream(id: string): EnvironmentUpstream | null;
  /** Saved log lines, oldest first; survives the teardown. */
  logs(id: string, opts?: { tail?: number }): string[];
  /**
   * End the environment and tear it down. Safe to repeat and safe while the
   * start is in flight. Check `cleanup` on the result: `pending` means the
   * teardown is not confirmed yet and is retried by `reconcile`.
   */
  stop(id: string, reason?: QaEnvironmentStopReason): Promise<QaEnvironment | null>;
  stopForRun(runId: string, reason?: QaEnvironmentStopReason): Promise<QaEnvironment[]>;
  stopForSession(sessionId: string): Promise<QaEnvironment[]>;
  /** Advance every environment whose cleanup is not confirmed. */
  reconcile(): Promise<void>;
}

/**
 * How long the machine running the environment lets it live, from when it takes
 * the job: every bring-up phase at its own limit, the health wait, the QA run
 * and some slack.
 */
export function qaEnvironmentMaxLifetimeMs(args: {
  spec: RunnerEnvironmentSpec;
  qaTimeoutMinutes: number;
}): number {
  return (
    environmentBringupLimitMs(args.spec) +
    args.qaTimeoutMinutes * MINUTE_MS +
    QA_ENVIRONMENT_DEADLINE_SLACK_MS
  );
}

/** The Hub's own deadline: the lifetime above after the longest wait for a runner. */
export function qaEnvironmentDeadline(args: {
  now: number;
  spec: RunnerEnvironmentSpec;
  qaTimeoutMinutes: number;
}): number {
  return args.now + QA_ENVIRONMENT_QUEUE_TIMEOUT_MS + qaEnvironmentMaxLifetimeMs(args);
}

export function cleanupBackoffMs(attempts: number): number {
  return Math.min(CLEANUP_BACKOFF_BASE_MS * 2 ** Math.min(attempts, 20), CLEANUP_BACKOFF_MAX_MS);
}

/**
 * Bring-up commands fail with the same exit code whether the app or the host
 * is at fault. These messages come from docker about the host, so a boot that
 * ends with one is not something the agent can fix.
 */
const HOST_FAULT_RE =
  /cannot connect to the docker daemon|no space left on device|toomanyrequests: /i;
const HOST_FAULT_TAIL_LINES = 40;

export function isInfrastructureBootFailure(
  st: Pick<EnvironmentRunnerStatus, 'detail' | 'infrastructure'>,
  logLines: readonly string[],
): boolean {
  if (st.infrastructure || isInfrastructureBringupError(st.detail)) return true;
  return logLines.slice(-HOST_FAULT_TAIL_LINES).some((l) => HOST_FAULT_RE.test(l));
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Resolve to `fallback` when `work` takes longer than `ms`. */
async function within<T, F>(work: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createQaEnvironmentService(deps: QaEnvironmentServiceDeps): QaEnvironmentService {
  const { store, slots } = deps;
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? POLL_MS;
  const launchSettleMs = deps.launchSettleMs ?? LAUNCH_SETTLE_MS;
  const teardownTimeoutMs = deps.teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS;
  const warn = deps.log ?? ((m: string) => console.warn(`[qa-env] ${m}`));

  /** `runner.start` calls of this process that have not returned. */
  const launches = new Map<string, { abort: AbortController; done: Promise<void> }>();
  const creating = new Map<string, Promise<QaEnvironment>>();
  /** Created by this process. The Finalize run of any other died with its Hub. */
  const own = new Set<string>();
  const teardowns = new Map<string, Promise<void>>();

  const logLines = (id: string): string[] => store.readLog(id).split('\n').slice(0, -1);

  function mustGet(id: string): QaEnvironment {
    const env = store.get(id);
    if (!env) throw new Error(`Unknown QA environment ${id}`);
    return env;
  }

  async function saveLogs(env: QaEnvironment): Promise<void> {
    try {
      const runner = deps.runner(env.runnerKind);
      for (let page = 0; page < LOG_PAGES_PER_READ; page++) {
        const from = store.logCursor(env.id);
        const { lines, cursor: to } = await runner.readLogs(env.runnerRef, from);
        if (to === from || !store.appendLog(env.id, lines, { from, to })) return;
      }
    } catch (err) {
      warn(`could not read the log of ${env.id}: ${message(err)}`);
    }
  }

  function launch(env: QaEnvironment, plan: QaEnvironmentPlan, input: QaEnvironmentStartInput) {
    const abort = new AbortController();
    const done = (async () => {
      try {
        await deps.runner(env.runnerKind).start({
          key: `qa-${env.id}`,
          ref: env.runnerRef,
          orgId: env.orgId,
          project: input.project,
          label: `qa-${env.headSha.slice(0, 12)}`,
          headSha: env.headSha,
          sourcePath: input.sourcePath,
          spec: {
            ...plan.spec,
            maxLifetimeMs: qaEnvironmentMaxLifetimeMs({
              spec: plan.spec,
              qaTimeoutMinutes: input.qaTimeoutMinutes,
            }),
            hubContactTimeoutMs: QA_HUB_CONTACT_TIMEOUT_MS,
          },
          env: plan.env,
          // Short-lived and replaceable, so Spot capacity is fine.
          runnerClass: DEFAULT_RUNNER_CLASS,
          signal: abort.signal,
        });
      } catch (err) {
        // The app has not run yet, so nothing here is its fault.
        end(env.id, 'lost', 'infrastructure_lost', `Could not start: ${message(err)}`);
      } finally {
        launches.delete(env.id);
      }
      // A stop that gave up waiting for this start left the teardown to us.
      if (store.get(env.id)?.cleanup === 'pending') void runTeardown(env.id);
    })();
    launches.set(env.id, { abort, done });
  }

  /** The reason last passed to `onWait`, per waiting environment. */
  const shownWaits = new Map<string, string>();

  function showWait(id: string, reason: string | null): void {
    if ((shownWaits.get(id) ?? null) === reason) return;
    if (reason === null) shownWaits.delete(id);
    else shownWaits.set(id, reason);
    try {
      deps.onWait?.(mustGet(id), reason);
    } catch (err) {
      warn(`could not report that ${id} waits: ${message(err)}`);
    }
  }

  /** Launch now or when a slot is free. */
  function requestSlot(
    env: QaEnvironment,
    plan: QaEnvironmentPlan,
    input: QaEnvironmentStartInput,
  ) {
    slots.request({
      id: env.id,
      orgId: env.orgId,
      projectId: env.projectId,
      wait: (reason) => {
        store.setWaiting(env.id, reason);
        showWait(env.id, reason);
      },
      admit: () => {
        const gone = store.ownerGone(env);
        if (gone) return void endWaiting(env.id, 'stopped', gone, null);
        // The slot may have come free after the wait was over.
        if (expireWait(env)) return;
        const at = now();
        const deadlineAt = qaEnvironmentDeadline({
          now: at,
          spec: plan.spec,
          qaTimeoutMinutes: input.qaTimeoutMinutes,
        });
        if (!store.markLaunched(env.id, at, deadlineAt)) return;
        showWait(env.id, null);
        launch(mustGet(env.id), plan, input);
      },
    });
  }

  /** End one that has waited too long for a slot. False while it may still wait. */
  function expireWait(env: QaEnvironment): boolean {
    const { waitMs } = slots.limits();
    if (now() - env.createdAt < waitMs) return false;
    const minutes = Math.round(waitMs / MINUTE_MS);
    const detail = `No QA environment slot was free within ${minutes} minutes.`;
    endWaiting(env.id, 'lost', 'infrastructure_lost', detail);
    return true;
  }

  /** End one that waits for a slot. False when it was launched or ended already. */
  function endWaiting(
    id: string,
    status: 'lost' | 'stopped',
    reason: QaEnvironmentStopReason,
    detail: string | null,
  ): boolean {
    slots.cancel(id);
    const ended = store.endWaiting({ id, status, reason, detail, now: now() });
    if (ended) showWait(id, null);
    return ended;
  }

  /** End a live environment and begin its teardown in the background. */
  function end(
    id: string,
    status: 'failed' | 'lost' | 'stopped',
    reason: QaEnvironmentStopReason,
    detail: string | null,
  ): void {
    if (store.end({ id, status, reason, detail, now: now() })) void runTeardown(id);
  }

  function runTeardown(id: string): Promise<void> {
    const running = teardowns.get(id);
    if (running) return running;
    const work = teardownOnce(id)
      .catch((err: unknown) => warn(`teardown of ${id} failed: ${message(err)}`))
      .finally(() => teardowns.delete(id));
    teardowns.set(id, work);
    return work;
  }

  async function teardownOnce(id: string): Promise<void> {
    const env = store.get(id);
    if (env?.cleanup !== 'pending') return;
    const retry = (why: string) =>
      store.cleanupRetry(id, why, now() + cleanupBackoffMs(env.cleanupAttempts));

    // Tearing down before the start returns could confirm "nothing there" a
    // moment before the container appears.
    const starting = launches.get(id);
    if (starting) {
      starting.abort.abort();
      if (
        !(await within(
          starting.done.then(() => true),
          launchSettleMs,
          false,
        ))
      ) {
        retry('the start is still in flight');
        return;
      }
    }

    const runner = deps.runner(env.runnerKind);
    const attempt = async () => {
      await saveLogs(env);
      if (env.readyAt !== null && env.cleanupAttempts === 0) {
        const lines = await runner.captureContainerLogs(env.runnerRef).catch(() => []);
        if (lines.length) store.appendLog(id, lines);
      }
      const result = await runner.teardown(env.runnerRef);
      // The fleet agent adds the container logs after it is told to stop.
      await saveLogs(env);
      return result;
    };
    try {
      const result = await within(attempt(), teardownTimeoutMs, {
        confirmed: false,
        detail: 'the teardown did not finish in time',
      });
      if (result.confirmed) {
        store.cleanupDone(id, now());
        slots.pump();
      } else retry(result.detail ?? 'not confirmed');
    } catch (err) {
      retry(message(err));
    }
  }

  async function refresh(id: string): Promise<void> {
    const env = store.get(id);
    // While `start` is in flight the runner does not know the ref yet and
    // would call it lost.
    if (!env || env.cleanup !== 'none' || launches.has(id)) return;
    if (env.waitingReason !== null) {
      if (!expireWait(env)) slots.pump();
      return;
    }
    let st: EnvironmentRunnerStatus;
    try {
      st = await deps.runner(env.runnerKind).status(env.runnerRef);
    } catch (err) {
      // Unknown is not lost: ask again next time.
      warn(`status of ${id} is unknown: ${message(err)}`);
      return;
    }
    await saveLogs(env);
    switch (st.state) {
      case 'pending':
        if (now() - (env.launchedAt ?? env.createdAt) > QA_ENVIRONMENT_QUEUE_TIMEOUT_MS) {
          const minutes = QA_ENVIRONMENT_QUEUE_TIMEOUT_MS / MINUTE_MS;
          end(id, 'lost', 'infrastructure_lost', `No runner was free within ${minutes} minutes.`);
        }
        return;
      case 'starting':
        store.markStarting(id);
        return;
      case 'ready':
        if (st.upstream) store.markReady(id, st.upstream, now());
        return;
      case 'failed': {
        const detail = st.detail ?? 'The environment failed to start.';
        if (isInfrastructureBootFailure(st, logLines(id))) {
          end(id, 'lost', 'infrastructure_lost', detail);
        } else {
          end(id, 'failed', 'boot_failed', detail);
        }
        return;
      }
      case 'lost':
      case 'stopped':
        // `stopped` here was not our doing, or cleanup would not be `none`.
        end(id, 'lost', 'infrastructure_lost', st.detail ?? 'The environment went away.');
        return;
    }
  }

  async function create(input: QaEnvironmentStartInput, attempt: number): Promise<QaEnvironment> {
    const existing = store.find(input.runId, input.headSha, attempt);
    if (existing) return existing;
    const resolve = deps.resolvers[input.environment];
    if (!resolve) {
      throw new Error(`Finalize QA cannot boot a "${input.environment}" environment.`);
    }
    let plan: QaEnvironmentPlan | null = null;
    let notStarted: { status: 'failed' | 'lost'; detail: string } | undefined;
    try {
      plan = await resolve({
        project: input.project,
        sourcePath: input.sourcePath,
        headSha: input.headSha,
      });
    } catch (err) {
      const status = err instanceof QaEnvironmentConfigError ? 'failed' : 'lost';
      notStarted = { status, detail: message(err) };
    }
    // Checked after the last await: a run cancelled meanwhile had no row yet
    // for its cancel to stop.
    const gone = store.ownerGone(input);
    if (gone) throw new QaEnvironmentOwnerGoneError(gone);

    const runner = deps.runner();
    const id = randomUUID();
    const createdAt = now();
    store.insert({
      id,
      ownerKind: input.ownerKind,
      runId: input.runId,
      sessionId: input.sessionId,
      projectId: input.project.id,
      orgId: deps.orgId,
      headSha: input.headSha,
      attempt,
      source: input.environment,
      runnerKind: runner.kind,
      runnerRef: runner.allocateRef(`qa-${id}`),
      ports: plan?.ports,
      createdAt,
      waitingReason: plan ? 'Waiting for a QA environment slot.' : null,
      deadlineAt: createdAt,
      notStarted,
    });
    own.add(id);
    if (plan) {
      requestSlot(mustGet(id), plan, input);
      const { signal } = input;
      const onAbort = () => void stop(id, 'cancelled');
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    }
    return mustGet(id);
  }

  async function stop(
    id: string,
    reason: QaEnvironmentStopReason = 'qa_finished',
  ): Promise<QaEnvironment | null> {
    if (!endWaiting(id, 'stopped', reason, null)) {
      store.end({ id, status: 'stopped', reason, detail: null, now: now() });
      await runTeardown(id);
    }
    return store.get(id);
  }

  async function reconcileOne(env: QaEnvironment): Promise<void> {
    if (env.cleanup === 'pending') {
      if ((env.cleanupNextAt ?? 0) <= now()) await runTeardown(env.id);
      return;
    }
    const gone = store.ownerGone(env) ?? (own.has(env.id) ? null : 'hub_restarted');
    if (gone) {
      await stop(env.id, gone);
    } else if (env.waitingReason === null && now() >= env.deadlineAt) {
      if (env.status === 'ready') {
        end(env.id, 'stopped', 'deadline', 'The environment reached its deadline.');
      } else {
        end(env.id, 'lost', 'deadline', 'The environment was not ready before its deadline.');
      }
      await runTeardown(env.id);
    } else {
      await refresh(env.id);
    }
  }

  // Calls may overlap: teardowns run once at a time per row, and every other
  // change is conditional on the row.
  async function reconcileAll(): Promise<void> {
    await Promise.all(
      store.listOwed().map((env) =>
        reconcileOne(env).catch((err: unknown) => {
          warn(`reconcile of ${env.id} failed: ${message(err)}`);
        }),
      ),
    );
    slots.pump();
  }

  return {
    start(input) {
      if (!/^[0-9a-f]{40}$/.test(input.headSha)) {
        return Promise.reject(new Error(`Not a full commit SHA: ${input.headSha}`));
      }
      const attempt = input.attempt ?? 1;
      const key = `${input.runId} ${input.headSha} ${attempt}`;
      const running = creating.get(key);
      if (running) return running;
      const work = create(input, attempt).finally(() => creating.delete(key));
      creating.set(key, work);
      return work;
    },
    get: (id) => store.get(id),
    async status(id) {
      await refresh(id);
      return store.get(id);
    },
    async waitUntilSettled(id, opts = {}) {
      const signal = opts.signal ?? new AbortController().signal;
      for (;;) {
        signal.throwIfAborted();
        await refresh(id);
        const env = mustGet(id);
        if (env.status !== 'pending' && env.status !== 'starting') return env;
        await sleepUnlessAborted(pollMs, signal);
      }
    },
    upstream(id) {
      const env = store.get(id);
      return env?.status === 'ready' ? env.upstream : null;
    },
    logs(id, opts = {}) {
      const lines = logLines(id);
      return opts.tail === undefined ? lines : lines.slice(Math.max(0, lines.length - opts.tail));
    },
    stop,
    stopForRun: async (runId, reason = 'cancelled') =>
      (await Promise.all(store.listForRun(runId).map((e) => stop(e.id, reason)))).filter(
        (e) => e !== null,
      ),
    stopForSession: async (sessionId) =>
      (
        await Promise.all(
          store.listForSession(sessionId).map((e) => stop(e.id, 'session_archived')),
        )
      ).filter((e) => e !== null),
    reconcile: reconcileAll,
  };
}
