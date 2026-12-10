/**
 * Moving a session between the Hub and its owner's machine, without Finalize.
 *
 * To the Hub: the machine pushes the session's branch and the Hub checks it
 * out into its own worktree, the same hand-off Finalize runs
 * (`runDesktopFinalizeHandoff` with `moveOnly`), so nothing about Finalize
 * starts. A session that never opened a folder on the machine has nothing to
 * push and moves at once.
 *
 * To a machine: the Hub pushes its worktree's branch to the project's git
 * host, asks the machine to fetch it into the linked repo (`adopt-branch`;
 * Electron main holds the Hub key), and only then flips the row to
 * desktop-run. The next machine turn opens its worktree on that branch
 * (`checkoutBranch`) and starts a new CLI conversation seeded with the
 * transcript. The Hub clone is removed after the flip. Until the flip any
 * failure leaves the session on the Hub, with the reason in the stream.
 *
 * Only the owner moves a session, from any of their devices: the machine
 * runs the session as its owner either way.
 */
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db.js';
import config from '../config.js';
import type { MessageRow, Project, RouteDeps, SessionRow } from '../types.js';
import type { PushTarget } from '../../shared/utils/desktopRunnerProtocol.js';
import { enrichSessionForClient } from '../session-checkpoint-rewind.js';
import { getSessionOwner } from '../session-ownership.js';
import { sessionWorktreeIoFor } from '../session-worktree-io.js';
import type { SessionWorktreeIo } from '../session-env/worktree-io.js';
import { removeWorkspaceAsync } from '../worktree.js';
import { isAgentHubHosted } from '../native-pr/host.js';
import { githubRepoOfProject } from '../remote-project-link.js';
import {
  autoGitChildEnv,
  resolveAutoGitGithubToken,
  resolveOrgOwnerGithubToken,
} from '../auto-git.js';
import { execGit } from '../finalize/push-and-create-pr.js';
import { assertHostedOriginMatchesProject } from '../finalize/push-and-create-pr-agenthub.js';
import { assertWorktreeOriginMatchesProject } from '../finalize/origin-guard.js';
import { desktopFinalizeInFlight } from '../finalize/desktop-finalize.js';
import {
  releaseSessionWorktreeLock,
  tryAcquireSessionWorktreeLock,
} from '../session-worktree-lock.js';
import { isTurnTailPending } from '../session-turn-tail.js';
import { sessionUsesWorktree } from '../project-mode.js';
import {
  desktopRunnerRegistry,
  holdDesktopSession,
  releaseDesktopSessionHold,
  type DesktopRunnerRegistry,
} from './registry.js';
import { desktopTurnAccess } from './turn-access.js';
import { desktopRunSessionRefusal } from './session-create.js';
import {
  claimDesktopHandoff,
  desktopHandoffInFlight,
  desktopRunnerTarget,
  machineLabel,
  type DesktopRunnerTarget,
  releaseDesktopHandoff,
} from './session-runner.js';
import {
  branchesNeverPushedTo,
  defaultOriginFor,
  desktopHandoffPushTarget,
  runDesktopFinalizeHandoff,
  type DesktopHandoffOptions,
} from './finalize-handoff.js';
import type { BranchOrigin } from '../session-handoff-origin.js';

export type SessionMoveStart =
  | { ok: true; message: string }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string; message: string };

const refuse = (
  status: 400 | 403 | 404 | 409,
  error: string,
  message: string,
): SessionMoveStart => ({ ok: false, status, error, message });

// One claim per session for a move in either direction, held from the
// start until the move settled, cleanup included. It also holds the session
// worktree lock, so the Hub checkout is never changed (turn start, branch
// switch, push, discard, Finalize) while a move checks, pushes, provisions or
// removes it, and a move in the other direction cannot start on top of it.
const movesInFlight = new Map<string, 'hub' | 'machine'>();

/** Take the move claim, or answer why not. Synchronous: nothing can slip in between. */
function claimMove(sessionId: string, direction: 'hub' | 'machine'): SessionMoveStart | null {
  if (movesInFlight.has(sessionId)) {
    return refuse(
      409,
      'move_in_progress',
      'This session is still moving. Wait for that move to finish.',
    );
  }
  if (desktopHandoffInFlight(sessionId) || desktopFinalizeInFlight(sessionId)) {
    return refuse(409, 'move_in_progress', 'This session is moving to the Hub or in Finalize.');
  }
  if (!tryAcquireSessionWorktreeLock(sessionId, 'session-move')) {
    return refuse(
      409,
      'worktree_busy',
      "Something is working in this session's worktree. Wait for it to finish, then move.",
    );
  }
  movesInFlight.set(sessionId, direction);
  // Nothing reaches the session's folder on any machine until the move
  // settled: no terminal, preview, Code view write or Finalize step there.
  holdDesktopSession(sessionId);
  return null;
}

function releaseMove(sessionId: string): void {
  movesInFlight.delete(sessionId);
  releaseDesktopSessionHold(sessionId);
  releaseSessionWorktreeLock(sessionId, 'session-move');
}

/** Whether a move is running for the session, in either direction. */
export function sessionMoveInFlight(sessionId: string): boolean {
  return movesInFlight.has(sessionId);
}

/** A Hub session moving to a machine: its Hub turns are refused until it settles. */
export function sessionMoveToMachineInFlight(sessionId: string): boolean {
  return movesInFlight.get(sessionId) === 'machine';
}

export const SESSION_MOVE_IN_FLIGHT_MESSAGE =
  'This session is moving between Cloud and your computer. Wait for the move to finish.';

export interface SessionMoveOptions extends DesktopHandoffOptions {
  registry?: DesktopHandoffOptions['registry'] &
    Pick<DesktopRunnerRegistry, 'requestAdopt' | 'getRunner' | 'supports'>;
  /** Push the Hub worktree's branch to the project's git host. */
  pushHubBranch?: typeof pushHubSessionBranch;
  /** Stop the Hub preview, shells and session env once the session left. */
  teardownHubRuntime?: (sessionId: string) => Promise<void>;
  adoptTimeoutMs?: number;
}

function postNote(
  deps: Pick<RouteDeps, 'stmts' | 'broadcast'>,
  sessionId: string,
  body: string,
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
    null,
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

function ownerCheck(
  session: SessionRow,
  userId: string | null,
  ownerOf: (id: string) => string | null,
): { owner: string } | SessionMoveStart {
  const owner = ownerOf(session.id);
  if (!userId) {
    return refuse(403, 'sign_in_required', 'Sign in to move a session.');
  }
  if (!owner || owner !== userId) {
    return refuse(403, 'not_owner', 'Only the session owner can move it.');
  }
  return { owner };
}

/**
 * Move a desktop-run session to the Hub. Answers at once; the push and the
 * Hub checkout run in the background and report in the session stream.
 */
export function startMoveToHub(
  deps: RouteDeps,
  args: { project: Project; session: SessionRow; userId: string | null },
  opts: SessionMoveOptions = {},
): SessionMoveStart {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const { project, session } = args;
  const target = desktopRunnerTarget(session);
  if (!target) return refuse(400, 'already_on_hub', 'This session already runs on the Hub.');
  const who = ownerCheck(session, args.userId, opts.ownerOf ?? getSessionOwner);
  if ('ok' in who) return who;
  const { owner } = who;
  const machine = machineLabel(target);
  if (deps.activeProcesses?.has(session.id)) {
    return refuse(409, 'turn_running', 'A turn is running in this session. Wait for it to finish.');
  }

  const pushTarget = desktopHandoffPushTarget(project);
  if (!pushTarget) {
    return refuse(
      400,
      'no_git_host',
      'The project is not hosted on this Hub and names no GitHub repo, so there is nowhere to push the branch.',
    );
  }
  if (!registry.getRunner(owner, target.machineId)) {
    return refuse(
      409,
      'desktop_runner_offline',
      `${machine} is not connected. Open the Agent Hub desktop app there and try again.`,
    );
  }
  if (!registry.supports(owner, target.machineId, 'session-handoff')) {
    return refuse(
      409,
      'desktop_runner_unsupported',
      `The desktop app on ${machine} is too old to move sessions to the Hub. Update it and try again.`,
    );
  }
  const busy = claimMove(session.id, 'hub');
  if (busy) return busy;
  // Holds this session's machine turns until the move settles.
  claimDesktopHandoff(session.id);
  const message = `Moving this session to the Hub: ${machine} is pushing its branch.`;
  postNote(deps, session.id, message);
  // Only the machine knows whether it holds work for the session: the Hub's
  // record of its folder is a report that can lag or never arrive. So the
  // machine is always asked (the push), and only its answer that it never
  // opened a folder takes the path that carries nothing.
  void runDesktopFinalizeHandoff(
    deps,
    { project, card: null, session, userId: owner, target, pushTarget },
    {
      ...opts,
      moveOnly: true,
      onNoFolder: () =>
        moveUnopenedToHub(deps, { project, session, owner, target, pushTarget, machine }, opts),
    },
  ).finally(() => {
    releaseDesktopHandoff(session.id);
    releaseMove(session.id);
  });
  return { ok: true, message };
}

/**
 * The machine answered that it never opened a folder for the session: the Hub
 * creates its worktree (on the branch the session moved to the machine on,
 * when it came from the Hub) and takes the session over. The machine is asked
 * again right before the switch, so a folder it opened meanwhile (its own
 * Code mode does not go through the Hub) stops the move instead of being
 * left behind.
 */
const FOLDER_FOUND_CODES: ReadonlySet<string> = new Set([
  'dirty',
  'detached',
  'protected_branch',
  'push_failed',
]);

async function moveUnopenedToHub(
  deps: RouteDeps,
  args: {
    project: Project;
    session: SessionRow;
    owner: string;
    target: DesktopRunnerTarget;
    pushTarget: PushTarget;
    machine: string;
  },
  opts: SessionMoveOptions,
): Promise<void> {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const { project, session, target, machine } = args;
  const movedBranch = session.runner_branch?.trim() || null;
  let provisioning = false;
  try {
    if (!deps.provisionSessionWorkspace) {
      throw new Error('Workspace provisioning is not available on this Hub.');
    }
    provisioning = true;
    deps.stmts.updateSessionWorktree.run(1, session.id);
    deps.stmts.setSessionWorktreeCheckoutBranch.run(movedBranch, session.id);
    await deps.provisionSessionWorkspace(session.id);
    const provisioned = deps.stmts.getSession.get(session.id) as SessionRow | undefined;
    if (!provisioned?.worktree_path) {
      throw new Error('The Hub could not create the session worktree.');
    }
    if (movedBranch && provisioned.worktree_branch !== movedBranch) {
      throw new Error(
        `The Hub worktree is on "${provisioned.worktree_branch ?? 'no branch'}" instead of "${movedBranch}".`,
      );
    }
    // The same question as the first ask. If the machine now has a folder it
    // pushes the session's own branch (never the default or base), which is
    // harmless; the move then stops so the next one carries that work.
    const origin = await (opts.originFor ?? defaultOriginFor)(project, args.owner);
    const again = await registry.requestPush(
      args.owner,
      target.machineId,
      {
        sessionId: session.id,
        remoteProjectId: project.id,
        target: args.pushTarget,
        protectedBranches: branchesNeverPushedTo(deps.stmts, session, origin.defaultBranch),
      },
      opts.pushTimeoutMs,
    );
    if (again.ok || FOLDER_FOUND_CODES.has(again.code)) {
      throw new Error(
        `${machine} opened a folder for this session while it was moving. Move it again to bring that work along.`,
      );
    }
    if (again.code !== 'no_worktree') {
      throw new Error(
        `${machine} could not confirm it holds no work for this session: ${again.message}`,
      );
    }
    const res = deps.stmts.adoptDesktopRunSession.run(session.id, target.machineId);
    if (res.changes !== 1) throw new Error('The session changed while it was moving.');
    provisioning = false;
    postNote(
      deps,
      session.id,
      movedBranch
        ? `**Moved to the Hub from ${machine}.** Branch \`${movedBranch}\` runs on the Hub again. Messages from here on run on the Hub, from any device.`
        : `**Moved to the Hub from ${machine}.** Messages from here on run on the Hub, from any device.`,
    );
    broadcastSession(deps, session.id, project);
  } catch (err) {
    if (provisioning) await undoProvisioning(deps, session.id, project, opts);
    postNote(
      deps,
      session.id,
      `Move to the Hub failed: ${err instanceof Error ? err.message : String(err)} The session still runs on ${machine}.`,
    );
  }
}

/** Reset the worktree columns set for a move that failed, and remove the clone it made. */
async function undoProvisioning(
  deps: RouteDeps,
  sessionId: string,
  project: Project,
  opts: SessionMoveOptions,
): Promise<void> {
  const row = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
  const clone = row?.worktree_path ?? null;
  deps.stmts.updateSessionWorktreePath.run(null, null, sessionId);
  deps.stmts.setSessionWorktreeCheckoutBranch.run(null, sessionId);
  deps.stmts.updateSessionWorktree.run(0, sessionId);
  if (clone && clone !== project.cwd) {
    try {
      await (opts.removeWorktree ?? removeWorkspaceAsync)(clone);
    } catch (err) {
      console.warn(
        `[session-move] could not remove ${clone}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * Push the Hub worktree's commit to its branch on the project's git host:
 * the Hub's own repo, or GitHub with the owner's token. The origin is
 * checked first, as Finalize does, so a mis-pointed clone never pushes.
 */
export async function pushHubSessionBranch(args: {
  project: Project;
  sessionId: string;
  worktreePath: string;
  branch: string;
  headSha: string;
}): Promise<void> {
  let env: NodeJS.ProcessEnv | undefined;
  if (isAgentHubHosted(args.project)) {
    await assertHostedOriginMatchesProject(args.project.id, args.worktreePath);
    env = process.env;
  } else {
    const ref = githubRepoOfProject(args.project);
    const repo = ref ? `${ref.owner}/${ref.repo}` : null;
    const token =
      (await resolveAutoGitGithubToken(args.sessionId, config)) ??
      (await resolveOrgOwnerGithubToken(config, repo));
    env = autoGitChildEnv(token);
    await assertWorktreeOriginMatchesProject(args.project, args.worktreePath, env);
  }
  // Never forced: a branch on the git host with commits this worktree lacks
  // (pushed from another checkout, or rewritten) is refused rather than
  // overwritten, and nothing on the host changes.
  try {
    await execGit('git', buildMovePushArgs(args.branch, args.headSha), {
      cwd: args.worktreePath,
      env,
      timeout: 5 * 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch (err) {
    const text = String((err as { stderr?: unknown })?.stderr ?? (err as Error)?.message ?? err);
    if (/rejected|non-fast-forward|fetch first|stale info/i.test(text)) {
      throw new Error(
        `The branch ${args.branch} on the git host has commits this session's worktree does not. Ask the agent to bring them in (git pull --rebase), then move again.`,
      );
    }
    throw err;
  }
}

/** `git push` argv for a move: the validated commit, fast-forward only. */
export function buildMovePushArgs(branch: string, headSha: string): string[] {
  return ['push', 'origin', `${headSha}:refs/heads/${branch}`];
}

/**
 * Move a Hub session to one of its owner's connected machines. Answers at
 * once for refusals that need no git work; the rest runs in the background.
 */
export function startMoveToMachine(
  deps: RouteDeps,
  args: {
    project: Project;
    session: SessionRow;
    userId: string | null;
    machineId: string;
    agentRole: string | null;
    workflowProject: boolean;
  },
  opts: SessionMoveOptions = {},
): SessionMoveStart {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const { project, session, machineId } = args;
  if (desktopRunnerTarget(session)) {
    return refuse(
      400,
      'already_on_machine',
      'This session already runs on a computer. Move it to the Hub first.',
    );
  }
  const who = ownerCheck(session, args.userId, opts.ownerOf ?? getSessionOwner);
  if ('ok' in who) return who;
  const { owner } = who;
  const ineligible = desktopRunSessionRefusal(deps.stmts, {
    sessionId: session.id,
    agentRole: args.agentRole,
    workflowProject: args.workflowProject,
    sessionMode: session.session_mode,
  });
  if (ineligible) return refuse(400, 'cannot_run_on_machine', ineligible);
  const runner = registry.getRunner(owner, machineId);
  if (!runner) {
    return refuse(
      409,
      'desktop_runner_offline',
      'That computer is not connected. Open the Agent Hub desktop app on it and allow local sessions for this Hub.',
    );
  }
  const machine = runner.machineName || machineId;
  if (!runner.folders.some((f) => f.remoteProjectId === project.id)) {
    return refuse(
      409,
      'not_linked',
      `${machine} has no folder linked to this project. Link one in the desktop app first.`,
    );
  }
  if (!registry.supports(owner, machineId, 'session-adopt')) {
    return refuse(
      409,
      'desktop_runner_unsupported',
      `The desktop app on ${machine} is too old to take sessions over from the Hub. Update it and try again.`,
    );
  }
  const access = desktopTurnAccess({
    session,
    workflowProject: args.workflowProject,
    hasWorktree: true,
  });
  if (access && !registry.supports(owner, machineId, 'turn-access')) {
    return refuse(
      409,
      'desktop_runner_unsupported',
      `The desktop app on ${machine} is too old to run this session's mode. Update it and try again.`,
    );
  }
  if (deps.activeProcesses?.has(session.id)) {
    return refuse(409, 'turn_running', 'A turn is running in this session. Wait for it to finish.');
  }
  const workspace = hubWorkspaceOf(session);
  if (workspace.kind === 'shared') {
    return refuse(400, 'shared_folder', workspace.reason);
  }
  const worktreePath = workspace.kind === 'worktree' ? workspace.path : null;
  const selectedBranch = workspace.kind === 'unopened' ? workspace.checkoutBranch : null;
  const pushTarget = worktreePath || selectedBranch ? desktopHandoffPushTarget(project) : null;
  if ((worktreePath || selectedBranch) && !pushTarget) {
    return refuse(
      400,
      'no_git_host',
      'The project is not hosted on this Hub and names no GitHub repo, so the computer has nowhere to fetch the branch from.',
    );
  }
  // Work that is under way in the checkout: the previous turn's tail
  // (auto-commit, installs), a turn starting, or Finalize.
  if (isTurnTailPending(session.id) || deps.stmts.getActiveTask?.get(session.id)) {
    return refuse(
      409,
      'turn_running',
      'The last turn is still finishing in this session. Wait for it, then move.',
    );
  }
  if (deps.stmts.getActiveFinalizeRunForSession?.get(session.id)) {
    return refuse(
      409,
      'finalize_in_progress',
      'Finalize is running for this session. Wait for it to finish, then move.',
    );
  }
  if (
    deps
      .getBackgroundShellRuntime?.()
      ?.listRunning?.()
      .some((shell) => shell.session_id === session.id)
  ) {
    return refuse(
      409,
      'background_shell_running',
      'A background shell is running in this session and may be writing files. Stop it in the Background shells panel or wait for it to finish, then move.',
    );
  }
  const busy = claimMove(session.id, 'machine');
  if (busy) return busy;
  const message = `Moving this session to ${machine}.`;
  postNote(deps, session.id, message);
  void runMoveToMachine(
    deps,
    {
      project,
      sessionId: session.id,
      owner,
      machineId,
      machineName: runner.machineName || null,
      worktreePath,
      pushTarget,
      selectedBranch,
      agentRole: args.agentRole,
      workflowProject: args.workflowProject,
    },
    opts,
  ).finally(() => releaseMove(session.id));
  return { ok: true, message };
}

class MoveFailure extends Error {}

/**
 * Where a Hub session's work is, which decides what a move carries:
 * - `worktree`: its own clone, moved by pushing its branch.
 * - `unopened`: it uses a worktree that was never created. Its work, if
 *   any, is the branch picked for it before then (`checkoutBranch`), which is
 *   already on the git host; otherwise there is nothing to carry.
 * - `shared`: it writes in a folder other sessions use too (the project
 *   folder in place, or a parent session's checkout). Its work cannot be
 *   told apart from theirs, so it cannot move.
 */
export type HubWorkspace =
  | { kind: 'worktree'; path: string }
  | { kind: 'unopened'; checkoutBranch: string | null }
  | { kind: 'shared'; reason: string };

export function hubWorkspaceOf(
  session: Pick<
    SessionRow,
    'worktree_path' | 'use_worktree' | 'sidebar_parent_id' | 'worktree_checkout_branch'
  >,
): HubWorkspace {
  if (session.sidebar_parent_id) {
    return {
      kind: 'shared',
      reason: "This session works in its parent session's checkout, so it cannot move on its own.",
    };
  }
  const path = session.worktree_path?.trim();
  if (path) return { kind: 'worktree', path };
  if (sessionUsesWorktree(session)) {
    return { kind: 'unopened', checkoutBranch: session.worktree_checkout_branch?.trim() || null };
  }
  return {
    kind: 'shared',
    reason:
      'This session works directly in the project folder on the Hub, which other sessions share, so its work cannot move on its own. Start a session on your computer and forward it instead.',
  };
}

interface CheckoutState {
  /** Uncommitted entries, untracked files included. */
  changed: number;
  branch: string | null;
  /** HEAD's commit. */
  headSha: string | null;
}

/** The Hub worktree's state, or null when git cannot read it. */
async function readCheckout(io: SessionWorktreeIo | null): Promise<CheckoutState | null> {
  if (!io) return null;
  try {
    const status = await io.git(['status', '--porcelain', '--untracked-files=normal'], {
      timeoutMs: 30_000,
    });
    if (status.exitCode !== 0) return null;
    const ref = await io.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeoutMs: 30_000 });
    const head = await io.git(['rev-parse', '--verify', 'HEAD'], { timeoutMs: 30_000 });
    return {
      changed: status.stdout.split('\n').filter((l) => l.trim()).length,
      branch: ref.exitCode === 0 ? ref.stdout.trim() || null : null,
      headSha: head.exitCode === 0 ? head.stdout.trim() || null : null,
    };
  } catch {
    return null;
  }
}

/** Why the worktree no longer holds exactly the moved commit, or null when it does. */
function checkoutDrift(
  state: CheckoutState | null,
  branch: string,
  headSha: string,
): string | null {
  if (!state) return 'it could not be read';
  if (state.changed > 0) {
    return `${state.changed} uncommitted ${state.changed === 1 ? 'change' : 'changes'}`;
  }
  if (state.branch !== branch) return `it is on ${state.branch ?? 'a detached HEAD'} now`;
  if (state.headSha !== headSha)
    return `${branch} moved to ${state.headSha?.slice(0, 12) ?? 'another commit'}`;
  return null;
}

/** The background part. Exported for tests; resolves once the move settled. */
export async function runMoveToMachine(
  deps: RouteDeps,
  args: {
    project: Project;
    sessionId: string;
    owner: string;
    machineId: string;
    machineName: string | null;
    /** The Hub worktree, or null when the session never had one. */
    worktreePath: string | null;
    pushTarget: PushTarget | null;
    /** No Hub worktree yet, but this branch was picked for it: the machine fetches it. */
    selectedBranch?: string | null;
    agentRole?: string | null;
    workflowProject?: boolean;
  },
  opts: SessionMoveOptions = {},
): Promise<void> {
  const registry = opts.registry ?? desktopRunnerRegistry;
  const { stmts } = deps;
  const { project, sessionId, worktreePath } = args;
  const machine = args.machineName || args.machineId;
  let branch: string | null = null;
  let headSha: string | null = null;
  // Resolved once, while the row still names this checkout: the resolver
  // reads the live row, and after the switch it would answer with another
  // folder (the project checkout) instead of the clone being removed.
  let io: SessionWorktreeIo | null = null;
  try {
    if (worktreePath && args.pushTarget) {
      io = await sessionWorktreeIoFor(sessionId, worktreePath).catch(() => null);
      const state = await readCheckout(io);
      if (!state) throw new MoveFailure('Could not read the Hub worktree.');
      const { changed } = state;
      if (changed > 0) {
        throw new MoveFailure(
          `The Hub worktree has ${changed} uncommitted ${changed === 1 ? 'change' : 'changes'}. Ask the agent to commit or discard ${changed === 1 ? 'it' : 'them'}, then move again.`,
        );
      }
      branch = state.branch;
      if (!branch) {
        throw new MoveFailure(
          'The Hub worktree has no branch checked out (detached HEAD). Check out a branch, then move again.',
        );
      }
      headSha = state.headSha;
      if (!headSha) throw new MoveFailure(`Could not read the commit of ${branch}.`);

      const origin: BranchOrigin = await (opts.originFor ?? defaultOriginFor)(project, args.owner);
      const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
      const protectedBranches = session
        ? branchesNeverPushedTo(stmts, session, origin.defaultBranch)
        : [origin.defaultBranch];
      if (protectedBranches.includes(branch)) {
        throw new MoveFailure(
          `The session is on ${branch}, the branch its work would merge into. Move the commits to a feature branch, then move again.`,
        );
      }
      await (opts.pushHubBranch ?? pushHubSessionBranch)({
        project,
        sessionId,
        worktreePath,
        branch,
        headSha,
      });
      const fetched = await registry.requestAdopt(
        args.owner,
        args.machineId,
        {
          sessionId,
          remoteProjectId: project.id,
          fetch: { target: args.pushTarget, branch, headSha },
        },
        opts.adoptTimeoutMs,
      );
      if (!fetched.ok)
        throw new MoveFailure(`${machine} did not take the branch: ${fetched.message}`);
      // The push and the fetch took a while: anything written in the Hub
      // worktree since the first check (a save, a shell) would not move with
      // the session, so the session stays here instead.
      const drift = checkoutDrift(await readCheckout(io), branch, headSha);
      if (drift) {
        throw new MoveFailure(
          `The Hub worktree changed while the session was moving (${drift}). Commit it, then move again.`,
        );
      }
    } else if (args.selectedBranch && args.pushTarget) {
      // Never opened on the Hub, but a branch was picked for it: that branch
      // is the session's work, already on the git host. The machine fetches
      // it at the commit the host has now, as it would a pushed one.
      branch = args.selectedBranch;
      const origin: BranchOrigin = await (opts.originFor ?? defaultOriginFor)(project, args.owner);
      const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
      const protectedBranches = session
        ? branchesNeverPushedTo(stmts, session, origin.defaultBranch)
        : [origin.defaultBranch];
      if (protectedBranches.includes(branch)) {
        throw new MoveFailure(
          `The branch picked for this session, ${branch}, is the branch its work would merge into. Pick a feature branch, then move again.`,
        );
      }
      headSha = await origin.branchSha(branch);
      if (!headSha) {
        throw new MoveFailure(
          `The branch picked for this session, ${branch}, is not on ${origin.where}. Pick another branch, then move again.`,
        );
      }
      const fetched = await registry.requestAdopt(
        args.owner,
        args.machineId,
        {
          sessionId,
          remoteProjectId: project.id,
          fetch: { target: args.pushTarget, branch, headSha },
        },
        opts.adoptTimeoutMs,
      );
      if (!fetched.ok)
        throw new MoveFailure(`${machine} did not take the branch: ${fetched.message}`);
    } else {
      // Nothing to carry, but the machine still has to take the session:
      // its local server up, no turn running, no folder left from before.
      const taken = await registry.requestAdopt(
        args.owner,
        args.machineId,
        { sessionId, remoteProjectId: project.id, fetch: null },
        opts.adoptTimeoutMs,
      );
      if (!taken.ok) throw new MoveFailure(`${machine} did not take the session: ${taken.message}`);
    }

    const noteId = uuidv4();
    const note = branch
      ? `**Moved to ${machine}.**\n\nBranch \`${branch}\` at \`${headSha!.slice(0, 12)}\` now runs on ${machine}. Messages from here on run there; you can still send them from any of your devices.`
      : `**Moved to ${machine}.** Messages from here on run there; you can still send them from any of your devices.`;
    getDb().transaction(() => {
      // The mode or advisors may have changed while the branch moved.
      const live = stmts.getSession.get(sessionId) as SessionRow | undefined;
      const ineligible = desktopRunSessionRefusal(stmts, {
        sessionId,
        agentRole: args.agentRole ?? null,
        workflowProject: args.workflowProject ?? false,
        sessionMode: live?.session_mode,
      });
      if (ineligible) throw new MoveFailure(ineligible);
      // Still the same place the move checked and carried.
      const now = live ? hubWorkspaceOf(live) : null;
      const same =
        now &&
        (worktreePath
          ? now.kind === 'worktree' && now.path === worktreePath
          : now.kind === 'unopened' && now.checkoutBranch === (args.selectedBranch ?? null));
      if (!same) throw new MoveFailure("The session's workspace changed while it was moving.");
      const res = stmts.moveSessionToDesktop.run(
        args.machineId,
        args.machineName,
        branch,
        sessionId,
      );
      if (res.changes !== 1) throw new MoveFailure('The session changed while it was moving.');
      stmts.addMessage.run(
        noteId,
        sessionId,
        'system',
        note,
        null,
        null,
        null,
        JSON.stringify({
          desktopMove: { machine, ...(branch ? { branch, headSha } : {}) },
        }),
        null,
        null,
        null,
      );
      stmts.touchSession.run(sessionId);
    })();
    const noteRow = stmts.getMessageById.get(noteId) as MessageRow | undefined;
    if (noteRow) deps.broadcast({ type: 'message', sessionId, message: noteRow });
    broadcastSession(deps, sessionId, project);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[session-move] session=${sessionId} to ${args.machineId} failed: ${message}`);
    postNote(
      deps,
      sessionId,
      `Move to ${machine} failed: ${message} The session still runs on the Hub.`,
    );
    return;
  }

  // The session left the Hub: its preview, shells and clone go. The clone
  // goes only while it still holds exactly the moved commit and nothing else.
  try {
    await opts.teardownHubRuntime?.(sessionId);
  } catch (err) {
    console.warn(
      `[session-move] teardown for ${sessionId} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (worktreePath && worktreePath !== project.cwd) {
    const drift = branch ? checkoutDrift(await readCheckout(io), branch, headSha!) : null;
    if (drift) {
      console.warn(`[session-move] kept the Hub worktree of ${sessionId}: ${drift}`);
      postNote(
        deps,
        sessionId,
        `The Hub kept its copy of this session's worktree: it changed during the move (${drift}), and those changes are not on ${machine}.`,
      );
      return;
    }
    try {
      await (opts.removeWorktree ?? removeWorkspaceAsync)(worktreePath);
    } catch (err) {
      console.warn(
        `[session-move] could not remove ${worktreePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
