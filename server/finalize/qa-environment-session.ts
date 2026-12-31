/**
 * One QA agent testing one isolated environment: boot it, launch the QA run,
 * wait for both, and stop both. Shared by the Finalize QA stage (`qa-phase.ts`)
 * and the readiness check (`qa-readiness.ts`), so there is one way to clean up.
 *
 * The caller keeps a `HeldQaResources` for as long as it works, and calls
 * `closeHeldQaRun` and `stopHeldEnvironments` in one `finally`.
 */
import { currentDbHandle, withDbHandle, type DbHandle } from '../db.js';
import { previewBrowserSessionId } from '../preview/preview-react.js';
import type { waitForQaRun } from '../qa-environment-runs.js';
import type { launchQaRun, QaRunLaunchDeps } from '../qa-run-launch.js';
import { maybeArchiveQaRunSession } from '../qa-run-session-archive.js';
import { cancelQaRun, QaStatusError } from '../qa-status.js';
import { closeSessionBrowsers } from '../session-archive-resources.js';
import type { QaPlanRow, QaRunRow, RouteDeps } from '../types.js';
import { resolveQaEnvironmentLimits } from './qa-environment-slots.js';
import type {
  QaEnvironment,
  QaEnvironmentService,
  QaEnvironmentStartInput,
} from './qa-environment.js';
import type { QaStop } from './qa-verdict-policy.js';

const MINUTE_MS = 60_000;

/** Recording an environment, and starting the QA agent: both take seconds. */
export const QA_START_LIMIT_MS = 10 * MINUTE_MS;
/** How far past its own limit an environment may be before the wait gives up on it. */
const OVERDUE_GRACE_MS = 5 * MINUTE_MS;
const OVERDUE_CHECK_MS = 30_000;

/** QA cannot say anything about the commit. `code` is stable. */
export class CannotVerify extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * `work`, unless `signal` aborts first; then the signal's reason. `work` itself
 * is left to finish, so it must be something the caller's teardown also stops.
 */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * What `start` returns, given up on when it takes longer than `ms`. `start`
 * gets a signal that also aborts then, for work that can stop itself.
 */
export async function within<T>(
  start: (signal: AbortSignal) => Promise<T>,
  ms: number,
  signal: AbortSignal,
  what: string,
): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(
    () => limit.abort(new CannotVerify('timeout', `${what} took too long.`)),
    ms,
  );
  try {
    const stop = AbortSignal.any([signal, limit.signal]);
    return await unlessAborted(start(stop), stop);
  } finally {
    clearTimeout(timer);
  }
}

/** What was started and must be stopped, by id. */
export interface HeldQaResources {
  environments: QaEnvironmentService | null;
  environmentIds: string[];
  /** The QA run that still needs closing. */
  openQaRunId: string | null;
}

/** Start an environment and wait until it is `ready`, `failed`, `lost` or `stopped`. */
export async function bootQaEnvironment(
  environments: QaEnvironmentService,
  input: Omit<QaEnvironmentStartInput, 'signal'>,
  held: HeldQaResources,
  signal: AbortSignal,
): Promise<QaEnvironment> {
  const { id } = await within(
    () => environments.start({ ...input, signal }),
    QA_START_LIMIT_MS,
    signal,
    'Starting the QA environment',
  );
  held.environmentIds.push(id);
  // The service ends an environment at its deadline. This is for a wait
  // that would not notice, such as a runner call that never returns.
  const overdue = new AbortController();
  const timer = setInterval(() => {
    const env = environments.get(id);
    const until =
      env && env.waitingReason !== null
        ? env.createdAt + resolveQaEnvironmentLimits().waitMs
        : (env?.deadlineAt ?? 0);
    if (Date.now() > until + OVERDUE_GRACE_MS) {
      overdue.abort(
        new CannotVerify('timeout', 'The QA environment was not ready before its deadline.'),
      );
    }
  }, OVERDUE_CHECK_MS);
  timer.unref?.();
  try {
    const stop = AbortSignal.any([signal, overdue.signal]);
    return await unlessAborted(environments.waitUntilSettled(id, { signal: stop }), stop);
  } finally {
    clearInterval(timer);
  }
}

/** The environment as the runner reports it now. */
export async function refreshQaEnvironment(
  environments: QaEnvironmentService,
  env: QaEnvironment,
  signal: AbortSignal,
): Promise<QaEnvironment> {
  const now = await within(
    () => environments.status(env.id),
    QA_START_LIMIT_MS,
    signal,
    'Reading the state of the QA environment',
  );
  return now ?? env;
}

export interface QaRunSeams {
  launch: typeof launchQaRun;
  waitForRun: typeof waitForQaRun;
}

/**
 * Launch one QA run and wait for it. Ends early with `signal`; the run is
 * then still open and `closeHeldQaRun` ends it.
 */
export async function runHeldQaRun(args: {
  org: DbHandle;
  deps: QaRunLaunchDeps;
  use: QaRunSeams;
  plan: QaPlanRow;
  opts: Omit<Parameters<typeof launchQaRun>[2], 'onRunCreated'>;
  held: HeldQaResources;
  signal: AbortSignal;
  onCreated?: (run: QaRunRow) => void;
  onStarted?: () => void;
}): Promise<{ qaRunId: string | null; stop: QaStop | null }> {
  const { org, deps, use, plan, opts, held, signal } = args;
  // A chat turn runs in the active organization, so it could not find the
  // plan or the environment after a switch.
  if (currentDbHandle().db !== org.db) {
    const reason = 'The active organization changed before QA could start.';
    return { qaRunId: null, stop: { code: 'org_changed', reason } };
  }
  const interrupted: QaStop = { code: 'interrupted', reason: 'QA was interrupted.' };
  let abandoned = false;
  let launched: Awaited<ReturnType<typeof launchQaRun>>;
  try {
    launched = await within(
      () =>
        use.launch(deps, plan, {
          ...opts,
          onRunCreated: (created) => {
            // Nobody would end a run that appears after the caller gave up.
            if (abandoned) return void withDbHandle(org, () => cancelQaRun(created.id));
            held.openQaRunId = created.id;
            args.onCreated?.(created);
          },
        }),
      QA_START_LIMIT_MS,
      signal,
      'Starting the QA agent',
    );
  } catch (err) {
    abandoned = true;
    if (signal.aborted) return { qaRunId: null, stop: interrupted };
    const reason = errorText(err);
    if (err instanceof QaStatusError) {
      return { qaRunId: null, stop: { code: 'launch_refused', reason } };
    }
    if (err instanceof CannotVerify) return { qaRunId: null, stop: { code: err.code, reason } };
    throw err;
  }
  if (!launched.ok) {
    return { qaRunId: null, stop: { code: launched.code, reason: launched.error } };
  }
  args.onStarted?.();
  const qaRunId = launched.run.id;
  try {
    const { run: ended } = await unlessAborted(use.waitForRun(qaRunId, { signal }), signal);
    const cancelled = ended.status === 'cancelled';
    if (cancelled) {
      return { qaRunId, stop: { code: 'run_cancelled', reason: 'The QA run was cancelled.' } };
    }
    const fault = ended.agent_error;
    return { qaRunId, stop: fault ? { code: 'qa_agent_failed', reason: fault } : null };
  } catch (err) {
    if (!signal.aborted) throw err;
    return { qaRunId, stop: interrupted };
  }
}

/** End the QA run if it still goes, stop its agent, archive it and close its browser. */
export function closeHeldQaRun(args: {
  org: DbHandle;
  deps: Pick<RouteDeps, 'broadcast' | 'handleCancel'>;
  projectId: string;
  held: HeldQaResources;
  closeBrowser: (registryId: string) => Promise<unknown>;
}): void {
  const { org, deps, held, closeBrowser } = args;
  const qaRunId = held.openQaRunId;
  if (!qaRunId) return;
  held.openQaRunId = null;
  const attempt = (what: string, fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      console.error(`[qa] ${what} of QA run ${qaRunId} failed:`, err);
    }
  };
  let sessionId: string | null = null;
  attempt('cancel', () => {
    const row = org.stmts.getQaRun.get(qaRunId);
    sessionId = row?.session_id ?? null;
    if (row?.status !== 'queued' && row?.status !== 'running') return;
    withDbHandle(org, () => cancelQaRun(qaRunId));
    deps.broadcast({
      type: 'qa_update',
      projectId: args.projectId,
      planId: row.plan_id,
      action: 'run_cancelled',
      runId: qaRunId,
    });
  });
  if (!sessionId) return;
  const id: string = sessionId;
  attempt('stopping the agent', () => deps.handleCancel?.(id));
  attempt('archiving the session', () =>
    maybeArchiveQaRunSession({ stmts: org.stmts, broadcast: deps.broadcast }, { sessionId: id }),
  );
  attempt('closing the browser', () => {
    void closeSessionBrowsers(id, closeBrowser);
    void Promise.resolve(closeBrowser(previewBrowserSessionId(id))).catch(() => {});
  });
}

/** Requests the teardown; the environment service confirms and retries it. */
export function stopHeldEnvironments(
  held: HeldQaResources,
  reason: 'cancelled' | 'qa_finished',
): void {
  const failed = (id: string) => (err: unknown) =>
    console.error(`[qa] stopping environment ${id} failed:`, err);
  for (const id of held.environmentIds) {
    try {
      void held.environments?.stop(id, reason).catch(failed(id));
    } catch (err) {
      failed(id)(err);
    }
  }
}
