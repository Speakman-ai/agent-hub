/**
 * Finalize for a desktop-run session: review on the machine, then hand off.
 *
 * A desktop-run session's code and its owner's CLI login are on the owner's
 * machine. Finalize runs there first, as a review-only run whose steps reach
 * the machine through the desktop runner:
 *
 *   1. Preflight: the machine reports the session worktree. Finalize refuses
 *      uncommitted tracked changes (it ships committed work only, as on the
 *      Hub), a worktree on another branch, and a machine that is offline.
 *   2. Rebase: the machine fetches the base and rebases. A conflict is
 *      aborted there, so nothing is lost, and the session agent is asked to
 *      rebase and resolve it in an automated turn on the machine.
 *   3. Review and the fix loop: the reviewer runs on the machine
 *      (`desktop-reviewer.ts`) and fix turns go to the session agent there.
 *      Disputes and rulings work as for Hub runs; the session stays local.
 *
 * When the reviewer approves, the run parks `ready_to_push` with the
 * approved commit in `validated_head_sha`. What happens next follows the
 * session's automation level: Build and Build and Review stop there, local
 * and unpushed; Build and Push and Auto Merge hand the session to the Hub
 * (`finalize-handoff.ts`), whose run reuses the approval for that exact
 * commit (`local-approval.ts`) and goes on to checks, push and merge. A later
 * Finalize press on an unchanged head continues from a stored approval.
 *
 * Finalize automation starts the same flow when a turn on the machine ends
 * (`automated`): it stops quietly when the machine's diff against the base
 * is empty or a run already finished for that commit, so fix turns that end
 * without a new commit never restart it, and a stored approval hands off
 * only at Build and Push or Auto Merge.
 *
 * Anything that fails before the hand-off leaves the session desktop-run.
 * An app without `finalize-local` gets the earlier order: hand off first,
 * review on the Hub.
 */
import { beginFinalizeForSession } from '../on-demand-review/finalize-hook.js';
import { v4 as uuidv4 } from 'uuid';
import type {
  FinalizeRunMode,
  FinalizeRunRow,
  KanbanCardRow,
  KanbanEpicRow,
  MessageRow,
  Project,
  RouteDeps,
  SessionRow,
} from '../types.js';
import type { FinalizeGitState, PushTarget } from '../../shared/utils/desktopRunnerProtocol.js';
import {
  desktopRunnerRegistry,
  type DesktopRunnerFinalizeGitOutcome,
  type DesktopRunnerRegistry,
} from '../desktop-runner/registry.js';
import { machineLabel, type DesktopRunnerTarget } from '../desktop-runner/session-runner.js';
import { effectiveSessionPrBaseBranch } from '../kanban-pr-base.js';
import {
  runFinalize,
  type OrchestratorDeps,
  type OrchestratorOptions,
  type OrchestratorOutcome,
} from './orchestrator.js';
import { buildOrchestratorDeps } from './orchestrator-deps.js';
import { FINALIZE_BUDGET_SECONDS, type RebasePhaseOutcome, type runRebasePhase } from './rebase.js';
import {
  createFinalizeRunSignal,
  registerFinalizeRunAbort,
  unregisterFinalizeRunAbort,
} from './run-abort-registry.js';
import { resolveFinalizeAttempt } from './trigger-run.js';
import {
  resolveSessionFinalizeAutomation,
  shouldAutoPushAfterReady,
  finalizeAutomationLabel,
} from './automation.js';
import { latestLocalApprovalFor } from './local-approval.js';
import type { CancelSignal } from './fix-dispatch.js';
import { setFinalizeRunPhaseDetail, waitingForMachine } from './machine-wait.js';
import { takeReviewEngineFailure } from './desktop-reviewer.js';
import { FINALIZE_REVIEW_ENGINE_KIND } from '../../shared/utils/engineStartFailure.js';

const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
/** How many times a rebase conflict goes to the session agent before the run fails. */
export const DESKTOP_REBASE_MAX_CONFLICT_ROUNDS = 3;
/** Active seconds billed per machine rebase attempt (mirrors the Hub rebase phase). */
const REBASE_ATTEMPT_ACTIVE_SECONDS = 30;

/** `worktree_path` of a machine run: not a Hub path, never opened. */
export function desktopRunWorktreeMarker(target: DesktopRunnerTarget): string {
  return `desktop:${target.machineId}`;
}

type Registry = Pick<DesktopRunnerRegistry, 'getRunner' | 'requestFinalizeGit' | 'on' | 'off'> &
  Partial<Pick<DesktopRunnerRegistry, 'requestReviewDiff'>>;

export interface DesktopFinalizeOptions {
  registry?: Registry;
  /** How long an offline machine is waited for before a step fails. */
  holdMs?: number;
  gitTimeoutMs?: number;
  buildDeps?: (deps: RouteDeps, card: KanbanCardRow, projectId: string) => OrchestratorDeps;
  runFinalize?: typeof runFinalize;
  /** The hand-off after approval (`runDesktopFinalizeHandoff`). */
  handoff: (args: { approvalRunId: string; headSha: string }) => Promise<void>;
  /** The repo's default branch, when no base is configured. */
  defaultBranch?: () => Promise<string | null>;
}

export interface DesktopFinalizeArgs {
  project: Project;
  card: KanbanCardRow;
  session: SessionRow;
  ownerUserId: string;
  target: DesktopRunnerTarget;
  pushTarget: PushTarget;
  /** `review` stops after approval whatever the level; `full` follows the level. */
  mode: Extract<FinalizeRunMode, 'full' | 'review'>;
  /** The run's trigger, recorded on the row. */
  triggerSource: 'ui_button' | 'agent_block';
  /** Started by Finalize automation at the end of a turn, not by a person. */
  automated?: boolean;
  /** An engine the person picked for this run's review, and whether the machine keeps it. */
  reviewerEngine?: { engine: string; remember: boolean } | null;
  /**
   * For automation: why it may no longer act (null when it may), read from
   * the live session and machine before every machine step and the hand-off.
   */
  automationGate?: (forPush?: boolean) => string | null;
}

/** How a desktop Finalize ended. Exported for tests. */
export type DesktopFinalizeResult =
  | { kind: 'refused'; reason: string }
  /** Automation found nothing to do for this commit; nothing was posted. */
  | { kind: 'skipped'; reason: string }
  | { kind: 'failed'; runId: string | null; reason: string }
  | { kind: 'approved_local'; runId: string; headSha: string }
  | { kind: 'handed_off'; runId: string | null; headSha: string };

const inFlight = new Set<string>();

/** One machine Finalize per session at a time. */
export function claimDesktopFinalize(sessionId: string): boolean {
  if (inFlight.has(sessionId)) return false;
  inFlight.add(sessionId);
  return true;
}

export function releaseDesktopFinalize(sessionId: string): void {
  inFlight.delete(sessionId);
}

export function desktopFinalizeInFlight(sessionId: string): boolean {
  return inFlight.has(sessionId);
}

function postNote(
  deps: Pick<RouteDeps, 'stmts' | 'broadcast'>,
  sessionId: string,
  body: string,
  metadata: Record<string, unknown> | null = null,
): void {
  const id = uuidv4();
  deps.stmts.addMessage.run(
    id,
    sessionId,
    'system',
    body,
    null,
    null,
    null,
    metadata ? JSON.stringify(metadata) : null,
    null,
    null,
    null,
  );
  deps.stmts.touchSession.run(sessionId);
  const row = deps.stmts.getMessageById.get(id) as MessageRow | undefined;
  if (row) deps.broadcast({ type: 'message', sessionId, message: row });
}

const lastAutomatedNote = new Map<string, string>();

/**
 * Post an automation note unless the same one was the last posted for the
 * session, so a refusal that holds across turns is said once.
 */
export function postAutomatedNoteOnce(
  deps: Pick<RouteDeps, 'stmts' | 'broadcast'>,
  sessionId: string,
  body: string,
): void {
  if (lastAutomatedNote.get(sessionId) === body) return;
  lastAutomatedNote.set(sessionId, body);
  postNote(deps, sessionId, body);
}

/** Forget the last automation note, once a run starts or the session is handed off. */
export function clearAutomatedNote(sessionId: string): void {
  lastAutomatedNote.delete(sessionId);
}

/** Resolve when the owner's machine is connected, false when the hold runs out. */
function waitForMachine(
  registry: Registry,
  ownerUserId: string,
  machineId: string,
  holdMs: number,
  signal: CancelSignal | undefined,
): Promise<boolean> {
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | null = null;
    const done = (value: boolean) => {
      clearTimeout(timer);
      registry.off('connect', onConnect);
      unsubscribe?.();
      resolve(value);
    };
    const onConnect = (info: { userId: string; machineId: string }) => {
      if (info.userId === ownerUserId && info.machineId === machineId) done(true);
    };
    const timer = setTimeout(() => done(false), holdMs);
    timer.unref?.();
    registry.on('connect', onConnect);
    if (signal) unsubscribe = signal.onAbort(() => done(false));
    if (registry.getRunner(ownerUserId, machineId)) done(true);
  });
}

/**
 * The machine's git steps for one run: each request waits (bounded) for an
 * offline machine, saying so once in the session.
 */
export function createMachineGit(
  deps: Pick<RouteDeps, 'stmts' | 'broadcast'>,
  args: {
    sessionId: string;
    remoteProjectId: string;
    ownerUserId: string;
    target: DesktopRunnerTarget;
    baseBranch: string;
    signal?: CancelSignal;
    /**
     * For automation: checked before each step is sent, after any wait for
     * the machine, so nothing reaches it once automation may not act.
     */
    automationGate?: (forPush?: boolean) => string | null;
  },
  opts: Pick<DesktopFinalizeOptions, 'registry' | 'holdMs' | 'gitTimeoutMs'>,
) {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const holdMs = opts.holdMs ?? 4 * 60 * 60_000;
  const machine = machineLabel(args.target);
  let waitNoted = false;
  // Set once preflight accepts the branch; every later step must find it.
  let expectedBranch: string | null = null;
  // Set once the run row exists. Preflight runs before it, so its wait has
  // only the session note.
  let runId: string | null = null;
  const report = (detail: Parameters<typeof setFinalizeRunPhaseDetail>[2]): void => {
    if (runId) setFinalizeRunPhaseDetail(deps, runId, detail);
  };
  const machineGit = async function machineGit(
    op: 'status' | 'rebase',
  ): Promise<DesktopRunnerFinalizeGitOutcome> {
    // A cancelled run sends nothing more to the machine, online or not.
    if (args.signal?.aborted) return CANCELLED;
    if (!registry.getRunner(args.ownerUserId, args.target.machineId)) {
      if (!waitNoted) {
        waitNoted = true;
        postNote(
          deps,
          args.sessionId,
          `Finalize is waiting for ${machine} to reconnect. It continues when the desktop app is back.`,
        );
      }
      report(waitingForMachine(machine, new Date(Date.now() + holdMs)));
      const back = await waitForMachine(
        registry,
        args.ownerUserId,
        args.target.machineId,
        holdMs,
        args.signal,
      );
      if (args.signal?.aborted) {
        report(null);
        return CANCELLED;
      }
      if (!back) {
        report({ kind: 'machine_hold_expired', machine });
        return {
          ok: false,
          code: 'offline',
          message: args.signal?.aborted
            ? 'Finalize was cancelled.'
            : `${machine} did not reconnect in time.`,
        };
      }
      report(null);
    }
    const blocked = args.automationGate?.();
    if (blocked) {
      return {
        ok: false,
        code: 'automation_off',
        message: `Finalize automation stopped: ${blocked}`,
      };
    }
    return registry.requestFinalizeGit(
      args.ownerUserId,
      args.target.machineId,
      {
        sessionId: args.sessionId,
        remoteProjectId: args.remoteProjectId,
        op,
        baseBranch: args.baseBranch,
        ...(expectedBranch ? { expectedBranch } : {}),
      },
      opts.gitTimeoutMs,
    );
  };
  return Object.assign(machineGit, {
    /** Pin the session branch for every later step of this run. */
    lockBranch(branch: string) {
      expectedBranch = branch;
    },
    /** Report later waits for the machine on this run. */
    bindRun(id: string) {
      runId = id;
    },
  });
}

/** One Finalize git step on the machine. */
type MachineGit = (op: 'status' | 'rebase') => Promise<DesktopRunnerFinalizeGitOutcome>;

const CANCELLED: DesktopRunnerFinalizeGitOutcome = {
  ok: false,
  code: 'cancelled',
  message: 'Finalize was cancelled.',
};

/** The session agent's instructions for a conflict the machine rebase aborted. */
export function buildMachineConflictMessage(
  baseBranch: string,
  files: string[],
  machine: string,
): string {
  const list = files.length > 0 ? files.map((f) => `- \`${f}\``).join('\n') : '- (git listed none)';
  return [
    `## Finalize Code Changes: rebase conflict needs your eyes`,
    '',
    `Finalize tried to rebase this branch onto \`origin/${baseBranch}\` on ${machine} and hit conflicts in:`,
    '',
    list,
    '',
    `The rebase was aborted, so the branch is as you left it. Run \`git fetch origin ${baseBranch}\` and \`git rebase origin/${baseBranch}\`, resolve the conflicts, finish the rebase, and end your turn. Finalize rebases again when your turn ends.`,
    '',
    `If this branch is already pushed to origin (it has an open PR), run \`git merge origin/${baseBranch}\` instead of rebasing, so the PR updates without a force push. If you cannot finish, run \`git rebase --abort\` or \`git merge --abort\` before ending your turn.`,
  ].join('\n');
}

function setPhase(
  deps: {
    stmts: Pick<OrchestratorDeps['stmts'], 'updateFinalizeRunPhase'>;
    broadcast: OrchestratorDeps['broadcast'];
  },
  runId: string,
  sessionId: string,
  status: 'rebasing' | 'dispatching',
): void {
  deps.stmts.updateFinalizeRunPhase.run('rebase', status, runId);
  deps.broadcast({
    type: 'finalize_run_phase_changed',
    run_id: runId,
    session_id: sessionId,
    phase: 'rebase',
    status,
  });
}

/**
 * The orchestrator's rebase phase for a machine run: same contract as
 * {@link runRebasePhase}, with the rebase done on the machine.
 */
export function createMachineRebasePhase(
  machineGit: MachineGit,
  ctx: { sessionId: string; machine: string; signal?: CancelSignal },
): typeof runRebasePhase {
  return async (deps, opts) => {
    const budget = deps.budgetSeconds ?? FINALIZE_BUDGET_SECONDS;
    let billed = 0;
    let dispatched = 0;
    // The cancel route already marked the run; the orchestrator ends it as cancelled.
    const cancelled = (): RebasePhaseOutcome => ({
      kind: 'failed',
      failureReason: 'rebase_aborted',
      detail: 'cancelled',
      activeSecondsBilled: billed,
    });
    const failed = (detail: string): RebasePhaseOutcome => {
      deps.stmts.failFinalizeRun.run('failed', 'rebase_aborted', opts.runId);
      return {
        kind: 'failed',
        failureReason: 'rebase_aborted',
        detail,
        activeSecondsBilled: billed,
      };
    };
    setPhase(deps, opts.runId, ctx.sessionId, 'rebasing');
    for (;;) {
      if (ctx.signal?.aborted) return cancelled();
      if (billed >= budget) {
        deps.stmts.failFinalizeRun.run('timed_out', 'timeout', opts.runId);
        return {
          kind: 'failed',
          failureReason: 'timeout',
          detail: `active-time budget of ${budget}s exceeded during the rebase on ${ctx.machine}`,
          activeSecondsBilled: billed,
        };
      }
      const outcome = await machineGit('rebase');
      billed += REBASE_ATTEMPT_ACTIVE_SECONDS;
      deps.stmts.updateFinalizeRunActiveSeconds.run(REBASE_ATTEMPT_ACTIVE_SECONDS, opts.runId);
      if (!outcome.ok) {
        if (outcome.code === 'cancelled' || ctx.signal?.aborted) return cancelled();
        return failed(`The rebase on ${ctx.machine} did not run: ${outcome.message}`);
      }
      const { state } = outcome;
      if (state.rebase === 'up_to_date' || state.rebase === 'rebased') {
        return {
          kind: 'success',
          rebaseKind: state.rebase === 'rebased' ? 'rebased' : 'noop',
          requiredFix: dispatched > 0,
          conflictsDispatchedCount: dispatched,
          activeSecondsBilled: billed,
        };
      }
      if (dispatched >= DESKTOP_REBASE_MAX_CONFLICT_ROUNDS) {
        return failed(
          `The rebase onto ${opts.baseBranch} on ${ctx.machine} still conflicts after ${dispatched} attempts to resolve it (${(state.conflictFiles ?? []).join(', ') || 'no files listed'}).`,
        );
      }
      if (ctx.signal?.aborted) return cancelled();
      dispatched += 1;
      setPhase(deps, opts.runId, ctx.sessionId, 'dispatching');
      const sent = await deps.dispatchAndWaitForTurnEnd({
        sessionId: ctx.sessionId,
        cardId: opts.card.id,
        body: buildMachineConflictMessage(opts.baseBranch, state.conflictFiles ?? [], ctx.machine),
      });
      if (ctx.signal?.aborted) return cancelled();
      if (!sent.userMessagePersisted) {
        return failed('The rebase conflict could not be sent to the session agent.');
      }
      setPhase(deps, opts.runId, ctx.sessionId, 'rebasing');
    }
  };
}

/** Orchestrator deps for a machine run: every worktree read goes to the machine. */
export function desktopOrchestratorDeps(
  base: OrchestratorDeps,
  machineGit: MachineGit,
  ctx: { sessionId: string; machine: string; signal?: CancelSignal },
): OrchestratorDeps {
  const status = async (): Promise<FinalizeGitState> => {
    const outcome = await machineGit('status');
    if (!outcome.ok) throw new Error(`${ctx.machine}: ${outcome.message}`);
    return outcome.state;
  };
  return {
    ...base,
    acquireSource: async () => ({ path: '' }),
    runRebasePhase: createMachineRebasePhase(machineGit, ctx),
    resolveHeadSha: async () => (await status()).headSha,
    resolveUncommittedChanges: async () => {
      const state = await status();
      return { dirty: state.dirtyFiles.length > 0, summary: state.dirtyFiles.slice(0, 20) };
    },
    // Summaries read a Hub worktree; the Hub run after the hand-off writes one.
    emitRunSummary: async () => null,
  };
}

async function resolveBaseBranch(
  deps: Pick<RouteDeps, 'stmts'>,
  args: Pick<DesktopFinalizeArgs, 'card' | 'session'>,
  opts: Pick<DesktopFinalizeOptions, 'defaultBranch'>,
): Promise<string> {
  const epic = args.card.epic_id
    ? ((deps.stmts.getKanbanEpic.get(args.card.epic_id) as KanbanEpicRow | undefined) ?? null)
    : null;
  const configured = effectiveSessionPrBaseBranch(args.session, args.card, epic);
  if (configured && SAFE_BRANCH_RE.test(configured)) return configured;
  try {
    const detected = await opts.defaultBranch?.();
    if (detected && SAFE_BRANCH_RE.test(detected)) return detected;
  } catch {
    // Fall back below.
  }
  return 'main';
}

function registry(opts: Pick<DesktopFinalizeOptions, 'registry'>): Registry {
  return opts.registry ?? desktopRunnerRegistry;
}

/**
 * True when the machine reports no changes on the session branch against the
 * base. Anything it cannot answer counts as work: the run then reports it.
 */
async function nothingToShip(
  reg: Registry,
  req: {
    ownerUserId: string;
    machineId: string;
    sessionId: string;
    remoteProjectId: string;
    baseBranch: string;
  },
): Promise<boolean> {
  if (!reg.requestReviewDiff) return false;
  const outcome = await reg.requestReviewDiff(req.ownerUserId, req.machineId, {
    sessionId: req.sessionId,
    remoteProjectId: req.remoteProjectId,
    baseBranch: req.baseBranch,
  });
  if (!outcome.ok) return false;
  const { diff } = outcome;
  return (
    !diff.fileListUnavailable &&
    !diff.diffDegraded &&
    diff.changedFiles.length === 0 &&
    diff.omittedFileCount === 0 &&
    diff.unifiedDiff.trim() === ''
  );
}

/** Why a preflight state cannot be finalized, or null when it can. */
export function preflightRefusal(
  state: FinalizeGitState,
  session: Pick<SessionRow, 'runner_branch'>,
  machine: string,
): string | null {
  if (!state.branch) {
    return `The session worktree on ${machine} is on a detached HEAD. Check out the session branch, then start Finalize again.`;
  }
  const expected = session.runner_branch?.trim();
  if (expected && state.branch !== expected) {
    return `The session worktree on ${machine} is on \`${state.branch}\`, not the session branch \`${expected}\`. Switch back, then start Finalize again.`;
  }
  if (state.dirtyFiles.length > 0) {
    const shown = state.dirtyFiles.slice(0, 10).map((f) => `\`${f}\``);
    const more =
      state.dirtyFiles.length > shown.length
        ? ` and ${state.dirtyFiles.length - shown.length} more`
        : '';
    return `The session worktree on ${machine} has uncommitted changes (${shown.join(', ')}${more}). Finalize ships committed work only: commit or revert them, then start Finalize again.`;
  }
  return null;
}

/**
 * The session row as it is now, when it is still this machine's desktop-run
 * session. Long waits (an offline machine, the review loop) sit between
 * reading the row and acting on it.
 */
function liveSession(
  deps: Pick<RouteDeps, 'stmts'>,
  sessionId: string,
  target: DesktopRunnerTarget,
): { ok: true; session: SessionRow } | { ok: false; reason: string } {
  const row = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!row || row.deleted_at) {
    return { ok: false, reason: 'The session was deleted or archived while Finalize ran.' };
  }
  if (row.runner_kind !== 'desktop' || row.runner_machine_id !== target.machineId) {
    return { ok: false, reason: 'The session no longer runs on this machine.' };
  }
  return { ok: true, session: row };
}

function stoppedNote(machine: string, reason: string): string {
  return `**Finalize stopped on ${machine}.** ${reason} The session still runs on ${machine}; nothing was pushed.`;
}

/**
 * The machine part of Finalize, then the hand-off when the level asks for
 * it. Resolves when the session is either still local (approved, refused,
 * failed) or handed off. Never throws.
 */
export async function runDesktopFinalize(
  deps: RouteDeps,
  args: DesktopFinalizeArgs,
  opts: DesktopFinalizeOptions,
): Promise<DesktopFinalizeResult> {
  // Finalize reviews these changes itself: no on-demand review may run or
  // start alongside its machine part (rebase, review, hand-off).
  const release = beginFinalizeForSession(args.session.id);
  try {
    return await runDesktopFinalizeExclusive(deps, args, opts);
  } finally {
    release();
  }
}

async function runDesktopFinalizeExclusive(
  deps: RouteDeps,
  args: DesktopFinalizeArgs,
  opts: DesktopFinalizeOptions,
): Promise<DesktopFinalizeResult> {
  const { project, card, session, target, ownerUserId } = args;
  const machine = machineLabel(target);
  const { signal, abort } = createFinalizeRunSignal();
  let registeredRunId: string | null = null;
  const automated = args.automated === true;
  // Automation repeats at every turn end: a refusal is said once, not per turn.
  const refuse = (reason: string, body: string): DesktopFinalizeResult => {
    if (automated) postAutomatedNoteOnce(deps, session.id, body);
    else postNote(deps, session.id, body);
    return { kind: 'refused', reason };
  };
  // The level, its setter, the owner or the machine's switch can change
  // while the run waits; automation acts only while the gate still passes.
  const automationOff = (forPush = false): DesktopFinalizeResult | null => {
    const blocked = automated ? (args.automationGate?.(forPush) ?? null) : null;
    if (!blocked) return null;
    return refuse(blocked, `Finalize automation stopped: ${blocked} Nothing was pushed.`);
  };
  const skip = (reason: string): DesktopFinalizeResult => {
    console.log(`[desktop-finalize] session=${session.id} automation skipped: ${reason}`);
    return { kind: 'skipped', reason };
  };
  try {
    const baseBranch = await resolveBaseBranch(deps, args, opts);
    const machineGit = createMachineGit(
      deps,
      {
        sessionId: session.id,
        remoteProjectId: project.id,
        ownerUserId,
        target,
        baseBranch,
        signal,
        ...(automated && args.automationGate ? { automationGate: args.automationGate } : {}),
      },
      opts,
    );

    const pre = await machineGit('status');
    if (!pre.ok) {
      if (pre.code === 'automation_off') return refuse(pre.message, pre.message);
      const reason = `Finalize did not start: ${pre.message}`;
      return refuse(reason, stoppedNote(machine, reason));
    }
    // The status request may have waited hours for the machine: judge the
    // session as it is now.
    const off = automationOff();
    if (off) return off;
    const live = liveSession(deps, session.id, target);
    if (!live.ok) {
      return refuse(live.reason, stoppedNote(machine, live.reason));
    }
    const refusal = preflightRefusal(pre.state, live.session, machine);
    if (refusal) {
      return refuse(refusal, stoppedNote(machine, refusal));
    }
    const branch = pre.state.branch!;
    machineGit.lockBranch(branch);
    const liveLevel = resolveSessionFinalizeAutomation(live.session);
    if (automated && liveLevel === 'manual') {
      return skip('the session is at Build, which never starts Finalize by itself');
    }

    // A Finalize press on a head the machine already approved goes on from there.
    const stored =
      args.mode === 'full'
        ? latestLocalApprovalFor(deps.stmts, session.id, pre.state.headSha)
        : null;
    if (stored && automated && !shouldAutoPushAfterReady(liveLevel)) {
      return skip(`${machine} already approved this commit and the level stops after review`);
    }
    if (stored) {
      const offNow = automationOff(true);
      if (offNow) return offNow;
      clearAutomatedNote(session.id);
      postNote(
        deps,
        session.id,
        `Continuing from the review ${machine} approved for \`${pre.state.headSha.slice(0, 12)}\`. Handing the session to the Hub for checks.`,
      );
      await opts.handoff({ approvalRunId: stored.id, headSha: pre.state.headSha });
      return { kind: 'handed_off', runId: stored.id, headSha: pre.state.headSha };
    }

    // Automation reuses a finished run for the same commit instead of opening
    // another: a run that failed, or fix turns that ended without a new
    // commit, wait for new work rather than looping.
    const decision = resolveFinalizeAttempt({
      projectId: project.id,
      branch,
      headSha: pre.state.headSha,
      mode: 'review',
      triggerSource: automated ? 'agent_block' : 'ui_button',
      lookup: (key) =>
        deps.stmts.getFinalizeRunByIdempotencyKey.get(key) as FinalizeRunRow | undefined,
    });
    if (automated && decision.kind !== 'start') {
      return skip(
        `a Finalize run for ${pre.state.headSha.slice(0, 12)} is ${decision.kind === 'in_flight' ? 'running' : 'already done'}`,
      );
    }
    if (automated) {
      const nothing = await nothingToShip(registry(opts), {
        ownerUserId,
        machineId: target.machineId,
        sessionId: session.id,
        remoteProjectId: project.id,
        baseBranch,
      });
      if (nothing) return skip(`the branch on ${machine} has no changes against ${baseBranch}`);
      if (signal.aborted) return skip('cancelled');
    }
    clearAutomatedNote(session.id);
    if (decision.kind === 'in_flight') {
      const reason = 'A Finalize run is already in progress for this commit.';
      postNote(deps, session.id, reason);
      return { kind: 'refused', reason };
    }
    const attempt = decision.kind === 'start' ? decision.attempt : 1;

    const base = (opts.buildDeps ?? buildOrchestratorDeps)(deps, card, project.id);
    const orchestratorDeps = desktopOrchestratorDeps(base, machineGit, {
      sessionId: session.id,
      machine,
      signal,
    });
    const runOpts: OrchestratorOptions = {
      card,
      project,
      branch,
      headSha: pre.state.headSha,
      baseBranch,
      worktreePath: desktopRunWorktreeMarker(target),
      sessionId: session.id,
      triggerSource: args.triggerSource,
      triggeredByUserId: ownerUserId,
      authorName: ownerUserId,
      authorEmail: `${ownerUserId}@local`,
      mode: 'review',
      attempt,
      signal,
      runner: { machineId: target.machineId, machineName: machine },
      ...(args.reviewerEngine ? { reviewerEngine: args.reviewerEngine } : {}),
      onRunCreated: (runId) => {
        registeredRunId = runId;
        machineGit.bindRun(runId);
        registerFinalizeRunAbort(runId, abort);
      },
    };
    const outcome: OrchestratorOutcome = await (opts.runFinalize ?? runFinalize)(
      orchestratorDeps,
      runOpts,
    );

    if (outcome.kind !== 'ready_to_push') {
      const runId = 'runId' in outcome ? outcome.runId : null;
      const reason =
        outcome.kind === 'failed'
          ? outcome.detail || outcome.failureReason
          : outcome.kind === 'cancelled'
            ? 'Finalize was cancelled.'
            : outcome.kind === 'stalled'
              ? 'The session agent did not answer a fix request.'
              : outcome.kind === 'reused'
                ? `Finalize is already running (${outcome.status}).`
                : 'The run ended without an approval.';
      if (outcome.kind !== 'reused') {
        // The review's engine could not start there: offer the ones that can.
        const engineFailure = runId ? takeReviewEngineFailure(runId) : null;
        postNote(deps, session.id, stoppedNote(machine, reason), {
          desktopFinalize: { runId, stoppedBeforeHandoff: true },
          ...(engineFailure
            ? {
                kind: FINALIZE_REVIEW_ENGINE_KIND,
                reviewEngine: {
                  projectId: project.id,
                  sessionId: session.id,
                  cardId: card.id ?? null,
                  machine,
                  engine: engineFailure.engine,
                  engineChoices: engineFailure.usableEngines ?? [],
                },
              }
            : {}),
        });
      }
      return { kind: 'failed', runId, reason };
    }

    const approved = deps.stmts.getFinalizeRun.get(outcome.runId) as FinalizeRunRow | undefined;
    const approvedSha = approved?.validated_head_sha ?? pre.state.headSha;
    // The review loop can take hours. Decide from the session and the run as
    // they are now: a Stop, a lowered level or a session that changed hands
    // in the meantime must not lead to a push.
    if (signal.aborted) {
      const reason = 'Finalize was cancelled after the review approved.';
      postNote(deps, session.id, stoppedNote(machine, reason));
      return { kind: 'failed', runId: outcome.runId, reason };
    }
    const now = liveSession(deps, session.id, target);
    if (!now.ok) {
      postNote(deps, session.id, stoppedNote(machine, now.reason));
      return { kind: 'failed', runId: outcome.runId, reason: now.reason };
    }
    const level = resolveSessionFinalizeAutomation(now.session);
    const continues = args.mode === 'full' && shouldAutoPushAfterReady(level);
    if (!continues) {
      const why =
        args.mode === 'review'
          ? 'This was a review-only run.'
          : `The session is at **${finalizeAutomationLabel(level)}**, which stops after review.`;
      postNote(
        deps,
        session.id,
        `**Approved on ${machine}** at \`${approvedSha.slice(0, 12)}\`. ${why} Nothing was pushed and the session still runs on ${machine}. Press Finalize to hand it to the Hub for checks${level === 'manual' || level === 'review' ? ', then push it yourself' : ''}.`,
        { desktopFinalize: { runId: outcome.runId, approvedSha, stoppedAt: 'approval' } },
      );
      return { kind: 'approved_local', runId: outcome.runId, headSha: approvedSha };
    }
    const offAtApproval = automationOff(true);
    if (offAtApproval) {
      return { kind: 'approved_local', runId: outcome.runId, headSha: approvedSha };
    }
    await opts.handoff({ approvalRunId: outcome.runId, headSha: approvedSha });
    return { kind: 'handed_off', runId: outcome.runId, headSha: approvedSha };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[desktop-finalize] session=${session.id} failed: ${reason}`);
    try {
      postNote(deps, session.id, stoppedNote(machine, reason));
    } catch {
      // The run row already records the failure when one exists.
    }
    return { kind: 'failed', runId: registeredRunId, reason };
  } finally {
    if (registeredRunId) unregisterFinalizeRunAbort(registeredRunId);
  }
}
