/**
 * Finalize on a desktop-run session: where it starts, and the move to the Hub.
 *
 * A person presses Finalize on the owning machine. With an app that runs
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
  releaseDesktopFinalize,
  runDesktopFinalize,
  type DesktopFinalizeOptions,
} from '../finalize/desktop-finalize.js';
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
  desktopRunnerTarget,
  machineLabel,
  releaseDesktopHandoff,
  type DesktopRunnerTarget,
} from './session-runner.js';

export interface DesktopHandoffOptions {
  registry?: Pick<
    DesktopRunnerRegistry,
    'getRunner' | 'supports' | 'requestPush' | 'requestFinalizeGit' | 'on' | 'off'
  >;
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
            { ...opts, registry, localApprovalRunId: approvalRunId },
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

class HandoffFailure extends Error {}

/** The background part. Exported for tests; resolves once the hand-off settled. */
export async function runDesktopFinalizeHandoff(
  deps: RouteDeps,
  args: {
    project: Project;
    card: KanbanCardRow;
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
    const baseBranch = session.pr_base_branch?.trim() || null;
    const protectedBranches = [...new Set([origin.defaultBranch, baseBranch ?? ''])].filter(
      Boolean,
    );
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
    if (!pushed.ok) throw new HandoffFailure(`${machine} did not push: ${pushed.message}`);
    ({ branch, headSha } = pushed);

    const verdict = await checkPushedBranch(origin, { branch, headSha, baseBranch });
    if ('status' in verdict) throw new HandoffFailure(verdict.message ?? verdict.error);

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
        forwardedNote({ machine, branch, headSha, approvedLocally: !!opts.localApprovalRunId }),
        null,
        null,
        null,
        JSON.stringify({
          desktopHandoff: {
            machine,
            branch,
            headSha,
            ...(opts.localApprovalRunId ? { approvalRunId: opts.localApprovalRunId } : {}),
          },
        }),
        null,
        null,
        null,
      );
      stmts.touchSession.run(session.id);
    })();
    adopted = true;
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
      `Hand-off to the Hub failed: ${message} The session still runs on ${machine}.`,
    );
    return;
  }

  const adoptedRow = stmts.getSession.get(session.id) as SessionRow;
  try {
    const started = await (opts.startFinalize ?? startFinalizeRunBackground)(deps, {
      project,
      card: args.card,
      session: adoptedRow,
      triggerSource: 'ui_button',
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
