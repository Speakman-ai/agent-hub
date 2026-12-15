/**
 * Finalize on a Local session in a linked project: the session moves to the
 * Hub and the Hub finalizes it. Nothing of Finalize runs on this computer.
 *
 * 1. Checks here: the session is this app's own (not a runner copy of a Hub
 *    session), its project goes through the Hub gateway, no turn runs, it has
 *    a worktree, everything is committed and it is on a branch other than the
 *    default or base branch. Uncommitted work is committed only when the
 *    person asked for it (`commitAll`); a detached HEAD or a protected branch
 *    moves to a branch only when they named one (`branchName`).
 * 2. One request to the Hub (`POST /api/projects/:id/sessions/import-local`,
 *    through the gateway's signed-in fetch) carries the session as a
 *    single-session transfer bundle. The Hub imports it as a session that ran
 *    on this machine and runs the desktop-run hand-off: it asks this machine
 *    to push the new id's branch, which the runner answers from the Local
 *    worktree (`handoff-aliases.ts`), checks it out, flips the row to Hub-run
 *    and starts Finalize at the session's level. Cards the session's agent
 *    created on the Hub board are linked to it.
 *
 * Push and import happen inside that one Hub request, so the Hub undoes the
 * import when the push or checkout fails. Only once the Hub answers that it
 * took the session over is the Local row deleted and its worktree removed;
 * every window then moves to the Hub session (`session_deleted` with
 * `movedTo`). Any failure leaves the Local session as it was and says why.
 * A retry uses the same bundle id, so it never makes a second Hub session.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import { getDb } from '../db.js';
import type { MessageRow, Project, RouteDeps, SessionRow } from '../types.js';
import {
  TRANSFER_CONTENT_TYPE,
  exportProjectBundle,
  localSessionBundleId,
  movedLocalSessionId,
} from '../project-transfer.js';
import {
  HubGatewayError,
  forgetLocalSessionHubCards,
  gatewayLinkFor,
  hubGatewayFetch,
  localAgentId,
  localSessionHubCards,
  rememberGatewayIds,
  type GatewayTarget,
} from '../hub-gateway.js';
import { removeWorkspaceAsync } from '../worktree.js';
import { resolveSessionPrBaseBranch } from '../kanban-pr-base.js';
import {
  FINALIZE_AUTOMATION_LEVELS,
  finalizeAutomationLabel,
  parseFinalizeAutomation,
  type FinalizeAutomationLevel,
} from '../finalize/automation.js';
import { handoffReadiness, type HandoffReadiness } from './local-worktree.js';
import { clearHandoffAlias, setHandoffAlias } from './handoff-aliases.js';
import { sessionHasAdmittedTurn } from '../project-link-transfer.js';

const execFileP = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
/** The Hub's request covers the push from this machine and its own checkout. */
const HUB_TIMEOUT_MS = 20 * 60_000;
const MACHINE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export type LocalHandoffErrorCode =
  | 'not_found'
  | 'not_local'
  | 'not_linked'
  | 'no_machine'
  | 'turn_running'
  | 'in_progress'
  | 'no_worktree'
  | 'uncommitted'
  | 'needs_branch'
  | 'bad_branch'
  | 'bad_automation'
  | 'level_locked'
  | 'approval_required'
  | 'git_failed'
  | 'hub_offline'
  | 'hub_refused'
  | 'move_unconfirmed'
  | 'cards_unreadable';

export type LocalHandoffResult =
  | {
      ok: true;
      sessionId: string;
      agentId: string | null;
      relinkFailed: Array<{ cardId: string; reason: string }>;
      /** Folder name of a worktree kept because it differs from what the Hub has. */
      keptWorktree?: string;
      /** `newer_work`: it holds commits or changes the Hub lacks; `remove_failed`: removing it failed. */
      keptReason?: KeptWorktree['reason'];
    }
  | {
      ok: false;
      status: number;
      error: LocalHandoffErrorCode;
      message: string;
      /** `uncommitted`: how many files, and the message commit-all would use. */
      changed?: number;
      commitMessage?: string;
      /** `needs_branch`: a branch name to offer. */
      suggestedBranch?: string;
      /** `level_locked`: the level the unconfirmed earlier move sent. */
      automation?: string;
      /** `approval_required`: the approval action and target that would allow it. */
      action?: string;
      target?: string;
    };

export interface LocalHandoffDeps extends Pick<RouteDeps, 'stmts' | 'broadcast' | 'findAgent'> {
  activeProcesses?: Pick<Map<string, unknown>, 'has'>;
  db?: () => Database.Database;
  isRunnerSession: (sessionId: string) => boolean;
  hubFetch?: typeof hubGatewayFetch;
  readiness?: (dir: string) => Promise<HandoffReadiness>;
  git?: (dir: string, args: string[]) => Promise<string>;
  removeWorktree?: (path: string) => Promise<unknown>;
  /** Stop the session's preview and background shells before its row goes. */
  teardown?: (sessionId: string) => Promise<void>;
  cards?: {
    list: (sessionId: string) => Promise<string[]>;
    forget: (sessionId: string) => Promise<void>;
  };
  rememberIds?: typeof rememberGatewayIds;
  /** A turn was admitted in the session and has not ended (default: turn admission's count). */
  turnAdmitted?: (sessionId: string) => boolean;
  machineName?: () => string;
}

export interface LocalHandoffRequest {
  sessionId: string;
  /** This desktop machine, as the window knows it; the Hub checks it is the caller's. */
  machineId: unknown;
  commitAll?: unknown;
  commitMessage?: unknown;
  branchName?: unknown;
  /** The Finalize automation level the Hub runs at; absent: the session's own. */
  automation?: unknown;
  /** Who chose `automation`, recorded like a level set from the session menu. */
  setBy?: string | null;
  /**
   * May this caller start Finalize on the Hub at `level`, the level the move
   * will actually send (an unconfirmed earlier move's, else the requested or
   * saved one)? Asked once before any side effect (`spend: false`) and again
   * where the level is fixed (`spend: true`), with nothing awaited between
   * that answer and the export. Null: allowed.
   */
  authorizeLevel?: (level: FinalizeAutomationLevel, spend: boolean) => MoveLevelRefusal | null;
}

export interface MoveLevelRefusal {
  message: string;
  action: string;
  target: string;
}

async function defaultGit(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileP('git', args, {
    cwd: dir,
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' },
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

/** The repo's default branch as this checkout knows it. */
async function defaultBranch(
  git: NonNullable<LocalHandoffDeps['git']>,
  dir: string,
): Promise<string> {
  try {
    const ref = await git(dir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
    const name = ref.replace(/^origin\//, '');
    if (name) return name;
  } catch {
    /* unset: try the usual names */
  }
  for (const name of ['main', 'master']) {
    try {
      await git(dir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`]);
      return name;
    } catch {
      /* next */
    }
  }
  return 'main';
}

/** Commit message for commit-all: the session's name, so the PR history reads like the work. */
export function commitAllMessage(session: Pick<SessionRow, 'name'>): string {
  const name = (session.name ?? '').replace(/\s+/g, ' ').trim();
  const subject = (name || 'Session work').slice(0, 72);
  return `${subject}\n\nCommitted by Agent Hub before moving the session to the Hub for Finalize.`;
}

/** Branch name offered when the work sits on a detached HEAD or a protected branch. */
export function suggestedBranchName(session: Pick<SessionRow, 'id' | 'agent_id'>): string {
  const agent = session.agent_id.replace(/[^A-Za-z0-9._-]/g, '-');
  return `agent-hub/${agent}/session-${session.id.slice(0, 8)}`;
}

const BRANCH_NAME_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]{1,200}(?<![./])$/;

function postNote(deps: LocalHandoffDeps, sessionId: string, body: string): void {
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

const inFlight = new Set<string>();

interface KeptWorktree {
  folder: string;
  reason: 'newer_work' | 'remove_failed';
}

/** Whether a move of this Local session is running now. */
export function localHandoffInFlight(sessionId: string): boolean {
  return inFlight.has(sessionId);
}

function fail(
  status: number,
  error: LocalHandoffErrorCode,
  message: string,
  extra: Partial<Extract<LocalHandoffResult, { ok: false }>> = {},
): LocalHandoffResult {
  return { ok: false, status, error, message, ...extra };
}

/** The Local session's project and link, or why the move does not apply. */
function localLinkedTarget(
  deps: LocalHandoffDeps,
  session: SessionRow,
): { target: GatewayTarget } | LocalHandoffResult {
  if (deps.isRunnerSession(session.id)) {
    return fail(
      400,
      'not_local',
      'This session belongs to the Hub. Finalize hands it off from the session itself.',
    );
  }
  const lookup = deps.findAgent(session.agent_id);
  const project: Project | undefined = lookup?.project;
  const link = gatewayLinkFor(project);
  if (!project || !link || !project.agents.some((a) => a.id === session.agent_id)) {
    return fail(
      400,
      'not_linked',
      "This session's project is not linked to a Hub, so Finalize runs on this computer.",
    );
  }
  return { target: { project, link } };
}

// ── move guard ────────────────────────────────────────────────────────────

/**
 * Moves whose import request went out and that the Hub has not settled: it
 * may have the session or be adopting it. Such a session takes no turns until
 * the Hub confirms the move (a 200) or that it has no such session (a 404 on
 * the session). Persisted: an app restart must not reopen the session.
 * `sent_messages` is the transcript the first request sent; a retry the Hub
 * answers with alreadyMoved ignores its own bundle, so that count is what the
 * Hub has.
 */
const pendingTableReady = new WeakSet<Database.Database>();

function pendingTable(db: Database.Database): Database.Database {
  if (pendingTableReady.has(db)) return db;
  db.exec(`CREATE TABLE IF NOT EXISTS local_session_moves (
    session_id TEXT PRIMARY KEY,
    hub_session_id TEXT NOT NULL,
    sent_messages INTEGER NOT NULL DEFAULT 0,
    sent_automation TEXT,
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now'))
  )`);
  const columns = db.prepare('PRAGMA table_info(local_session_moves)').all() as Array<{
    name: string;
  }>;
  if (!columns.some((c) => c.name === 'sent_automation')) {
    db.exec('ALTER TABLE local_session_moves ADD COLUMN sent_automation TEXT');
  }
  pendingTableReady.add(db);
  return db;
}

/** Record the move as unsettled; an earlier unsettled send keeps its snapshot. */
function markPending(
  db: Database.Database,
  sessionId: string,
  hubSessionId: string,
  sentMessages: number,
  sentAutomation: string,
): number {
  pendingTable(db)
    .prepare(
      'INSERT OR IGNORE INTO local_session_moves (session_id, hub_session_id, sent_messages, sent_automation) VALUES (?, ?, ?, ?)',
    )
    .run(sessionId, hubSessionId, sentMessages, sentAutomation);
  return (
    db
      .prepare('SELECT sent_messages FROM local_session_moves WHERE session_id = ?')
      .get(sessionId) as { sent_messages: number }
  ).sent_messages;
}

/**
 * The level the Hub will run Finalize at if this move goes now: an unsettled
 * earlier move's (the Hub keeps what that bundle carried), else the requested
 * level, else the session's saved one.
 */
function effectiveMoveLevel(
  db: Database.Database,
  deps: LocalHandoffDeps,
  session: SessionRow,
  req: LocalHandoffRequest,
): FinalizeAutomationLevel {
  return (
    pendingMoveLevel(db, session.id) ??
    parseFinalizeAutomation(
      typeof req.automation === 'string'
        ? req.automation
        : (deps.stmts.getSession.get(session.id) as SessionRow | undefined)?.finalize_automation,
    )
  );
}

function levelRefused(
  deps: LocalHandoffDeps,
  db: Database.Database,
  session: SessionRow,
  req: LocalHandoffRequest,
  spend: boolean,
): LocalHandoffResult | null {
  if (!req.authorizeLevel) return null;
  const refusal = req.authorizeLevel(effectiveMoveLevel(db, deps, session, req), spend);
  if (!refusal) return null;
  return fail(403, 'approval_required', refusal.message, {
    action: refusal.action,
    target: refusal.target,
  });
}

/**
 * The level an unsettled move sent, or null when no move is pending. A move
 * recorded before the level was stored reads as the session's saved level.
 */
function pendingMoveLevel(
  db: Database.Database,
  sessionId: string,
): FinalizeAutomationLevel | null {
  const row = pendingTable(db)
    .prepare(
      `SELECT m.sent_automation, s.finalize_automation
       FROM local_session_moves m LEFT JOIN sessions s ON s.id = m.session_id
       WHERE m.session_id = ?`,
    )
    .get(sessionId) as
    | { sent_automation: string | null; finalize_automation: string | null }
    | undefined;
  if (!row) return null;
  return parseFinalizeAutomation(row.sent_automation ?? row.finalize_automation);
}

function clearPending(db: Database.Database, sessionId: string): void {
  pendingTable(db).prepare('DELETE FROM local_session_moves WHERE session_id = ?').run(sessionId);
}

export function localSessionMovePending(sessionId: string, db = getDb()): boolean {
  return !!pendingTable(db)
    .prepare('SELECT 1 FROM local_session_moves WHERE session_id = ?')
    .get(sessionId);
}

export const LOCAL_MOVE_IN_FLIGHT_MESSAGE =
  'This session is moving to the Hub. Wait for the move to finish.';
export const LOCAL_MOVE_UNCONFIRMED_MESSAGE =
  'The Hub has not confirmed that this session moved there. Press Finalize on Hub again to finish the move before sending more messages.';

/**
 * Why a turn may not start in this Local session now, or null. Every Local
 * turn checks it (chat.ts), so nothing changes the worktree or transcript
 * between the export and the removal of the Local copy.
 */
export function localSessionMoveRefusal(sessionId: string, db?: Database.Database): string | null {
  if (inFlight.has(sessionId)) return LOCAL_MOVE_IN_FLIGHT_MESSAGE;
  try {
    if (localSessionMovePending(sessionId, db)) return LOCAL_MOVE_UNCONFIRMED_MESSAGE;
  } catch {
    /* no table yet: never moved */
  }
  return null;
}

/**
 * Move a Local session to its Hub and start Finalize there. Resolves once the
 * Hub took it over or the move failed; a failure changes nothing here except
 * a commit or branch the person asked for. When the Hub's answer is lost the
 * move stays pending and the session takes no turns until a retry settles it.
 */
export async function moveLocalSessionToHub(
  deps: LocalHandoffDeps,
  req: LocalHandoffRequest,
): Promise<LocalHandoffResult> {
  const session = deps.stmts.getSession.get(req.sessionId) as SessionRow | undefined;
  if (!session || session.deleted_at) return fail(404, 'not_found', 'Session not found.');
  const resolved = localLinkedTarget(deps, session);
  if ('ok' in resolved) return resolved;
  const { target } = resolved;
  if (typeof req.machineId !== 'string' || !MACHINE_ID_RE.test(req.machineId)) {
    return fail(
      400,
      'no_machine',
      'Finalize moves this session from the desktop app it runs in. Open it there and try again.',
    );
  }
  if (
    req.automation !== undefined &&
    !(FINALIZE_AUTOMATION_LEVELS as readonly unknown[]).includes(req.automation)
  ) {
    return fail(
      400,
      'bad_automation',
      `automation must be one of ${FINALIZE_AUTOMATION_LEVELS.join(', ')}.`,
    );
  }
  const folder = session.worktree_path;
  if (!folder || !existsSync(folder)) {
    return fail(
      409,
      'no_worktree',
      'This session has no worktree on this computer, so there is no branch to move to the Hub.',
    );
  }
  if (inFlight.has(session.id)) {
    return fail(409, 'in_progress', 'This session is already being moved to the Hub.');
  }
  // Claimed before the turn check: from here no new turn is admitted, and
  // one already running is refused below.
  inFlight.add(session.id);
  try {
    // Turn admission (chat.ts) checks the claim and admits in one synchronous
    // step, so either that turn or this move owns the session, never both.
    if (
      (deps.turnAdmitted ?? sessionHasAdmittedTurn)(session.id) ||
      deps.activeProcesses?.has(session.id)
    ) {
      return fail(
        409,
        'turn_running',
        'A turn is running in this session. Wait for it to finish, then start Finalize.',
      );
    }
    return await moveClaimed(deps, req, session, target, folder, req.machineId);
  } finally {
    inFlight.delete(session.id);
  }
}

async function moveClaimed(
  deps: LocalHandoffDeps,
  req: LocalHandoffRequest,
  session: SessionRow,
  target: GatewayTarget,
  folder: string,
  machineId: string,
): Promise<LocalHandoffResult> {
  const git = deps.git ?? defaultGit;
  const readinessOf = deps.readiness ?? handoffReadiness;
  const hubFetch = deps.hubFetch ?? hubGatewayFetch;
  const db = (deps.db ?? getDb)();
  // An unconfirmed earlier move may already be on the Hub, which keeps the
  // level that bundle carried and ignores a retry's. Refuse a different one
  // rather than report a level the Hub never got.
  const sentLevel = pendingMoveLevel(db, session.id);
  if (sentLevel && typeof req.automation === 'string' && req.automation !== sentLevel) {
    return fail(
      409,
      'level_locked',
      `An earlier move of this session may already have reached the Hub at ${finalizeAutomationLabel(sentLevel)}, so the level cannot change now. Finish the move at ${finalizeAutomationLabel(sentLevel)}, then change the level on the Hub.`,
      { automation: sentLevel },
    );
  }
  // Before committing, switching branches or calling the Hub.
  const refusedEarly = levelRefused(deps, db, session, req, false);
  if (refusedEarly) return refusedEarly;
  const commitMessage =
    typeof req.commitMessage === 'string' && req.commitMessage.trim()
      ? req.commitMessage.trim().slice(0, 4000)
      : commitAllMessage(session);

  let readiness: HandoffReadiness;
  try {
    readiness = await readinessOf(folder);
  } catch {
    return fail(409, 'git_failed', 'Could not read the session worktree with git.');
  }
  if (readiness.kind === 'dirty') {
    if (req.commitAll !== true) {
      return fail(
        409,
        'uncommitted',
        `The worktree has ${readiness.changed} uncommitted ${readiness.changed === 1 ? 'change' : 'changes'}. Commit ${readiness.changed === 1 ? 'it' : 'them all'} and move the session to the Hub, or cancel.`,
        { changed: readiness.changed, commitMessage },
      );
    }
    try {
      await git(folder, ['add', '-A']);
      await git(folder, ['commit', '--quiet', '-m', commitMessage]);
    } catch {
      return fail(409, 'git_failed', 'Could not commit the changes in the session worktree.');
    }
    postNote(
      deps,
      session.id,
      `Committed ${readiness.changed} ${readiness.changed === 1 ? 'change' : 'changes'} before moving to the Hub: "${commitMessage.split('\n')[0]}".`,
    );
    readiness = await readinessOf(folder).catch(() => ({ kind: 'detached' }) as const);
    if (readiness.kind === 'dirty') {
      return fail(
        409,
        'git_failed',
        'The worktree still has uncommitted changes after the commit.',
      );
    }
  }

  const protectedBranches = [
    ...new Set([await defaultBranch(git, folder), resolveSessionPrBaseBranch(deps.stmts, session)]),
  ].filter((b): b is string => !!b);
  if (readiness.kind === 'detached' || protectedBranches.includes(readiness.branch)) {
    const why =
      readiness.kind === 'detached'
        ? 'The worktree has no branch checked out (detached HEAD).'
        : `The worktree is on ${readiness.branch}, the branch this work would merge into.`;
    const name = typeof req.branchName === 'string' ? req.branchName.trim() : '';
    if (!name) {
      return fail(409, 'needs_branch', `${why} Name a branch for the work, or cancel.`, {
        suggestedBranch: suggestedBranchName(session),
      });
    }
    if (!BRANCH_NAME_RE.test(name) || protectedBranches.includes(name)) {
      return fail(400, 'bad_branch', `${name} cannot hold this work. Pick another branch name.`);
    }
    try {
      await git(folder, ['switch', '--quiet', '-c', name]);
    } catch {
      return fail(409, 'git_failed', `Could not create branch ${name}. It may already exist.`);
    }
    postNote(deps, session.id, `Moved the work to branch \`${name}\` before moving to the Hub.`);
    readiness = await readinessOf(folder).catch(() => ({ kind: 'detached' }) as const);
  }
  if (readiness.kind !== 'ready') {
    return fail(409, 'git_failed', 'The worktree is not on a branch with everything committed.');
  }

  const remoteProjectId = target.link.projectId;
  const projectPath = `/api/projects/${encodeURIComponent(remoteProjectId)}`;
  // Ask the Hub first: an offline Hub or a lost sign-in fails here, before
  // anything is sent that the Hub might act on without our hearing back.
  try {
    const { res, done } = await hubFetch(target, projectPath, { method: 'GET' });
    done();
    await res.body?.cancel().catch(() => {});
    if (!res.ok) {
      const message = `The Hub answered ${res.status}.`;
      if (localSessionMovePending(session.id, db)) {
        return fail(502, 'move_unconfirmed', `${message} ${LOCAL_MOVE_UNCONFIRMED_MESSAGE}`);
      }
      return stayLocal(deps, session.id, 409, 'hub_refused', message);
    }
  } catch (err) {
    const message = err instanceof HubGatewayError ? err.message : 'The Hub could not be reached.';
    if (localSessionMovePending(session.id, db)) {
      return fail(502, 'move_unconfirmed', `${message} ${LOCAL_MOVE_UNCONFIRMED_MESSAGE}`);
    }
    return stayLocal(deps, session.id, 502, 'hub_offline', message);
  }

  // The Hub starts Finalize at the level in the exported session row, and
  // other clients may change the saved level while this move awaits git and
  // the Hub. From writing the person's choice to the end of the export nothing
  // is awaited, so the note, the bundle and the pending record all carry the
  // same level and transcript. The level is authorized here too, so the one
  // approved is the one sent.
  const refused = levelRefused(deps, db, session, req, true);
  if (refused) return refused;
  if (typeof req.automation === 'string') {
    deps.stmts.updateSessionFinalizeAutomation.run(req.automation, session.id);
    deps.stmts.setSessionFinalizeAutomationSetBy.run(req.setBy ?? null, session.id);
  }
  const savedLevel = parseFinalizeAutomation(
    (deps.stmts.getSession.get(session.id) as SessionRow | undefined)?.finalize_automation,
  );
  // A retry of an unconfirmed move: the Hub keeps what the first send carried.
  const hubLevel = pendingMoveLevel(db, session.id) ?? savedLevel;
  postNote(
    deps,
    session.id,
    `Moving this session to the Hub: importing it, pushing \`${readiness.branch}\` from this computer, then starting Finalize at ${finalizeAutomationLabel(hubLevel)} there.`,
  );

  const hubSessionId = movedLocalSessionId(remoteProjectId, session.id);
  const lines: string[] = [];
  let exportedLevel: FinalizeAutomationLevel = savedLevel;
  for (const line of exportProjectBundle({
    db,
    project: target.project,
    bundleId: localSessionBundleId(session.id),
    onlySessionIds: [session.id],
  })) {
    if (line.type === 'session' && line.row.id === session.id) {
      exportedLevel = parseFinalizeAutomation(line.row.finalize_automation as string | null);
    }
    lines.push(JSON.stringify(line));
  }
  const exportedMessages = messageCount(db, session.id);
  const cards = deps.cards ?? { list: localSessionHubCards, forget: forgetLocalSessionHubCards };
  let cardIds: string[];
  try {
    cardIds = await cards.list(session.id);
  } catch (err) {
    // Moving without them would leave those cards unlinked with nothing saying so.
    console.warn(
      `[local-handoff] could not read the cards of ${session.id}: ${err instanceof Error ? err.message : err}`,
    );
    if (localSessionMovePending(session.id, db)) {
      return fail(
        409,
        'move_unconfirmed',
        `This computer could not read the Hub cards this session created. ${LOCAL_MOVE_UNCONFIRMED_MESSAGE}`,
      );
    }
    return stayLocal(
      deps,
      session.id,
      409,
      'cards_unreadable',
      'This computer could not read the list of Hub cards this session created, so they could not be linked after the move. Try Finalize on Hub again.',
    );
  }
  const query = new URLSearchParams({
    localSessionId: session.id,
    runnerMachineId: machineId,
    runnerMachineName: (deps.machineName ?? os.hostname)().slice(0, 255),
    mode: 'full',
  });
  if (cardIds.length) query.set('cardIds', cardIds.join(','));

  // An unsettled earlier send stays the snapshot the Hub may hold.
  const wasPending = localSessionMovePending(session.id, db);
  const sentMessages = markPending(db, session.id, hubSessionId, exportedMessages, exportedLevel);
  setHandoffAlias(hubSessionId, { localSessionId: session.id, folder });
  let answer: Record<string, unknown> | null = null;
  let status = 0;
  let lost: string | null = null;
  try {
    const { res, done } = await hubFetch(
      target,
      `${projectPath}/sessions/import-local?${query}`,
      {
        method: 'POST',
        headers: { 'content-type': TRANSFER_CONTENT_TYPE },
        body: `${lines.join('\n')}\n`,
      },
      { timeoutMs: HUB_TIMEOUT_MS },
    );
    status = res.status;
    try {
      const body = (await res.json().catch(() => null)) as unknown;
      answer = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
    } finally {
      done();
    }
  } catch (err) {
    if (err instanceof HubGatewayError && err.code === 'hub_auth' && !wasPending) {
      // Refused before the Hub saw the request, and no earlier one is unsettled.
      clearPending(db, session.id);
      return stayLocal(deps, session.id, 502, 'hub_offline', err.message);
    }
    lost = err instanceof HubGatewayError ? err.message : 'The connection to the Hub dropped.';
  } finally {
    clearHandoffAlias(hubSessionId);
  }
  // A gateway error or a body that is not the Hub's own answer says nothing
  // about whether the move happened.
  if (!lost && (status >= 502 || !answer)) lost = `The Hub answered ${status}.`;
  if (lost) {
    postNote(
      deps,
      session.id,
      `The Hub did not confirm the move: ${lost} It may have taken the session over. This session takes no messages until Finalize on Hub runs again and the Hub answers.`,
    );
    return fail(502, 'move_unconfirmed', `${lost} ${LOCAL_MOVE_UNCONFIRMED_MESSAGE}`);
  }
  if (status !== 200 || answer!.sessionId !== hubSessionId) {
    const message =
      typeof answer!.message === 'string'
        ? answer!.message
        : typeof answer!.error === 'string'
          ? answer!.error
          : `The Hub answered ${status}.`;
    // A refusal of this request does not show that an earlier one was undone
    // (it may still be importing, adopting, or be done). Only the Hub's status
    // saying nothing of the move is there lets this session take turns again.
    if (await hubHasNothingOfMove(hubFetch, target, session.id)) {
      clearPending(db, session.id);
      return stayLocal(deps, session.id, 409, 'hub_refused', message);
    }
    postNote(
      deps,
      session.id,
      `The Hub did not finish the move: ${message} It may already have this session. This session takes no messages until Finalize on Hub runs again and the Hub confirms the move.`,
    );
    return fail(409, 'move_unconfirmed', `${message} ${LOCAL_MOVE_UNCONFIRMED_MESSAGE}`);
  }

  // The Hub has the session: from here on it is the only copy.
  const ok = answer!;
  const remoteAgent = typeof ok.agentId === 'string' ? ok.agentId : null;
  const agentId = remoteAgent ? localAgentId(target.link.hubUrl, remoteAgent) : null;
  const relinkFailed = Array.isArray(ok.relinkFailed)
    ? (ok.relinkFailed as Array<{ cardId: string; reason: string }>)
    : [];
  await (deps.rememberIds ?? rememberGatewayIds)(target, [
    { kind: 'session', id: hubSessionId },
  ]).catch(() => {});
  const kept = await retireLocalSession(deps, db, session, folder, {
    pushedSha: typeof ok.headSha === 'string' ? ok.headSha : null,
    exportedMessages: sentMessages,
  });
  clearPending(db, session.id);
  await cards.forget(session.id).catch(() => {});
  deps.broadcast({
    type: 'session_deleted',
    sessionId: session.id,
    movedTo: { sessionId: hubSessionId, agentId, projectId: target.project.id },
  });
  return {
    ok: true,
    sessionId: hubSessionId,
    agentId,
    relinkFailed,
    ...(kept ? { keptWorktree: kept.folder, keptReason: kept.reason } : {}),
  };
}

/** The session's own transcript: the system notes a move posts are not part of it. */
function messageCount(db: Database.Database, sessionId: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND role != 'system'")
      .get(sessionId) as { n: number }
  ).n;
}

/**
 * Whether nothing of this session's move is on the Hub, from the Hub's own
 * status of the move (claim, import record and row together). Anything else,
 * including a Hub too old to answer, counts as not settled.
 */
async function hubHasNothingOfMove(
  hubFetch: typeof hubGatewayFetch,
  target: GatewayTarget,
  localSessionId: string,
): Promise<boolean> {
  try {
    const { res, done } = await hubFetch(
      target,
      `/api/projects/${encodeURIComponent(target.link.projectId)}/sessions/import-local/${encodeURIComponent(localSessionId)}`,
      { method: 'GET' },
    );
    try {
      if (!res.ok) return false;
      const body = (await res.json().catch(() => null)) as { state?: unknown } | null;
      return body?.state === 'none';
    } finally {
      done();
    }
  } catch {
    return false;
  }
}

function stayLocal(
  deps: LocalHandoffDeps,
  sessionId: string,
  status: number,
  error: LocalHandoffErrorCode,
  message: string,
): LocalHandoffResult {
  postNote(
    deps,
    sessionId,
    `Finalize did not move this session to the Hub: ${message} The session stays on this computer.`,
  );
  return fail(status, error, message);
}

/**
 * Remove the Local copy once the Hub confirmed it took the session over. The
 * worktree goes only when it is clean and still at the commit the Hub
 * pushed, and the row is deleted only when its transcript is what was sent;
 * anything newer is kept (the row archived, the worktree left in place).
 * Returns the kept worktree's folder name, or null.
 */
async function retireLocalSession(
  deps: LocalHandoffDeps,
  db: Database.Database,
  session: SessionRow,
  folder: string,
  sent: { pushedSha: string | null; exportedMessages: number },
): Promise<KeptWorktree | null> {
  try {
    await deps.teardown?.(session.id);
  } catch (err) {
    console.warn(
      `[local-handoff] teardown of ${session.id} failed: ${err instanceof Error ? err.message : err}`,
    );
  }
  const newerTranscript = messageCount(db, session.id) !== sent.exportedMessages;
  try {
    if (newerTranscript) throw new Error('the transcript changed after it was sent');
    db.transaction(() => {
      db.prepare(
        "DELETE FROM session_events WHERE parent_kind = 'message' AND parent_id IN (SELECT id FROM messages WHERE session_id = ?)",
      ).run(session.id);
      deps.stmts.deleteSession.run(session.id);
    })();
  } catch (err) {
    // Archived instead: it never lists again, and stays restorable until the purge.
    console.warn(
      `[local-handoff] kept ${session.id} archived: ${err instanceof Error ? err.message : err}`,
    );
    deps.stmts.softDeleteSession.run(session.id);
  }
  const now = await (deps.readiness ?? handoffReadiness)(folder).catch(() => null);
  const unchanged = !!sent.pushedSha && now?.kind === 'ready' && now.headSha === sent.pushedSha;
  if (!unchanged) {
    console.warn(
      `[local-handoff] kept the worktree of ${session.id}: it differs from what the Hub has`,
    );
    return { folder: path.basename(folder), reason: 'newer_work' };
  }
  // A removal that refuses or fails leaves the folder: say so rather than
  // report it gone. Its branch and commits are on the Hub either way.
  let removed: unknown = false;
  try {
    removed = await (deps.removeWorktree ?? removeWorkspaceAsync)(folder);
  } catch (err) {
    console.warn(
      `[local-handoff] could not remove the worktree of ${session.id}: ${err instanceof Error ? err.message : err}`,
    );
  }
  if (removed !== true && existsSync(folder)) {
    return { folder: path.basename(folder), reason: 'remove_failed' };
  }
  return null;
}
