/**
 * Finalize on a desktop-run session: where it starts, and the move to the Hub.
 *
 * A person presses Finalize on the owning machine, or Finalize automation
 * starts it when a turn there ends at a level above Build
 * (`startDesktopFinalizeForAutomation`). With an app that runs
 * Finalize steps (`finalize-local`), rebase, review and review fixes run on
 * the machine first (`finalize/desktop-finalize.ts`) and the hand-off below
 * happens only after the reviewer approves; the Hub run then reuses that
 * approval for the same commit. An older app hands off first, as before.
 *
 * The hand-off: the Hub asks that machine
 * to push the branch its worktree is on (Electron main pushes with the key it
 * holds), checks the branch landed, checks it out into a Hub worktree for the
 * same session id, and only then flips the row: the runner target and the
 * laptop CLI's resume id are cleared and a note says the session was
 * forwarded. From there the session is Hub-run like any other and Finalize
 * starts. One way: nothing moves a session back to the machine.
 *
 * Until the flip, a failure leaves the row as it was (the worktree columns
 * set for provisioning are reset and the clone removed) with an error in the
 * stream. The next Hub turn has no resume id, so `chat.ts` replays the
 * session's own messages as history, trimmed to its argv cap.
 */
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db.js';
import type {
  FinalizeRunMode,
  KanbanCardRow,
  MessageRow,
  Project,
  RouteDeps,
  SessionRow,
} from '../types.js';
import {
  claimDesktopFinalize,
  desktopFinalizeInFlight,
  postAutomatedNoteOnce,
  releaseDesktopFinalize,
  runDesktopFinalize,
  type DesktopFinalizeOptions,
} from '../finalize/desktop-finalize.js';
import {
  finalizeAutomationLabel,
  resolveSessionFinalizeAutomation,
  shouldAutoPushAfterReady,
  shouldAutoStartFinalize,
} from '../finalize/automation.js';
import { finalizeLevelSetBy } from './turn-policy.js';
import { resolveSessionPrBaseBranch } from '../kanban-pr-base.js';
import { isAgentHubHosted, hostedRepoExists } from '../native-pr/host.js';
import { githubRepoOfProject } from '../remote-project-link.js';
import { enrichSessionForClient } from '../session-checkpoint-rewind.js';
import { getSessionOwner } from '../session-ownership.js';
import { sessionWorktreeIoFor } from '../session-worktree-io.js';
import { removeWorkspaceAsync } from '../worktree.js';
import { startFinalizeRunBackground } from '../finalize/trigger-run.js';
import {
  checkPushedBranch,
  githubOrigin,
  hostedOrigin,
  type BranchOrigin,
} from '../session-handoff-origin.js';
import type { PushTarget } from '../../shared/utils/desktopRunnerProtocol.js';
import { desktopRunnerRegistry, type DesktopRunnerRegistry } from './registry.js';
import { queueDesktopWorktreeCleanup } from './worktree-cleanup.js';
import {
  claimDesktopHandoff,
  desktopHandoffInFlight,
  desktopRunnerState,
  desktopRunnerTarget,
  machineLabel,
  releaseDesktopHandoff,
  type DesktopRunnerTarget,
} from './session-runner.js';

export interface DesktopHandoffOptions {
  registry?: Pick<
    DesktopRunnerRegistry,
    'getRunner' | 'supports' | 'requestPush' | 'requestFinalizeGit' | 'on' | 'off'
  > &
    Partial<Pick<DesktopRunnerRegistry, 'requestReviewDiff'>>;
  ownerOf?: (sessionId: string) => string | null;
  startFinalize?: typeof startFinalizeRunBackground;
  /** Where the pushed branch must be: the hosted repo, or GitHub. */
  originFor?: (project: Project, userId: string) => Promise<BranchOrigin>;
  removeWorktree?: (path: string) => Promise<unknown>;
  /** Ask the machine to remove its worktree once the Hub adopted the session. */
  queueCleanup?: typeof queueDesktopWorktreeCleanup;
  pushTimeoutMs?: number;
  /** Runs the machine half of Finalize (tests inject a stub). */
  runLocal?: typeof runDesktopFinalize;
  /** Passed to the machine half (offline hold, git step timeout). */
  local?: Pick<
    DesktopFinalizeOptions,
    'registry' | 'holdMs' | 'gitTimeoutMs' | 'buildDeps' | 'runFinalize'
  >;
}

export type DesktopHandoffStart =
  | { ok: true; message: string; local?: boolean }
  | { ok: false; status: 400 | 403 | 409; error: string; message: string };

/** Push to the Hub's own git host when it hosts the project, else to GitHub through `origin`. */
export function desktopHandoffPushTarget(project: Project): PushTarget | null {
  if (isAgentHubHosted(project)) return hostedRepoExists(project.id) ? 'hub' : null;
  return githubRepoOfProject(project) ? 'origin' : null;
}

export async function defaultOriginFor(project: Project, userId: string): Promise<BranchOrigin> {
  if (isAgentHubHosted(project)) return hostedOrigin(project.id);
  const ref = githubRepoOfProject(project);
  if (!ref) throw new Error('The project names no git repo the Hub can read.');
  return githubOrigin(`${ref.owner}/${ref.repo}`, userId);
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

function broadcastSession(deps: RouteDeps, sessionId: string, project: Project): void {
  const row = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (row) {
    deps.broadcast({
      type: 'session-updated',
      session: enrichSessionForClient(row, deps.stmts, project),
    });
  }
}

/**
 * The branches a hand-off or move must never push the session's work onto:
 * the default branch and the session's effective PR target, including one
 * inherited from its card or epic. The one place they are worked out.
 */
export function branchesNeverPushedTo(
  stmts: Pick<RouteDeps['stmts'], 'getKanbanCardBySession' | 'getKanbanEpic'>,
  session: Pick<SessionRow, 'id' | 'pr_base_branch'>,
  defaultBranch: string,
): string[] {
  const base = resolveSessionPrBaseBranch(stmts, session) ?? '';
  return [...new Set([defaultBranch, base])].filter(Boolean);
}

export function forwardedNote(args: {
  machine: string;
  branch: string;
  headSha: string;
  /** The machine approved this run's review; the Hub goes on to checks. */
  approvedLocally?: boolean;
}): string {
  const next = args.approvedLocally
    ? `which is starting checks. ${args.machine} approved the review; the Hub reviews again only if the head changes.`
    : 'which is starting Finalize.';
  return [
    `**Forwarded to the Hub from ${args.machine}.**`,
    '',
    `Branch \`${args.branch}\` at \`${args.headSha.slice(0, 12)}\` now runs on the Hub, ${next} ` +
      'Messages from here on run on the Hub, from any device. The machine removes its worktree for this session, keeping it if it has uncommitted changes.',
  ].join('\n');
}

/**
 * Start the hand-off for a person's Finalize click. Answers at once: refusals
 * that need no git work come back here, the rest runs in the background and
 * reports in the session stream.
 */
export function startDesktopFinalizeHandoff(
  deps: RouteDeps,
  args: {
    project: Project;
    card: KanbanCardRow;
    session: SessionRow;
    /** The signed-in caller; null for the identity-less global key. */
    userId: string | null;
    /** The desktop machine the caller's client says it is on. */
    clientMachineId: string | null;
    /** The phases asked for: `review` stays on the machine, `checks` needs the Hub. */
    mode?: FinalizeRunMode;
    /** Review with another engine: run this review with it, and keep it for the machine if asked. */
    reviewerEngine?: { engine: string; remember: boolean } | null;
  },
  opts: DesktopHandoffOptions = {},
): DesktopHandoffStart {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const { project, session } = args;
  const target = desktopRunnerTarget(session);
  if (!target) {
    return { ok: false, status: 400, error: 'not_desktop_run', message: 'Not a desktop session.' };
  }
  const owner = (opts.ownerOf ?? getSessionOwner)(session.id);
  if (!args.userId || !owner || args.userId !== owner) {
    return {
      ok: false,
      status: 403,
      error: 'desktop_run_session',
      message: `This session runs on ${machineLabel(target)}. Only its owner can hand it off to the Hub.`,
    };
  }
  // Review with another engine reruns a review that already ran on the
  // machine, and runs on it again: the owner may pick from any device (the
  // phone, a browser), as their own automation may start it. Everything else
  // starts from the desktop app on the machine.
  const engineRetryOnMachine =
    !!args.reviewerEngine &&
    (args.mode ?? 'full') !== 'checks' &&
    registry.supports(owner, target.machineId, 'finalize-local') &&
    registry.supports(owner, target.machineId, 'review-turn');
  if (args.clientMachineId !== target.machineId && !engineRetryOnMachine) {
    return {
      ok: false,
      status: 409,
      error: 'desktop_run_wrong_machine',
      message: `This session runs on ${machineLabel(target)}. Start Finalize from the desktop app there.`,
    };
  }
  const pushTarget = desktopHandoffPushTarget(project);
  if (!pushTarget) {
    return {
      ok: false,
      status: 400,
      error: 'no_git_host',
      message:
        'The project is not hosted on this Hub and names no GitHub repo, so there is nowhere to push the branch.',
    };
  }
  if (!registry.getRunner(owner, target.machineId)) {
    return {
      ok: false,
      status: 409,
      error: 'desktop_runner_offline',
      message: `${machineLabel(target)} is not connected. Open the Agent Hub desktop app there and try again.`,
    };
  }
  if (!registry.supports(owner, target.machineId, 'session-handoff')) {
    return {
      ok: false,
      status: 409,
      error: 'desktop_runner_unsupported',
      message: `The desktop app on ${machineLabel(target)} is too old to hand sessions off to the Hub. Update it and try again.`,
    };
  }
  if (deps.activeProcesses?.has(session.id)) {
    return {
      ok: false,
      status: 409,
      error: 'turn_running',
      message: 'A turn is running in this session. Wait for it to finish, then start Finalize.',
    };
  }
  if (desktopFinalizeInFlight(session.id)) {
    return {
      ok: false,
      status: 409,
      error: 'finalize_in_progress',
      message: `Finalize is already running for this session on ${machineLabel(target)}.`,
    };
  }

  const mode = args.mode ?? 'full';
  const local =
    mode !== 'checks' &&
    registry.supports(owner, target.machineId, 'finalize-local') &&
    registry.supports(owner, target.machineId, 'review-turn');
  if (local) {
    if (!claimDesktopFinalize(session.id)) {
      return {
        ok: false,
        status: 409,
        error: 'finalize_in_progress',
        message: `Finalize is already running for this session on ${machineLabel(target)}.`,
      };
    }
    const message = `Finalize is running on ${machineLabel(target)}: rebase and review run there, and the session moves to the Hub only after the reviewer approves.`;
    postNote(deps, session.id, message);
    launchDesktopFinalize(
      deps,
      {
        project,
        card: args.card,
        session,
        owner,
        target,
        pushTarget,
        mode: mode === 'review' ? 'review' : 'full',
        triggerSource: 'ui_button',
        ...(args.reviewerEngine ? { reviewerEngine: args.reviewerEngine } : {}),
      },
      opts,
    );
    return { ok: true, message, local: true };
  }

  if (!claimDesktopHandoff(session.id)) {
    return {
      ok: false,
      status: 409,
      error: 'handoff_in_progress',
      message: 'This session is already being handed off to the Hub.',
    };
  }
  const message =
    mode === 'checks'
      ? `Handing this session off to the Hub: ${machineLabel(target)} is pushing its branch.`
      : `Handing this session off to the Hub: ${machineLabel(target)} is pushing its branch. The desktop app there cannot run Finalize reviews on the machine, so the Hub reviews it. Update the app to review on ${machineLabel(target)}.`;
  postNote(deps, session.id, message);
  void runDesktopFinalizeHandoff(
    deps,
    { ...args, userId: owner, target, pushTarget },
    // A checks-only press stays checks-only on the Hub.
    { ...opts, mode },
  ).finally(() => releaseDesktopHandoff(session.id));
  return { ok: true, message };
}

/**
 * Run the machine half of Finalize in the background (the caller holds the
 * `claimDesktopFinalize` claim; it is released when the run settles), then
 * hand off after an approval the level carries on from.
 */
function launchDesktopFinalize(
  deps: RouteDeps,
  args: {
    project: Project;
    card: KanbanCardRow;
    session: SessionRow;
    owner: string;
    target: DesktopRunnerTarget;
    pushTarget: PushTarget;
    mode: 'full' | 'review';
    triggerSource: 'ui_button' | 'agent_block';
    /** Set for automation: why it may no longer act, checked before each step. */
    automationGate?: (forPush?: boolean) => string | null;
    reviewerEngine?: { engine: string; remember: boolean } | null;
  },
  opts: DesktopHandoffOptions,
): void {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const { project, session, owner, target, pushTarget } = args;
  void (opts.runLocal ?? runDesktopFinalize)(
    deps,
    {
      project,
      card: args.card,
      session,
      ownerUserId: owner,
      target,
      pushTarget,
      mode: args.mode,
      triggerSource: args.triggerSource,
      ...(args.automationGate ? { automated: true, automationGate: args.automationGate } : {}),
      ...(args.reviewerEngine ? { reviewerEngine: args.reviewerEngine } : {}),
    },
    {
      ...(opts.local ?? {}),
      registry: opts.local?.registry ?? registry,
      defaultBranch: async () =>
        (await (opts.originFor ?? defaultOriginFor)(project, owner)).defaultBranch,
      handoff: async ({ approvalRunId }) => {
        if (!claimDesktopHandoff(session.id)) {
          postNote(deps, session.id, 'This session is already being handed off to the Hub.');
          return;
        }
        try {
          postNote(
            deps,
            session.id,
            `Handing this session off to the Hub: ${machineLabel(target)} is pushing its branch.`,
          );
          const current =
            (deps.stmts.getSession.get(session.id) as SessionRow | undefined) ?? session;
          await runDesktopFinalizeHandoff(
            deps,
            {
              project,
              card: args.card,
              session: current,
              userId: owner,
              target,
              pushTarget,
            },
            {
              ...opts,
              registry,
              localApprovalRunId: approvalRunId,
              triggerSource: args.triggerSource,
              ...(args.automationGate ? { automationGate: args.automationGate } : {}),
            },
          );
        } finally {
          releaseDesktopHandoff(session.id);
        }
      },
    },
  )
    .catch((err: unknown) => {
      console.warn(
        `[desktop-finalize] session=${session.id} threw: ${err instanceof Error ? err.message : String(err)}`,
      );
    })
    .finally(() => releaseDesktopFinalize(session.id));
}

/**
 * Start Finalize again after a dispute ruling on a desktop-run session: the
 * run goes back to the machine, acting for the session's owner. Refuses when
 * the machine's app cannot run Finalize there.
 */
export function restartDesktopFinalizeForRuling(
  deps: RouteDeps,
  args: { project: Project; card: KanbanCardRow; session: SessionRow },
  opts: DesktopHandoffOptions = {},
): { ok: true; runId: string; status: string } | { ok: false; error: string; message: string } {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const target = desktopRunnerTarget(args.session);
  const owner = (opts.ownerOf ?? getSessionOwner)(args.session.id);
  if (!target || !owner) {
    return { ok: false, error: 'not_desktop_run', message: 'Not a desktop session.' };
  }
  const pushTarget = desktopHandoffPushTarget(args.project);
  if (!pushTarget) {
    return {
      ok: false,
      error: 'no_git_host',
      message: 'The project names no git repo to push the branch to.',
    };
  }
  if (
    registry.getRunner(owner, target.machineId) &&
    !registry.supports(owner, target.machineId, 'finalize-local')
  ) {
    return {
      ok: false,
      error: 'desktop_runner_unsupported',
      message: `The desktop app on ${machineLabel(target)} is too old to run Finalize there. Update it, then start Finalize from it.`,
    };
  }
  if (!claimDesktopFinalize(args.session.id)) {
    return {
      ok: false,
      error: 'finalize_in_progress',
      message: `Finalize is already running for this session on ${machineLabel(target)}.`,
    };
  }
  postNote(
    deps,
    args.session.id,
    `Finalize is running again on ${machineLabel(target)} after the ruling.`,
  );
  launchDesktopFinalize(
    deps,
    { ...args, owner, target, pushTarget, mode: 'full', triggerSource: 'agent_block' },
    opts,
  );
  return { ok: true, runId: '', status: 'finalizing_local' };
}

export type DesktopAutomationStart =
  | { ok: true }
  | { ok: false; reason: DesktopAutomationRefusal | 'busy'; message: string };

export type DesktopAutomationRefusal =
  | 'not_desktop_run'
  | 'manual'
  | 'no_owner'
  | 'level_not_owners'
  | 'automation_off'
  | 'desktop_runner_unsupported'
  | 'no_git_host';

/**
 * Whether Finalize automation may act on this session right now, read from
 * the live row and the connected machine. The one permission check for
 * automated Finalize: launch calls it, and so does every later step that
 * would act on the machine or push (`automationGate`), since the level, its
 * setter, the owner or the machine's switch can change while a run waits.
 * `detail` reads after "Finalize automation did not start: " or "stopped: ".
 * A machine that is offline passes: the step waiting for it asks again.
 */
export function desktopAutomationRefusal(
  deps: Pick<RouteDeps, 'stmts'>,
  sessionId: string,
  opts: Pick<DesktopHandoffOptions, 'registry' | 'ownerOf'> & {
    expectedOwner?: string;
    /** About to push: the level must be one that pushes, not only reviews. */
    forPush?: boolean;
  } = {},
): { reason: DesktopAutomationRefusal; detail: string } | null {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const session = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  const target = session && !session.deleted_at ? desktopRunnerTarget(session) : null;
  if (!session || !target) {
    return { reason: 'not_desktop_run', detail: 'the session no longer runs on a machine.' };
  }
  const machine = machineLabel(target);
  const level = resolveSessionFinalizeAutomation(session);
  if (!shouldAutoStartFinalize(level)) {
    return { reason: 'manual', detail: 'the session is at Build.' };
  }
  if (opts.forPush && !shouldAutoPushAfterReady(level)) {
    return {
      reason: 'manual',
      detail: `the session is at ${finalizeAutomationLabel(level)}, which stops after review.`,
    };
  }
  const owner = (opts.ownerOf ?? getSessionOwner)(session.id);
  if (!owner) {
    return { reason: 'no_owner', detail: `this session runs on ${machine} and has no owner.` };
  }
  if (opts.expectedOwner && owner !== opts.expectedOwner) {
    return { reason: 'no_owner', detail: 'the session changed owner.' };
  }
  const setBy = finalizeLevelSetBy(deps.stmts, session);
  if (setBy !== owner) {
    return {
      reason: 'level_not_owners',
      detail: setBy
        ? `this session runs on ${machine}, and someone other than its owner set its Finalize level. The owner can set the level again, or press Finalize.`
        : `this session runs on ${machine}, and the Hub cannot tell that its owner set its Finalize level. The owner can set the level again, or press Finalize.`,
    };
  }
  const state = desktopRunnerState(owner, target, registry as DesktopRunnerRegistry);
  if (state.online && !state.automatedTurnsAllowed) {
    return {
      reason: 'automation_off',
      detail: `automated turns are turned off in the desktop app on ${machine}. Press Finalize to run it yourself.`,
    };
  }
  return null;
}

/**
 * Start Finalize from automation when a turn on the owner's machine ended:
 * the same machine flow a person's press runs, acting for the owner. It may
 * run only while `desktopAutomationRefusal` passes, checked here and again
 * before each later machine step and the push. A machine that is offline
 * does not stop it: the run waits for it to reconnect, with a note, and
 * fails cleanly when the hold runs out. Refusals that hold across turns are
 * posted once.
 */
export function startDesktopFinalizeForAutomation(
  deps: RouteDeps,
  args: { project: Project; card: KanbanCardRow; session: SessionRow },
  opts: DesktopHandoffOptions = {},
): DesktopAutomationStart {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const { project, card, session } = args;
  const target = desktopRunnerTarget(session);
  if (!target) {
    return { ok: false, reason: 'not_desktop_run', message: 'Not a desktop session.' };
  }
  const machine = machineLabel(target);
  const level = resolveSessionFinalizeAutomation(session);
  if (!shouldAutoStartFinalize(level)) {
    return { ok: false, reason: 'manual', message: 'The session is at Build.' };
  }
  const refuse = (reason: DesktopAutomationRefusal, message: string): DesktopAutomationStart => {
    postAutomatedNoteOnce(deps, session.id, message);
    return { ok: false, reason, message };
  };
  const refusal = desktopAutomationRefusal(deps, session.id, opts);
  if (refusal) {
    return refuse(refusal.reason, `Finalize automation did not start: ${refusal.detail}`);
  }
  const owner = (opts.ownerOf ?? getSessionOwner)(session.id)!;
  const pushTarget = desktopHandoffPushTarget(project);
  if (!pushTarget) {
    return refuse(
      'no_git_host',
      'Finalize automation did not start: the project is not hosted on this Hub and names no GitHub repo, so there is nowhere to push the branch.',
    );
  }
  if (
    registry.getRunner(owner, target.machineId) &&
    !(
      registry.supports(owner, target.machineId, 'finalize-local') &&
      registry.supports(owner, target.machineId, 'review-turn')
    )
  ) {
    return refuse(
      'desktop_runner_unsupported',
      `Finalize automation did not start: the desktop app on ${machine} is too old to run Finalize there. Update it, or press Finalize.`,
    );
  }
  if (
    deps.activeProcesses?.has(session.id) ||
    desktopHandoffInFlight(session.id) ||
    !claimDesktopFinalize(session.id)
  ) {
    return { ok: false, reason: 'busy', message: 'A turn or Finalize is already running.' };
  }
  launchDesktopFinalize(
    deps,
    {
      project,
      card,
      session,
      owner,
      target,
      pushTarget,
      mode: 'full',
      triggerSource: 'agent_block',
      automationGate: (forPush?: boolean) =>
        desktopAutomationRefusal(deps, session.id, { ...opts, expectedOwner: owner, forPush })
          ?.detail ?? null,
    },
    opts,
  );
  return { ok: true };
}

class HandoffFailure extends Error {}

export function movedToHubNote(args: { machine: string; branch: string; headSha: string }): string {
  return [
    `**Moved to the Hub from ${args.machine}.**`,
    '',
    `Branch \`${args.branch}\` at \`${args.headSha.slice(0, 12)}\` now runs on the Hub. ` +
      'Messages from here on run on the Hub, from any device. The machine removes its worktree for this session, keeping it if it has uncommitted changes.',
  ].join('\n');
}

/** The background part. Exported for tests; resolves once the hand-off settled. */
export async function runDesktopFinalizeHandoff(
  deps: RouteDeps,
  args: {
    project: Project;
    /** Null for a move without Finalize when the session has no card. */
    card: KanbanCardRow | null;
    session: SessionRow;
    userId: string;
    target: DesktopRunnerTarget;
    pushTarget: PushTarget;
  },
  opts: DesktopHandoffOptions & {
    /** The machine run that approved the branch; the Hub run may reuse it. */
    localApprovalRunId?: string | null;
    /** The phases the person asked for; the Hub run uses them. Default `full`. */
    mode?: FinalizeRunMode;
    /** Recorded on the Hub run. Default `ui_button`. */
    triggerSource?: 'ui_button' | 'agent_block';
    /** Set for automation: why it may no longer act; checked right before the push. */
    automationGate?: (forPush?: boolean) => string | null;
    /**
     * The owner moved the session to the Hub: no Finalize starts, and a
     * branch with no commits past its base is fine.
     */
    moveOnly?: boolean;
    /** Called instead of failing when the machine answers that it has no folder for the session. */
    onNoFolder?: () => Promise<void>;
  } = {},
): Promise<void> {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const { stmts } = deps;
  const { project, session, target, userId } = args;
  const machine = machineLabel(target);
  let provisioning = false;
  let adopted = false;
  let branch = '';
  let headSha = '';
  // The row as it was before the flip, which clears the runner columns.
  let beforeFlip: SessionRow | undefined;
  try {
    // Resolved before the push: the machine must refuse a push that would land
    // on the default or base branch, since that publishes the work unreviewed.
    const origin = await (opts.originFor ?? defaultOriginFor)(project, userId);
    const baseBranch = resolveSessionPrBaseBranch(stmts, session);
    const protectedBranches = branchesNeverPushedTo(stmts, session, origin.defaultBranch);
    // Read right before the push, after the awaits above: the level may have
    // dropped to one that only reviews, or the machine's switch gone off.
    const blocked = opts.automationGate?.(true);
    if (blocked) {
      throw new HandoffFailure(`Finalize automation did not push the branch: ${blocked}`);
    }
    const pushed = await registry.requestPush(
      userId,
      target.machineId,
      {
        sessionId: session.id,
        remoteProjectId: project.id,
        target: args.pushTarget,
        protectedBranches,
      },
      opts.pushTimeoutMs,
    );
    // The machine says it never opened a folder for the session: there is
    // nothing to push, and the caller (a move) takes it from here.
    if (!pushed.ok && pushed.code === 'no_worktree' && opts.onNoFolder) {
      await opts.onNoFolder();
      return;
    }
    if (!pushed.ok) throw new HandoffFailure(`${machine} did not push: ${pushed.message}`);
    ({ branch, headSha } = pushed);

    const verdict = await checkPushedBranch(origin, { branch, headSha, baseBranch });
    if ('status' in verdict && !(opts.moveOnly && verdict.error === 'empty_branch')) {
      throw new HandoffFailure(verdict.message ?? verdict.error);
    }

    // Still desktop-run while the clone runs: turns are held by the claim.
    const current = stmts.getSession.get(session.id) as SessionRow | undefined;
    if (
      !current ||
      current.deleted_at ||
      desktopRunnerTarget(current)?.machineId !== target.machineId
    ) {
      throw new HandoffFailure('The session changed while it was being handed off.');
    }
    beforeFlip = current;
    if (!deps.provisionSessionWorkspace) {
      throw new HandoffFailure('Workspace provisioning is not available on this Hub.');
    }
    provisioning = true;
    stmts.updateSessionWorktree.run(1, session.id);
    stmts.setSessionWorktreeCheckoutBranch.run(branch, session.id);
    await deps.provisionSessionWorkspace(session.id);
    const provisioned = stmts.getSession.get(session.id) as SessionRow | undefined;
    if (!provisioned?.worktree_path) {
      throw new HandoffFailure('The Hub could not create the session worktree.');
    }
    if (provisioned.worktree_branch !== branch) {
      throw new HandoffFailure(
        `The Hub worktree is on "${provisioned.worktree_branch ?? 'no branch'}" instead of the pushed branch "${branch}".`,
      );
    }
    const io = await sessionWorktreeIoFor(session.id, provisioned.worktree_path);
    const head = await io.git(['rev-parse', 'HEAD'], { timeoutMs: 30_000 });
    const checkedOut = head.exitCode === 0 ? head.stdout.trim() : '';
    if (checkedOut !== headSha) {
      throw new HandoffFailure(
        `The Hub checked out ${checkedOut.slice(0, 12) || 'no commit'} but ${machine} pushed ${headSha.slice(0, 12)}. The branch moved; start Finalize again.`,
      );
    }

    const noteId = uuidv4();
    getDb().transaction(() => {
      const res = stmts.adoptDesktopRunSession.run(session.id, target.machineId);
      if (res.changes !== 1) {
        throw new HandoffFailure('The session changed while it was being handed off.');
      }
      stmts.addMessage.run(
        noteId,
        session.id,
        'system',
        opts.moveOnly
          ? movedToHubNote({ machine, branch, headSha })
          : forwardedNote({ machine, branch, headSha, approvedLocally: !!opts.localApprovalRunId }),
        null,
        null,
        null,
        JSON.stringify({
          desktopHandoff: {
            machine,
            branch,
            headSha,
            ...(opts.moveOnly ? { moved: true } : {}),
            ...(opts.localApprovalRunId ? { approvalRunId: opts.localApprovalRunId } : {}),
          },
        }),
        null,
        null,
        null,
      );
      stmts.touchSession.run(session.id);
      // The Hub has the work now: the card no longer waits for a Finalize
      // press. Kept until here so a failed hand-off leaves the worker's
      // reminder and its released machine slot as they were.
      if (args.card) {
        stmts.setKanbanCardMachineWait?.run(null, null, args.card.id);
        stmts.setKanbanCardMachineWaitOwner?.run(null, null, null, args.card.id);
      }
    })();
    adopted = true;
    if (args.card?.machine_wait) deps.broadcast({ type: 'kanban_update', projectId: project.id });
    // Only now: a hand-off that failed anywhere above leaves the laptop alone.
    (opts.queueCleanup ?? queueDesktopWorktreeCleanup)(beforeFlip, 'handoff', {
      pushedSha: headSha,
      remoteProjectId: project.id,
    });
    const noteRow = stmts.getMessageById.get(noteId) as MessageRow | undefined;
    if (noteRow) deps.broadcast({ type: 'message', sessionId: session.id, message: noteRow });
    broadcastSession(deps, session.id, project);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[desktop-handoff] session=${session.id} failed: ${message}`);
    if (provisioning && !adopted) await rollback(deps, session.id, project, opts);
    postNote(
      deps,
      session.id,
      `${opts.moveOnly ? 'Move' : 'Hand-off'} to the Hub failed: ${message} The session still runs on ${machine}.`,
    );
    return;
  }

  if (opts.moveOnly || !args.card) return;
  const adoptedRow = stmts.getSession.get(session.id) as SessionRow;
  try {
    const started = await (opts.startFinalize ?? startFinalizeRunBackground)(deps, {
      project,
      card: args.card,
      session: adoptedRow,
      triggerSource: opts.triggerSource ?? 'ui_button',
      triggeredByUserId: userId,
      // The branch is already pushed, so judge the net diff against base.
      allowPushedHead: true,
      localApprovalRunId: opts.localApprovalRunId ?? null,
      ...(opts.mode ? { mode: opts.mode } : {}),
    });
    if (!started.ok && !(started.error === 'ready_to_push' && started.runId)) {
      postNote(
        deps,
        session.id,
        `The session is on the Hub, but Finalize did not start: ${started.message ?? started.error}`,
      );
    }
  } catch (err) {
    postNote(
      deps,
      session.id,
      `The session is on the Hub, but Finalize did not start: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Undo the provisioning columns and remove a clone made for a hand-off that failed. */
async function rollback(
  deps: RouteDeps,
  sessionId: string,
  project: Project,
  opts: DesktopHandoffOptions,
): Promise<void> {
  const { stmts } = deps;
  const row = stmts.getSession.get(sessionId) as SessionRow | undefined;
  const clone = row?.worktree_path ?? null;
  stmts.updateSessionWorktreePath.run(null, null, sessionId);
  stmts.setSessionWorktreeCheckoutBranch.run(null, sessionId);
  stmts.updateSessionWorktree.run(0, sessionId);
  if (clone && clone !== project.cwd) {
    try {
      await (opts.removeWorktree ?? removeWorkspaceAsync)(clone);
    } catch (err) {
      console.warn(
        `[desktop-handoff] could not remove ${clone}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
