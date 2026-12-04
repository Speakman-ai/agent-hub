/**
 * In-process bridge between the remote RunnerBackend and
 * the agent's HTTP transport, one per leased job.
 *
 * The backend pushes outbound directives (run_step / cancel / finish) and reads
 * back step output; the routes layer (the agent's polls/posts) drives the
 * inbound side. Keeping this transport-agnostic means the same channel works
 * whether the agent talks HTTP long-poll (today) or WebSocket (later).
 *
 *   backend.acquire  → createJobChannel(jobId) → await ready (agent claimed)
 *   spawnStep(step)  → channel.runStep() → RemoteSpawnedStep
 *   agent poll       → channel.nextDirective()  (long-poll; also attaches)
 *   agent log post   → channel.onLog()    → RemoteSpawnedStep.feed()
 *   agent result post→ channel.onStepResult() → RemoteSpawnedStep.exit() → close
 *   lease.release    → channel.finish() + dispose
 *
 * `ready` settles on claim (routes attach) so Hub acquire is not blocked on
 * worktree/DinD bring-up. Poll still calls attach() (idempotent) for tests /
 * backends that attach without going through /claim.
 */
import { RemoteSpawnedStep, type RemoteStepSink } from './remote-spawned-step.js';
import type { AgentBringupTimings } from './job-startup.js';

export type RunnerDirective =
  | {
      type: 'run_step';
      stepIndex: number;
      run: string;
      env: Record<string, string>;
      /**
       * Hard wall-clock cap (ms) the AGENT enforces locally on this step's
       * container exec. The Hub already computes this per step
       * (`min(remainingBudget, STEP_SPAWN_HARD_TIMEOUT_MS)`); carrying it in the
       * directive makes it the single source of truth. The agent kills the exec
       * and tears the container down when it lapses, so a hung or runaway remote
       * step can never outlive its budget — the Hub-side `kill()` only QUEUES a
       * `cancel` the busy agent can't read mid-step, so without this an unbounded
       * step pins the agent in `execStep` forever while its heartbeat keeps the
       * lease fresh (the reaper never fires). Omitted → the agent's own default
       * ceiling applies (it never runs a step unbounded).
       */
      deadlineMs?: number;
    }
  | { type: 'cancel'; stepIndex: number; signal?: string }
  | { type: 'finish' };

export class RunnerJobChannel implements RemoteStepSink {
  /**
   * Resolves when the agent attaches (claim-time, or first poll as a fallback);
   * REJECTS if the channel fails before any attach (e.g. claim never completed
   * but the row was marked lost). The acquire-phase `Promise.race` in the
   * remote backend awaits this — without the reject path a pre-attach loss would
   * keep that race pending until its timeout (≈ the whole run budget), stranding
   * the Finalize run even though the lease reaper already marked the job `lost`.
   */
  readonly ready: Promise<void>;
  private readyResolve!: () => void;
  private readyReject!: (err: Error) => void;
  private attached = false;
  /** True once `ready` has settled (resolved via attach OR rejected via fail). */
  private settled = false;
  private disposed = false;
  private failed = false;
  /** The error passed to {@link fail}, reused for steps started afterwards. */
  private failure: Error | null = null;

  private readonly outbound: RunnerDirective[] = [];
  private directiveWaiter: ((d: RunnerDirective | null) => void) | null = null;
  private readonly steps = new Map<number, RemoteSpawnedStep>();

  /** When the agent attached (claim), for the Hub-observed `bringup` phase. */
  attachedAt: number | null = null;
  /** Phase timings the agent reported for its own bring-up, if it sent them. */
  bringup: AgentBringupTimings | null = null;
  /**
   * Resolves with the time the first `run_step` reached the agent, which is
   * when the agent's bring-up finished. Resolves null if the channel fails or
   * is disposed first.
   */
  readonly firstDispatch: Promise<number | null>;
  private firstDispatchResolve!: (at: number | null) => void;

  constructor(
    readonly jobId: string,
    private readonly now: () => number = Date.now,
  ) {
    this.firstDispatch = new Promise((resolve) => {
      this.firstDispatchResolve = resolve;
    });
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // The remote backend is the normal awaiter, but a channel can fail() with no
    // one yet awaiting `ready` (e.g. reaper fires between createJobChannel and the
    // acquire race). Attach a no-op catch so that rejection never surfaces as an
    // unhandledRejection; real awaiters still observe it via their own handlers.
    this.ready.catch(() => {});
  }

  /** Called when a live agent owns the job (claim) or first polls — Hub may proceed. */
  attach(): void {
    if (this.awaitingReclaim) {
      this.awaitingReclaim = false;
      this.clearReclaimTimer();
    }
    if (!this.settled) {
      this.attached = true;
      this.settled = true;
      this.attachedAt = this.now();
      this.readyResolve();
    }
  }

  /**
   * How long a job handed back before it started may wait for another runner,
   * set by the backend from the same queue time limit acquire used. `deadlineAt`
   * caps it at the run's remaining budget. `onTimeout` marks the job lost.
   */
  reclaimWindow: {
    timeoutMs: number;
    deadlineAt: number | null;
    onTimeout: (returns: number, timeoutMs: number) => void;
  } | null = null;
  private awaitingReclaim = false;
  private reclaimTimer: ReturnType<typeof setTimeout> | null = null;
  private runStepDelivered = false;
  /** Times a runner handed this job back before it started. */
  returns = 0;

  /** True while no step has reached a runner and the channel is still open. */
  get canRequeue(): boolean {
    return !this.failed && !this.disposed && !this.runStepDelivered;
  }

  /**
   * The runner that claimed this job handed it back before running anything,
   * and the queue row is `queued` again. Steps keep waiting: their `run_step`
   * directives are still queued here and go to whichever runner claims next.
   * Writes `note` to each waiting step's log and starts the reclaim timer.
   */
  requeue(note: string): boolean {
    if (!this.canRequeue) return false;
    this.returns += 1;
    this.awaitingReclaim = true;
    for (const step of this.steps.values()) step.feed('stderr', `${note}\n`);
    const window = this.reclaimWindow;
    if (window) {
      this.clearReclaimTimer();
      const untilDeadline =
        window.deadlineAt === null ? window.timeoutMs : window.deadlineAt - this.now();
      const timeoutMs = Math.max(0, Math.min(window.timeoutMs, untilDeadline));
      const returns = this.returns;
      this.reclaimTimer = setTimeout(() => {
        this.reclaimTimer = null;
        if (this.awaitingReclaim && !this.failed && !this.disposed) {
          window.onTimeout(returns, timeoutMs);
        }
      }, timeoutMs);
      const t = this.reclaimTimer as { unref?: () => void };
      t.unref?.();
    }
    return true;
  }

  private clearReclaimTimer(): void {
    if (this.reclaimTimer) clearTimeout(this.reclaimTimer);
    this.reclaimTimer = null;
  }

  /** The agent reported how long each of its bring-up phases took. */
  onBringup(timings: AgentBringupTimings): void {
    this.bringup = timings;
  }

  get isAttached(): boolean {
    return this.attached;
  }

  // Backend → agent

  /** Queue a step for the agent and return its SpawnedStep handle. */
  runStep(
    stepIndex: number,
    run: string,
    env: Record<string, string>,
    deadlineMs?: number,
  ): RemoteSpawnedStep {
    const step = new RemoteSpawnedStep(stepIndex, this);
    let dispatched = false;
    step.wasDispatched = () => dispatched;
    this.deliveryCallbacks.set(stepIndex, () => {
      dispatched = true;
      const at = this.now();
      step.markDispatched(at);
      this.firstDispatchResolve(at);
    });
    this.steps.set(stepIndex, step);
    if (this.failed || this.disposed) {
      // Carry the original failure (e.g. the spot_reclaimed marker) so a step
      // started after the loss is classified the same as one already in flight.
      step.fail(this.failure ?? new Error('runner channel is closed'));
      return step;
    }
    this.pushDirective({
      type: 'run_step',
      stepIndex,
      run,
      env,
      ...(typeof deadlineMs === 'number' && deadlineMs > 0 ? { deadlineMs } : {}),
    });
    return step;
  }

  /** RemoteStepSink: SpawnedStep.kill() → ask the agent to cancel the step. */
  cancelStep(stepIndex: number, signal?: NodeJS.Signals): void {
    this.pushDirective({ type: 'cancel', stepIndex, signal });
  }

  /**
   * Stop Finalize: emit a `cancel` directive for every in-flight step. Must be
   * called BEFORE {@link fail} / {@link dispose} on the run-cancel path: `fail`
   * settles the steps and flips their `settled` guard, and the step-runner's own
   * kill→`cancelStep` path (RemoteSpawnedStep.kill) short-circuits on `settled`,
   * so without emitting here the agent would never receive a cancel directive —
   * it would run until its next poll saw the removed channel (`410 gone`).
   * Returns the step indices a directive was emitted for (for observability/tests).
   */
  cancelInFlightSteps(signal: NodeJS.Signals = 'SIGTERM'): number[] {
    const indices = [...this.steps.keys()];
    for (const stepIndex of indices) this.cancelStep(stepIndex, signal);
    return indices;
  }

  /** Tell the agent the job is done so it tears down and exits. */
  finish(): void {
    this.pushDirective({ type: 'finish' });
  }

  private pushDirective(d: RunnerDirective): void {
    if (d.type === 'run_step' && (this.failed || this.disposed)) return;
    if (this.directiveWaiter) {
      const w = this.directiveWaiter;
      this.directiveWaiter = null;
      this.markDispatched(d);
      w(d);
    } else {
      this.outbound.push(d);
    }
  }

  private readonly deliveryCallbacks = new Map<number, () => void>();

  private markDispatched(d: RunnerDirective): void {
    if (d.type !== 'run_step') return;
    this.runStepDelivered = true;
    this.deliveryCallbacks.get(d.stepIndex)?.();
  }

  /**
   * Long-poll for the next directive (the agent's poll endpoint). Resolves with a
   * directive immediately if one is queued, otherwise after `timeoutMs` with null
   * (the agent re-polls). The first poll attaches the channel.
   */
  nextDirective(timeoutMs: number): Promise<RunnerDirective | null> {
    this.attach();
    const queued = this.outbound.shift();
    if (queued) {
      this.markDispatched(queued);
      return Promise.resolve(queued);
    }
    if (this.failed || this.disposed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.directiveWaiter === settle) this.directiveWaiter = null;
        resolve(null);
      }, timeoutMs);
      const settle = (d: RunnerDirective | null): void => {
        clearTimeout(timer);
        resolve(d);
      };
      this.directiveWaiter = settle;
    });
  }

  // Agent → backend

  onLog(stepIndex: number, stream: 'stdout' | 'stderr', data: string): void {
    this.steps.get(stepIndex)?.feed(stream, data);
  }

  onStepResult(stepIndex: number, exitCode: number | null): void {
    this.steps.get(stepIndex)?.exit(exitCode);
  }

  /** Agent reported the whole job ended (teardown done) — settle any stragglers. */
  onFinish(): void {
    for (const step of this.steps.values()) step.exit(null);
  }

  /** Transport dropped / agent lost: fail any unsettled steps so step-runner unblocks. */
  fail(err: Error): void {
    this.failed = true;
    this.clearReclaimTimer();
    this.failure ??= err;
    // Revoke commands before consumers observe loss and retry elsewhere.
    for (let i = this.outbound.length - 1; i >= 0; i--) {
      if (this.outbound[i].type === 'run_step') this.outbound.splice(i, 1);
    }
    for (const step of this.steps.values()) step.fail(err);
    if (this.directiveWaiter) {
      const w = this.directiveWaiter;
      this.directiveWaiter = null;
      w(null);
    }
    // If the agent died before it ever attached, settle `ready` by rejecting it so
    // the acquire-phase wait unblocks immediately (→ infra_error → retry on a fresh
    // agent) instead of hanging until the acquire timeout. After a real attach this
    // is a no-op: `ready` already resolved and in-flight steps carry the failure.
    if (!this.settled) {
      this.settled = true;
      this.readyReject(err);
    }
    this.firstDispatchResolve(null);
  }

  dispose(): void {
    this.disposed = true;
    this.clearReclaimTimer();
    this.firstDispatchResolve(null);
    this.outbound.length = 0;
    this.deliveryCallbacks.clear();
    this.steps.clear();
  }

  get isDisposed(): boolean {
    return this.disposed;
  }
}

// Process-wide registry (the bridge both backend and routes look up)
const channels = new Map<string, RunnerJobChannel>();

export function createJobChannel(jobId: string, now?: () => number): RunnerJobChannel {
  const ch = new RunnerJobChannel(jobId, now);
  channels.set(jobId, ch);
  return ch;
}

export function getJobChannel(jobId: string): RunnerJobChannel | undefined {
  return channels.get(jobId);
}

export function removeJobChannel(jobId: string): void {
  const ch = channels.get(jobId);
  if (ch) ch.dispose();
  channels.delete(jobId);
}
