/**
 * Run the Finalize reviewer on the machine of a desktop-run session.
 *
 * For a session whose CLI runs on the owner's laptop, the code and the
 * owner's CLI login are there, not on the Hub. The in-session reviewer keeps
 * building the prompt, persisting the reply and parsing the verdict; this
 * module is the transport underneath it:
 *
 *   1. `prepareDesktopReview` applies the desktop turn policy with source
 *      `reviewer`, acting for the user who started the review. An offline
 *      machine is waited for (bounded, cancellable) with a note in the
 *      session; a switched-off machine or another user's automation is
 *      refused with the policy's message. An app without `review-turn` is
 *      refused with "update the desktop app".
 *   2. `collectDesktopReviewDiff` asks the machine for the diff of the
 *      session branch against the freshly fetched base. The Hub then builds
 *      the prompt from it with the same builder Hub-run reviews use, so there
 *      is one prompt builder and the code diff lives on the Hub as it does
 *      for any session transcript.
 *   3. `runDesktopReviewerTurn` sends the reviewer turn (`turn.review`) and
 *      returns the reply text, streaming it as it arrives, plus the counts of
 *      the reviewer's file reads so the Hub can mark a diff-only review.
 *
 * Nothing here ever spawns a CLI on the Hub: a failure is reported, never
 * retried on a Hub engine.
 */
import { randomUUID } from 'node:crypto';
import {
  engineStartFailureMessage,
  isMachineReviewEngine,
  sanitizeFailureText,
  type EngineStartFailure,
} from '../../shared/utils/engineStartFailure.js';
import type { DesktopRunnerTarget } from '../desktop-runner/session-runner.js';
import { desktopRunnerState, machineLabel } from '../desktop-runner/session-runner.js';
import {
  DesktopRunnerTurnError,
  type DesktopRunnerRegistry,
  type DesktopRunnerTurn,
} from '../desktop-runner/registry.js';
import { placeholderRunnerSkillPaths, type HubSkillRoots } from '../desktop-runner/skill-paths.js';
import { decideDesktopTurn, type DesktopTurnRefusalCode } from '../desktop-runner/turn-policy.js';
import {
  parseReviewReadStats,
  type DesktopTurnAccess,
  type ReviewDiffPayload,
  type ReviewReadStats,
  type TurnAutomation,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { ReviewerCancelSignal } from './reviewer-dispatch.js';
import { waitingForMachine, type ReportFinalizePhaseDetail } from './machine-wait.js';
import { ReviewerWorktreeUnreadableError } from './reviewer-read-access.js';
import {
  claimSessionProcessSlot,
  releaseSessionProcessSlot,
  wrapGuestChatProcess,
  type ActiveChatProcess,
} from '../active-chat-process.js';

/**
 * A Finalize machine review that failed because its engine could not start,
 * by run id, until the machine Finalize posts its stop note with the choice.
 */
const reviewEngineFailures = new Map<string, EngineStartFailure>();

export function noteReviewEngineFailure(runId: string, failure: EngineStartFailure): void {
  if (reviewEngineFailures.size > 200) reviewEngineFailures.clear();
  reviewEngineFailures.set(runId, failure);
}

export function takeReviewEngineFailure(runId: string): EngineStartFailure | null {
  const failure = reviewEngineFailures.get(runId) ?? null;
  reviewEngineFailures.delete(runId);
  return failure;
}

/** Default wait for an offline machine before the review gives up. */
export const DESKTOP_REVIEW_HOLD_MS_DEFAULT = 4 * 60 * 60_000;

/** What a reviewer turn may do on the machine: read only, no git writes. */
export const DESKTOP_REVIEW_ACCESS: DesktopTurnAccess = {
  readOnly: true,
  blockCodeMutationTools: true,
  blockGitWrites: true,
};

export type DesktopReviewFailureCode =
  | DesktopTurnRefusalCode
  | 'hold_expired'
  | 'cancelled'
  | 'unsupported'
  | 'diff_failed'
  | 'turn_failed'
  /** The review's engine could not start on the machine; `engineFailure` says why. */
  | 'engine_unavailable';

/** A machine review that did not run or did not finish; the message is shown as is. */
export class DesktopReviewError extends Error {
  constructor(
    readonly code: DesktopReviewFailureCode,
    message: string,
    readonly engineFailure: EngineStartFailure | null = null,
    /** The provider's own error text, when the reviewer CLI failed on one. */
    readonly providerError: string | null = null,
  ) {
    super(message);
    this.name = 'DesktopReviewError';
  }
}

export interface DesktopReviewerDeps {
  registry: DesktopRunnerRegistry;
  /** Add a system note to the session (waiting for the machine, refusals). */
  postNote(sessionId: string, body: string): void;
  /** How long an offline machine is waited for (default 4 h). */
  holdMs?: number;
  /** How long the machine may take to compute the diff. */
  diffTimeoutMs?: number;
  /** Show on the Finalize run that the review waits for the machine, and why it stopped. */
  reportPhaseDetail?: ReportFinalizePhaseDetail;
}

/** A desktop-run session cleared to review on its machine. */
export interface PreparedDesktopReview {
  sessionId: string;
  ownerUserId: string;
  target: DesktopRunnerTarget;
  remoteProjectId: string;
  automation: TurnAutomation;
  /**
   * The engine this review runs with instead of the reviewer agent's: one the
   * person picked for this review, else the one they saved for this machine.
   * Null: the reviewer agent's engine.
   */
  engine: string | null;
  /** Ask the machine to save `engine` as its reviewer engine for this Hub. */
  rememberEngine: boolean;
}

function isCancelled(signal: ReviewerCancelSignal | undefined): boolean {
  return !!signal?.aborted;
}

/**
 * Resolve when the owner's machine connects, the hold expires (false) or the
 * review is cancelled (throws).
 */
function waitForMachine(
  registry: DesktopRunnerRegistry,
  ownerUserId: string,
  machineId: string,
  holdMs: number,
  signal: ReviewerCancelSignal | undefined,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let unsubscribe: (() => void) | null = null;
    const done = (fn: () => void) => {
      clearTimeout(timer);
      registry.off('connect', onConnect);
      unsubscribe?.();
      fn();
    };
    const onConnect = (info: { userId: string; machineId: string }) => {
      if (info.userId === ownerUserId && info.machineId === machineId) done(() => resolve(true));
    };
    const timer = setTimeout(() => done(() => resolve(false)), holdMs);
    timer.unref?.();
    registry.on('connect', onConnect);
    if (signal) {
      unsubscribe = signal.onAbort(() =>
        done(() => reject(new DesktopReviewError('cancelled', 'cancelled'))),
      );
    }
    // Connected between the policy check and the subscription.
    if (registry.getRunner(ownerUserId, machineId)) done(() => resolve(true));
  });
}

/**
 * Check the policy for a reviewer turn on the session's machine, waiting
 * while it is offline. Throws {@link DesktopReviewError} when the review may
 * not run there; never returns a reason to run it on the Hub instead.
 */
export async function prepareDesktopReview(
  deps: DesktopReviewerDeps,
  args: {
    sessionId: string;
    ownerUserId: string | null;
    target: DesktopRunnerTarget;
    remoteProjectId: string;
    /** The user who started the review (or set the Finalize level); null when unknown. */
    actingForUserId: string | null;
    /** The Finalize run, recorded with the turn. */
    runId: string;
    signal?: ReviewerCancelSignal;
    /** An engine the person picked for this review. */
    engine?: string | null;
    /** Save the picked engine as the machine's reviewer engine. */
    rememberEngine?: boolean;
  },
): Promise<PreparedDesktopReview> {
  const { registry } = deps;
  const { sessionId, ownerUserId, target } = args;
  const holdMs = deps.holdMs ?? DESKTOP_REVIEW_HOLD_MS_DEFAULT;
  const deadline = Date.now() + holdMs;
  const machine = machineLabel(target);
  const report: ReportFinalizePhaseDetail = (runId, detail) =>
    deps.reportPhaseDetail?.(runId, detail);
  let noted = false;
  let waiting = false;
  for (;;) {
    if (isCancelled(args.signal)) {
      if (waiting) report(args.runId, null);
      throw new DesktopReviewError('cancelled', 'cancelled');
    }
    const decision = decideDesktopTurn({
      target,
      ownerUserId,
      actor: {
        kind: 'automation',
        source: { kind: 'reviewer', actingForUserId: args.actingForUserId, ref: args.runId },
      },
      runner: desktopRunnerState(ownerUserId, target, registry),
    });
    if (decision.action === 'refuse') {
      report(
        args.runId,
        decision.code === 'automation_off' ? { kind: 'machine_automation_off', machine } : null,
      );
      deps.postNote(sessionId, decision.message);
      throw new DesktopReviewError(decision.code, decision.message);
    }
    if (decision.action === 'hold') {
      if (!noted) {
        deps.postNote(sessionId, decision.message);
        noted = true;
      }
      if (!waiting) {
        report(args.runId, waitingForMachine(machine, new Date(deadline)));
        waiting = true;
      }
      const left = deadline - Date.now();
      let connected: boolean;
      try {
        connected =
          left > 0 &&
          (await waitForMachine(registry, ownerUserId!, target.machineId, left, args.signal));
      } catch (err) {
        report(args.runId, null);
        throw err;
      }
      if (!connected) {
        const message = `The review did not run: ${machine} did not reconnect in time.`;
        report(args.runId, { kind: 'machine_hold_expired', machine });
        deps.postNote(sessionId, message);
        throw new DesktopReviewError('hold_expired', message);
      }
      report(args.runId, null);
      waiting = false;
      continue;
    }
    // Allowed means the owner is known and acting for themselves.
    const owner = ownerUserId!;
    if (!registry.supports(owner, target.machineId, 'review-turn')) {
      const message = `The desktop app on ${machine} is too old to run reviews. Update it and start Finalize again.`;
      deps.postNote(sessionId, message);
      throw new DesktopReviewError('unsupported', message);
    }
    const chosen = isMachineReviewEngine(args.engine) ? args.engine : null;
    const saved = registry.getRunner(owner, target.machineId)?.reviewerEngine ?? null;
    return {
      sessionId,
      ownerUserId: owner,
      target,
      remoteProjectId: args.remoteProjectId,
      automation: { source: 'reviewer', actingForUserId: owner, ref: args.runId },
      engine: chosen ?? (isMachineReviewEngine(saved) ? saved : null),
      rememberEngine: !!chosen && args.rememberEngine === true,
    };
  }
}

/** The session's diff against `baseBranch`, computed on the machine after a fetch. */
export async function collectDesktopReviewDiff(
  deps: DesktopReviewerDeps,
  prepared: PreparedDesktopReview,
  baseBranch: string,
): Promise<ReviewDiffPayload> {
  const outcome = await deps.registry.requestReviewDiff(
    prepared.ownerUserId,
    prepared.target.machineId,
    {
      sessionId: prepared.sessionId,
      remoteProjectId: prepared.remoteProjectId,
      baseBranch,
    },
    deps.diffTimeoutMs,
  );
  if (!outcome.ok) {
    throw new DesktopReviewError(
      outcome.code === 'unsupported' ? 'unsupported' : 'diff_failed',
      `${machineLabel(prepared.target)} could not compute the review diff: ${outcome.message}`,
    );
  }
  return outcome.diff;
}

export interface DesktopReviewerTurnArgs {
  reviewer: { id: string; role?: string | null };
  engine: string;
  model: string | null;
  systemPrompt: string;
  userPrompt: string;
  reviewCorpus: string | null;
  tailReminder: string;
  timeoutMs: number;
  signal?: ReviewerCancelSignal;
  /**
   * The Hub's skill dirs. On apps with `skill-paths`, skill file paths in the
   * prompt become placeholders the machine resolves, as for chat turns.
   */
  skillRoots?: HubSkillRoots | null;
  /** Called with the reply so far each time the machine streams more. */
  onText(text: string): void;
  /** The session's stop button cancels the turn through this map, as for a Hub spawn. */
  activeProcesses?: Map<string, ActiveChatProcess>;
  /**
   * Called once with the reviewer's file read counts when the machine sends
   * them; an older desktop app sends none, so it is not called.
   */
  onReadStats?(stats: ReviewReadStats): void;
}

/**
 * Send one reviewer turn to the machine and return its reply. The reply
 * comes as `stream` events (`content` is the text so far) and a final
 * `review-reply` event with the assembled text.
 */
export async function runDesktopReviewerTurn(
  deps: DesktopReviewerDeps,
  prepared: PreparedDesktopReview,
  args: DesktopReviewerTurnArgs,
): Promise<string> {
  if (isCancelled(args.signal)) throw new Error('cancelled');
  const machine = machineLabel(prepared.target);
  const skillPaths =
    args.skillRoots &&
    deps.registry.supports(prepared.ownerUserId, prepared.target.machineId, 'skill-paths')
      ? placeholderRunnerSkillPaths(args.systemPrompt, args.skillRoots)
      : null;
  let turn: DesktopRunnerTurn;
  try {
    turn = deps.registry.sendTurn(prepared.ownerUserId, prepared.target.machineId, {
      sessionId: prepared.sessionId,
      remoteProjectId: prepared.remoteProjectId,
      agentId: args.reviewer.id,
      agentRole: args.reviewer.role ?? 'reviewer',
      engine: args.engine,
      model: args.model,
      message: args.userPrompt,
      systemPrompt: skillPaths?.systemPrompt ?? args.systemPrompt,
      ...(skillPaths?.skillFiles.length ? { skillFiles: skillPaths.skillFiles } : {}),
      // A separate conversation: never resume the session agent's CLI.
      cliSessionId: null,
      access: DESKTOP_REVIEW_ACCESS,
      automation: prepared.automation,
      review: {
        userPrompt: args.userPrompt,
        reviewCorpus: args.reviewCorpus,
        tailReminder: args.tailReminder,
        ...(args.onReadStats ? { reportReadStats: true } : {}),
        ...(prepared.rememberEngine && prepared.engine === args.engine
          ? { rememberEngine: true }
          : {}),
      },
    });
  } catch (err) {
    const offline = err instanceof DesktopRunnerTurnError && err.code === 'offline';
    throw new DesktopReviewError(
      'turn_failed',
      offline
        ? `The review did not run: ${machine} is not connected.`
        : `The review did not run on ${machine}: ${sanitizeFailureText((err as Error).message)}`,
    );
  }

  let cancelled = false;
  let timedOut = false;
  const unsubscribe = args.signal?.onAbort(() => {
    cancelled = true;
    turn.cancel();
  });
  const handle = wrapGuestChatProcess(() => {
    cancelled = true;
    turn.cancel();
  });
  if (args.activeProcesses) {
    claimSessionProcessSlot(args.activeProcesses, prepared.sessionId, handle);
  }
  const timer = setTimeout(() => {
    timedOut = true;
    turn.cancel();
  }, args.timeoutMs);
  timer.unref?.();

  let streamed = '';
  let reply: string | null = null;
  let readStats: ReviewReadStats | null = null;
  try {
    for await (const event of turn.events) {
      if (event.type === 'stream' && typeof event.content === 'string') {
        streamed = event.content;
        args.onText(streamed);
      } else if (event.type === 'review-reply' && typeof event.text === 'string') {
        reply = event.text;
        readStats = parseReviewReadStats(event.readStats);
      }
    }
    const result = await turn.done;
    if (cancelled || (result.cancelled && !timedOut)) throw new Error('cancelled');
    if (timedOut) throw new Error(`reviewer turn timed out after ${args.timeoutMs}ms`);
  } catch (err) {
    if (cancelled) throw new Error('cancelled');
    if (timedOut) throw new Error(`reviewer turn timed out after ${args.timeoutMs}ms`);
    if (err instanceof DesktopRunnerTurnError) {
      // Same infrastructure failure as a Hub review that cannot read its worktree.
      if (err.reason === 'worktree_unreadable') {
        throw new ReviewerWorktreeUnreadableError(
          `on ${machine}, ${sanitizeFailureText(err.message).replace(/^The reviewer could not read the worktree: /, '')}`,
        );
      }
      if (err.code === 'engine_unavailable' && err.engineFailure) {
        throw new DesktopReviewError(
          'engine_unavailable',
          engineStartFailureMessage({
            engine: err.engineFailure.engine,
            kind: err.engineFailure.kind,
            machine,
            purpose: 'review',
            ref: err.engineFailure.ref,
          }),
          err.engineFailure,
        );
      }
      const what =
        err.code === 'disconnected' || err.code === 'offline'
          ? `${machine} disconnected before the review finished.`
          : err.code === 'automation_disabled'
            ? `automated turns are turned off in the desktop app on ${machine}.`
            : sanitizeFailureText(err.message) || 'the reviewer stopped with an error.';
      // Only a turn that ran and failed carries the CLI's (provider's) error.
      const fromProvider = err.code === 'failed';
      throw new DesktopReviewError(
        err.code === 'engine_unavailable' ? 'engine_unavailable' : 'turn_failed',
        `The review on ${machine} failed: ${what}`,
        null,
        fromProvider ? err.message : null,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    unsubscribe?.();
    if (args.activeProcesses) {
      releaseSessionProcessSlot(args.activeProcesses, prepared.sessionId, handle);
    }
  }
  if (readStats) args.onReadStats?.(readStats);
  return (reply ?? streamed).trim();
}

interface NoteDeps {
  stmts: {
    addMessage: { run(...args: unknown[]): unknown };
    touchSession: { run(...args: unknown[]): unknown };
    getMessageById: { get(id: string): unknown };
  };
  broadcast(data: Record<string, unknown>): void;
}

/** Store a system note in the session and push it to its viewers. */
export function postSessionSystemNote(deps: NoteDeps, sessionId: string, body: string): void {
  const id = randomUUID();
  deps.stmts.addMessage.run(
    id,
    sessionId,
    'system',
    body,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );
  deps.stmts.touchSession.run(sessionId);
  const row = deps.stmts.getMessageById.get(id);
  if (row) deps.broadcast({ type: 'message', sessionId, message: row });
}
