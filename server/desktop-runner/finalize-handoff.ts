/**
 * Finalize on a desktop-run session: the move to the Hub.
 *
 * A person presses Finalize on the owning machine, or Finalize automation
 * starts it when a turn there ends at a level above Build
 * (`startDesktopFinalizeForAutomation`). Either way the session moves to the
 * Hub at once and the Hub runs the whole Finalize pipeline (rebase, review,
 * review fixes, checks, push, merge) at the chosen level. Nothing of Finalize
 * runs on the machine, whatever capabilities its app reports. The on-demand
 * Review button is separate and still runs on the machine.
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
  finalizeAutomationLabel,
  resolveSessionFinalizeAutomation,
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
import { beginFinalizeForSession } from '../on-demand-review/finalize-hook.js';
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
  desktopRunnerState,
  desktopRunnerTarget,
  machineLabel,
  releaseDesktopHandoff,
  type DesktopRunnerTarget,
} from './session-runner.js';

export interface DesktopHandoffOptions {
  registry?: Pick<DesktopRunnerRegistry, 'getRunner' | 'supports' | 'requestPush' | 'on' | 'off'> &
    Partial<Pick<DesktopRunnerRegistry, 'requestReviewDiff' | 'requestFinalizeGit'>>;
  ownerOf?: (sessionId: string) => string | null;
  startFinalize?: typeof startFinalizeRunBackground;
  /** Where the pushed branch must be: the hosted repo, or GitHub. */
  originFor?: (project: Project, userId: string) => Promise<BranchOrigin>;
  removeWorktree?: (path: string) => Promise<unknown>;
  /** Ask the machine to remove its worktree once the Hub adopted the session. */
  queueCleanup?: typeof queueDesktopWorktreeCleanup;
  pushTimeoutMs?: number;
}

export type DesktopHandoffStart =
  | { ok: true; message: string }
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

export function forwardedNote(args: { machine: string; branch: string; headSha: string }): string {
  return [
    `**Forwarded to the Hub from ${args.machine}.**`,
    '',
    `Branch \`${args.branch}\` at \`${args.headSha.slice(0, 12)}\` now runs on the Hub, which is starting Finalize. ` +
      'Messages from here on run on the Hub, from any device. The machine removes its worktree for this session, keeping it if it has uncommitted changes.',
  ].join('\n');
}

function handingOffNote(target: DesktopRunnerTarget): string {
  return `Handing this session off to the Hub: ${machineLabel(target)} is pushing its branch. The Hub runs Finalize from there.`;
}

/**
 * True when the machine reports no changes on the session branch against the
 * base. Anything it cannot answer counts as work: the hand-off then reports it.
 */
async function nothingToShip(
  registry: NonNullable<DesktopHandoffOptions['registry']>,
  req: {
    ownerUserId: string;
    machineId: string;
    sessionId: string;
    remoteProjectId: string;
    baseBranch: string;
  },
): Promise<boolean> {
  if (!registry.requestReviewDiff) return false;
  if (!registry.supports(req.ownerUserId, req.machineId, 'review-turn')) return false;
  const outcome = await registry.requestReviewDiff(req.ownerUserId, req.machineId, {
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

/** The commit checked out in the session's folder on its machine; null when it cannot say. */
export async function readDesktopSessionHead(
  deps: Pick<RouteDeps, 'stmts'>,
  { project, session }: { project: Project; session: SessionRow },
  opts: Pick<DesktopHandoffOptions, 'registry' | 'ownerOf'> = {},
): Promise<string | null> {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const target = desktopRunnerTarget(session);
  const owner = (opts.ownerOf ?? getSessionOwner)(session.id);
  if (!target || !owner || !registry.requestFinalizeGit) return null;
  const outcome = await registry.requestFinalizeGit(
    owner,
    target.machineId,
    {
      sessionId: session.id,
      remoteProjectId: project.id,
      op: 'status',
      // The frame needs a base; reading the status does not use it.
      baseBranch: resolveSessionPrBaseBranch(deps.stmts, session) ?? 'main',
    },
    30_000,
  );
  return outcome.ok ? outcome.state.headSha || null : null;
}

/**
 * Run the hand-off in the background. The caller holds the
 * `claimDesktopHandoff` claim; it is released when the hand-off settles. While
 * it runs, Finalize holds the on-demand review exclusion for the session, so a
 * review on the machine is cancelled and none starts until the Hub run does.
 */
function launchHandoff(
  deps: RouteDeps,
  args: {
    project: Project;
    card: KanbanCardRow;
    session: SessionRow;
    owner: string;
    target: DesktopRunnerTarget;
    pushTarget: PushTarget;
    mode: FinalizeRunMode;
    triggerSource: 'ui_button' | 'agent_block';
    /** Set for automation: why it may no longer act, checked right before the push. */
    automationGate?: () => string | null;
    reviewerEngine?: string | null;
    /** Open a new run even when one already finished on this commit. */
    freshRun?: boolean;
  },
  opts: DesktopHandoffOptions,
): Promise<void> {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const { project, session, owner, target } = args;
  const releaseReviews = beginFinalizeForSession(session.id);
  const body = async () => {
    if (args.automationGate) {
      // Automation runs at every turn end: a branch with nothing on it stays
      // on the machine quietly instead of failing a hand-off each turn.
      const baseBranch =
        resolveSessionPrBaseBranch(deps.stmts, session) ??
        (await (opts.originFor ?? defaultOriginFor)(project, owner)).defaultBranch;
      const nothing = await nothingToShip(registry, {
        ownerUserId: owner,
        machineId: target.machineId,
        sessionId: session.id,
        remoteProjectId: project.id,
        baseBranch,
      });
      if (nothing) {
        console.log(
          `[desktop-handoff] session=${session.id} automation skipped: no changes against ${baseBranch}`,
        );
        return;
      }
    }
    lastAutomatedNote.delete(session.id);
    postNote(deps, session.id, handingOffNote(target));
    const current = (deps.stmts.getSession.get(session.id) as SessionRow | undefined) ?? session;
    await runDesktopFinalizeHandoff(
      deps,
      {
        project,
        card: args.card,
        session: current,
        userId: owner,
        target,
        pushTarget: args.pushTarget,
      },
      {
        ...opts,
        registry,
        mode: args.mode,
        triggerSource: args.triggerSource,
        ...(args.automationGate ? { automationGate: args.automationGate } : {}),
        ...(args.reviewerEngine ? { reviewerEngine: args.reviewerEngine } : {}),
        ...(args.freshRun ? { freshRun: true } : {}),
      },
    );
  };
  return body()
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[desktop-handoff] session=${session.id} threw: ${message}`);
      postNote(
        deps,
        session.id,
        `Hand-off to the Hub failed: ${message} The session still runs on ${machineLabel(target)}.`,
      );
    })
    .finally(() => {
      releaseReviews();
      releaseDesktopHandoff(session.id);
    });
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
    /** The phases asked for; the Hub run uses them. */
    mode?: FinalizeRunMode;
    /** Review with another engine: the Hub run reviews with this engine. */
    reviewerEngine?: string | null;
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
  if (args.clientMachineId !== target.machineId) {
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
  if (!claimDesktopHandoff(session.id)) {
    return {
      ok: false,
      status: 409,
      error: 'handoff_in_progress',
      message: 'This session is already being handed off to the Hub.',
    };
  }
  void launchHandoff(
    deps,
    {
      project,
      card: args.card,
      session,
      owner,
      target,
      pushTarget,
      mode: args.mode ?? 'full',
      triggerSource: 'ui_button',
      reviewerEngine: args.reviewerEngine ?? null,
    },
    opts,
  );
  return { ok: true, message: handingOffNote(target) };
}

/**
 * Start Finalize again after a dispute ruling on a session that still runs on
 * a machine (a run that started there before Finalize moved to the Hub): the
 * session moves to the Hub, acting for its owner, and the Hub runs Finalize.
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
  if (!registry.getRunner(owner, target.machineId)) {
    return {
      ok: false,
      error: 'desktop_runner_offline',
      message: `${machineLabel(target)} is not connected. Open the Agent Hub desktop app there, then start Finalize from it.`,
    };
  }
  if (!registry.supports(owner, target.machineId, 'session-handoff')) {
    return {
      ok: false,
      error: 'desktop_runner_unsupported',
      message: `The desktop app on ${machineLabel(target)} is too old to hand sessions off to the Hub. Update it, then start Finalize from it.`,
    };
  }
  if (deps.activeProcesses?.has(args.session.id) || !claimDesktopHandoff(args.session.id)) {
    return {
      ok: false,
      error: 'handoff_in_progress',
      message: 'A turn or a hand-off to the Hub is already running for this session.',
    };
  }
  void launchHandoff(
    deps,
    {
      ...args,
      owner,
      target,
      pushTarget,
      mode: 'full',
      triggerSource: 'agent_block',
      // The decision is about a run that ended, often on this same commit.
      freshRun: true,
    },
    opts,
  );
  return { ok: true, runId: '', status: 'handing_off' };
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
  | 'desktop_runner_offline'
  | 'desktop_runner_unsupported'
  | 'no_git_host';

/**
 * Whether Finalize automation may act on this session right now, read from
 * the live row and the connected machine. The one permission check for
 * automated Finalize: launch calls it, and so does the hand-off right before
 * the push (`automationGate`), since the level, its setter, the owner or the
 * machine's switch can change in between.
 * `detail` reads after "Finalize automation did not start: " or "did not push the branch: ".
 */
export function desktopAutomationRefusal(
  deps: Pick<RouteDeps, 'stmts'>,
  sessionId: string,
  opts: Pick<DesktopHandoffOptions, 'registry' | 'ownerOf'> & { expectedOwner?: string } = {},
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
    return { reason: 'manual', detail: `the session is at ${finalizeAutomationLabel(level)}.` };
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
 * the same hand-off a person's press starts, acting for the owner. It may run
 * only while `desktopAutomationRefusal` passes, checked here and again right
 * before the push. Refusals that hold across turns are posted once.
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
  if (!registry.getRunner(owner, target.machineId)) {
    return refuse(
      'desktop_runner_offline',
      `Finalize automation did not start: ${machine} is not connected. It starts when the next turn there ends, or press Finalize in the desktop app.`,
    );
  }
  if (!registry.supports(owner, target.machineId, 'session-handoff')) {
    return refuse(
      'desktop_runner_unsupported',
      `Finalize automation did not start: the desktop app on ${machine} is too old to hand sessions off to the Hub. Update it, or press Finalize.`,
    );
  }
  if (deps.activeProcesses?.has(session.id) || !claimDesktopHandoff(session.id)) {
    return { ok: false, reason: 'busy', message: 'A turn or a hand-off is already running.' };
  }
  void launchHandoff(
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
      automationGate: () =>
        desktopAutomationRefusal(deps, session.id, { ...opts, expectedOwner: owner })?.detail ??
        null,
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

/** Whether the Hub took the session over (the flip), and why not. */
export type DesktopHandoffOutcome =
  | { moved: true; branch: string; headSha: string }
  | { moved: false; message: string };

/** The background part. Resolves once the hand-off settled, with whether the flip happened. */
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
    /** The phases the person asked for; the Hub run uses them. Default `full`. */
    mode?: FinalizeRunMode;
    /** Recorded on the Hub run. Default `ui_button`. */
    triggerSource?: 'ui_button' | 'agent_block';
    /** Set for automation: why it may no longer act; checked right before the push. */
    automationGate?: () => string | null;
    /** Review with another engine: the Hub run reviews with this engine. */
    reviewerEngine?: string | null;
    /** Open a new run even when one already finished on this commit. */
    freshRun?: boolean;
    /**
     * The owner moved the session to the Hub: no Finalize starts, and a
     * branch with no commits past its base is fine.
     */
    moveOnly?: boolean;
    /** Called instead of failing when the machine answers that it has no folder for the session. */
    onNoFolder?: () => Promise<void>;
  } = {},
): Promise<DesktopHandoffOutcome> {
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
    // dropped to Build, or the machine's switch gone off.
    const blocked = opts.automationGate?.();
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
      return { moved: false, message: pushed.message };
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
          : forwardedNote({ machine, branch, headSha }),
        null,
        null,
        null,
        JSON.stringify({
          desktopHandoff: {
            machine,
            branch,
            headSha,
            ...(opts.moveOnly ? { moved: true } : {}),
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
    return { moved: false, message };
  }

  if (opts.moveOnly || !args.card) return { moved: true, branch, headSha };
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
      ...(opts.mode ? { mode: opts.mode } : {}),
      ...(opts.reviewerEngine ? { reviewerEngine: opts.reviewerEngine } : {}),
      ...(opts.freshRun ? { supersedeParked: true } : {}),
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
  return { moved: true, branch, headSha };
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
