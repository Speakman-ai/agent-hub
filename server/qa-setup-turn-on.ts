/**
 * What the guided QA setup records for a project (`qa_setup`), and the turn-on
 * that waits for a merge.
 *
 * Setup is proven on a session's unmerged commit, while turning Finalize QA on
 * needs a result of the default branch. So the person's agreement is stored,
 * and `settleQaTurnOn` acts on it once the work is on the default branch:
 *
 *   waiting_for_merge  Not merged yet. When it is, the session's result usually
 *                      counts for the project at once (`promoteMerged` in
 *                      qa-readiness.ts) and QA is turned on.
 *   checking           It does not count, for example because the setup changed
 *                      again before the merge. The default branch is checked
 *                      here, and that check decides, unless the setup changed
 *                      while it ran.
 *   failed             Not turned on; `reason` says why.
 *
 * The row is deleted once QA is on, by this or by hand. Whoever agreed is
 * notified either way.
 *
 * Settling runs after merges and its own checks, every five minutes, and at
 * boot. Nothing it needs is kept in memory.
 *
 * It stays in the org it was agreed in. Projects are only loaded for the active
 * org, so when another one is active nothing is decided, and the sweep goes on
 * once that org is active again.
 */
import { getDb, getStmts, currentDbHandle, type DbHandle } from './db.js';
import { worktreeGitRunner } from './finalize/base-drift.js';
import { defaultBranchCommit, type QaSetupCommit } from './finalize/qa-setup.js';
import {
  isOnBranch,
  loadQaReadiness,
  readQaReadinessCheck,
  startQaReadinessCheck,
  waitForQaReadinessCheck,
  type QaReadinessDeps,
  type QaReadinessSeams,
} from './qa-readiness.js';
import { reconcileSessionMerge, sessionMergedAt, type SessionMergeDeps } from './session-merge.js';
import { endQaSetupOffer } from './qa-setup-offer-store.js';
import type { QaSetupRow } from './qa-setup-schema.js';
import { hubJobInterval } from './hub-jobs.js';
import { QA_TURN_ON_EVENT } from './qa-turn-on-event.js';
import type { Project, RouteDeps, SessionRow } from './types.js';
import { FINALIZE_QA_ENABLED_DEFAULT_MODE, finalizeQaMode } from '../shared/utils/finalizeQa.js';
import { QA_SETUP_EVENT_ACTION, type QaSetupState } from '../shared/utils/qaSetup.js';

export type QaTurnOnDeps = QaReadinessDeps &
  Pick<SessionMergeDeps, 'resolveGithubToken' | 'githubFetch'> &
  Pick<RouteDeps, 'saveProjects'>;

/** Checks of the default branch tried before giving up, when none gives a current result. */
export const QA_TURN_ON_MAX_CHECKS = 3;
const DAY_MS = 24 * 60 * 60_000;
export const QA_TURN_ON_MAX_WAIT_DAYS = 14;
export const QA_TURN_ON_SWEEP_MS = 5 * 60_000;

// --- Rows -------------------------------------------------------------------

export function readQaSetupRow(projectId: string): QaSetupRow | null {
  return (
    (getDb().prepare('SELECT * FROM qa_setup WHERE project_id = ?').get(projectId) as
      | QaSetupRow
      | undefined) ?? null
  );
}

const getSession = (id: string | null) =>
  (id ? getStmts().getSession.get(id) : undefined) as SessionRow | undefined;

export function qaSetupState(projectId: string): QaSetupState {
  const row = readQaSetupRow(projectId);
  if (!row) return { notApplicable: null, turnOn: null };
  if (row.status === 'not_applicable') {
    return { notApplicable: { reason: row.reason ?? '', at: row.updated_at }, turnOn: null };
  }
  const session = getSession(row.session_id);
  return {
    notApplicable: null,
    turnOn: {
      status: row.status,
      sessionId: row.session_id ?? '',
      sessionName: session?.name ?? null,
      agentId: session?.agent_id ?? null,
      message: row.reason,
      updatedAt: row.updated_at,
    },
  };
}

type Broadcast = Pick<RouteDeps, 'broadcast'>;

function changed(deps: Broadcast, projectId: string): void {
  deps.broadcast({ type: 'qa_update', projectId, action: QA_SETUP_EVENT_ACTION });
}

function replaceRow(
  deps: Broadcast,
  row: Pick<QaSetupRow, 'project_id' | 'status'> & Partial<QaSetupRow>,
): void {
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO qa_setup
         (project_id, status, reason, session_id, branch, head_sha, proven_at, user_id,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.project_id,
      row.status,
      row.reason ?? null,
      row.session_id ?? null,
      row.branch ?? null,
      row.head_sha ?? null,
      row.proven_at ?? null,
      row.user_id ?? null,
      now,
      now,
    );
  changed(deps, row.project_id);
}

/** Change the row, unless a person replaced or removed it in the meantime. */
function updateRow(
  deps: Broadcast,
  row: QaSetupRow,
  fields: Partial<Pick<QaSetupRow, 'status' | 'reason' | 'check_id' | 'attempts'>>,
): boolean {
  const next = { ...row, ...fields };
  const done =
    getDb()
      .prepare(
        `UPDATE qa_setup SET status = ?, reason = ?, check_id = ?, attempts = ?, updated_at = ?
          WHERE project_id = ? AND created_at = ? AND status = ?`,
      )
      .run(
        next.status,
        next.reason,
        next.check_id,
        next.attempts,
        Date.now(),
        row.project_id,
        row.created_at,
        row.status,
      ).changes === 1;
  if (done) changed(deps, row.project_id);
  return done;
}

export function recordQaNotApplicable(
  deps: Broadcast,
  args: { projectId: string; reason: string; sessionId: string | null; userId: string | null },
): void {
  endQaSetupOffer(deps, args.projectId);
  replaceRow(deps, {
    project_id: args.projectId,
    status: 'not_applicable',
    reason: args.reason,
    session_id: args.sessionId,
    user_id: args.userId,
  });
}

/** Forget what is recorded. */
export function clearQaSetup(deps: Broadcast, projectId: string): boolean {
  const cleared =
    getDb().prepare('DELETE FROM qa_setup WHERE project_id = ?').run(projectId).changes > 0;
  if (cleared) changed(deps, projectId);
  return cleared;
}

/**
 * A person chose a mode in settings, which replaces what setup had recorded.
 * Off keeps the record that QA does not apply: both say the same.
 */
export function qaModeChosen(deps: Broadcast, project: Project): void {
  if (finalizeQaMode(project.finalizeQa) !== 'off') endQaSetupOffer(deps, project.id);
  const row = readQaSetupRow(project.id);
  if (!row) return;
  if (row.status === 'not_applicable' && finalizeQaMode(project.finalizeQa) === 'off') return;
  clearQaSetup(deps, project.id);
}

/** Store that QA is to be turned on once the commit is on the default branch. */
export function requestQaTurnOn(
  deps: Broadcast,
  args: {
    projectId: string;
    session: Pick<SessionRow, 'id'>;
    commit: Pick<QaSetupCommit, 'branch' | 'headSha'>;
    provenAt: number;
    userId: string | null;
  },
): void {
  replaceRow(deps, {
    project_id: args.projectId,
    status: 'waiting_for_merge',
    session_id: args.session.id,
    branch: args.commit.branch,
    head_sha: args.commit.headSha,
    proven_at: args.provenAt,
    user_id: args.userId,
  });
}

// --- Settling ---------------------------------------------------------------

function notify(
  deps: Broadcast,
  project: Project,
  row: QaSetupRow,
  title: string,
  message: string,
): void {
  deps.broadcast({
    type: QA_TURN_ON_EVENT,
    projectId: project.id,
    title,
    message,
    sourceKey: `qa_turn_on:${project.id}:${row.created_at}`,
    notifyUserIds: row.user_id ? [row.user_id] : [],
  });
}

function fail(deps: Broadcast, project: Project, row: QaSetupRow, reason: string): void {
  if (!updateRow(deps, row, { status: 'failed', reason })) return;
  console.warn(`[qa-setup] project=${project.id}: Finalize QA not turned on: ${reason}`);
  notify(deps, project, row, `QA was not turned on for ${project.name}`, reason);
}

function turnOn(deps: QaTurnOnDeps, project: Project, row: QaSetupRow): void {
  const removed = getDb()
    .prepare('DELETE FROM qa_setup WHERE project_id = ? AND created_at = ?')
    .run(project.id, row.created_at).changes;
  if (!removed) return;
  project.finalizeQa = { ...(project.finalizeQa ?? {}), mode: FINALIZE_QA_ENABLED_DEFAULT_MODE };
  deps.saveProjects();
  console.log(`[qa-setup] project=${project.id}: Finalize QA turned on after setup`);
  deps.broadcast({ type: 'projects_updated', reason: 'finalize-qa-turned-on' });
  changed(deps, project.id);
  notify(
    deps,
    project,
    row,
    `QA is on for ${project.name}`,
    'Finalize now starts the app and tests each change before it is pushed. It is in advisory mode, so it never holds back a push.',
  );
}

/**
 * The default branch as the remote has it now. A github.com merge reaches the
 * project's checkout only with a fetch.
 */
async function currentTip(project: Project): Promise<QaSetupCommit | null> {
  const tip = await defaultBranchCommit(project);
  if (!tip || project.gitHost === 'agenthub') return tip;
  try {
    await worktreeGitRunner(tip.repoPath)([
      'fetch',
      '--quiet',
      '--no-tags',
      'origin',
      `+refs/heads/${tip.branch}:refs/remotes/origin/${tip.branch}`,
    ]);
  } catch (err) {
    console.warn(`[qa-setup] project=${project.id}: fetch failed:`, (err as Error).message);
    return tip;
  }
  return defaultBranchCommit(project);
}

/** Why the work can no longer be merged, or null while it still can. */
function lostCause(row: QaSetupRow, project: Project): string | null {
  const session = getSession(row.session_id);
  if (!session || session.deleted_at) {
    const open =
      project.gitHost !== 'agenthub' ||
      !!getDb()
        .prepare(
          `SELECT 1 FROM pull_requests
            WHERE project_id = ? AND head_branch = ? AND status NOT IN ('merged', 'closed') LIMIT 1`,
        )
        .get(project.id, row.branch);
    if (!open) return 'The setup session was closed before its changes were merged.';
  }
  return Date.now() - row.created_at > QA_TURN_ON_MAX_WAIT_DAYS * DAY_MS
    ? `The setup changes were not merged within ${QA_TURN_ON_MAX_WAIT_DAYS} days.`
    : null;
}

const settling = new Map<string, Promise<void>>();

/**
 * Turn QA on if it can be now, or take the next step towards it. One at a time
 * per project; a call during another runs after it. Never rejects. `org` is the
 * one the project is in; the active one can be another by the time this runs.
 */
export function settleQaTurnOn(
  deps: QaTurnOnDeps,
  projectId: string,
  seams: Partial<QaReadinessSeams> = {},
  org: DbHandle = currentDbHandle(),
): Promise<void> {
  // Another org can have a project with the same id.
  const key = `${org.db.name}:${projectId}`;
  const run = (settling.get(key) ?? Promise.resolve())
    .then(() => settle(deps, org, projectId, seams))
    .catch((err: unknown) => {
      console.error(`[qa-setup] settling the turn-on of ${projectId} failed:`, err);
    });
  settling.set(key, run);
  void run.then(() => {
    if (settling.get(key) === run) settling.delete(key);
  });
  return run;
}

async function settle(
  deps: QaTurnOnDeps,
  org: DbHandle,
  projectId: string,
  seams: Partial<QaReadinessSeams>,
): Promise<void> {
  const isActive = () => getDb() === org.db;
  if (!isActive()) return;
  const row = readQaSetupRow(projectId);
  if (row?.status !== 'waiting_for_merge' && row?.status !== 'checking') return;
  let project = deps.findProject(projectId);
  if (!project) return;
  if (finalizeQaMode(project.finalizeQa) !== 'off') return void clearQaSetup(deps, projectId);

  const work = getSession(row.session_id) ?? { id: row.session_id!, worktree_branch: null };
  const session = { id: work.id, worktree_branch: row.branch ?? work.worktree_branch };
  if (row.status === 'waiting_for_merge') await reconcileSessionMerge(deps, session, project);
  const tip = await currentTip(project);
  const state = await loadQaReadiness(org, project);
  const onBranch =
    row.status === 'waiting_for_merge' && !!tip && (await isOnBranch(tip, row.head_sha!));

  // Nothing waits from here on, so everything below is about the same org. A
  // switch away and back has loaded its projects anew.
  if (!isActive()) return;
  project = deps.findProject(projectId);
  if (!project) return;

  if (row.status === 'waiting_for_merge') {
    // The project may pass already, but the person agreed to it for this work.
    const mergedAt = sessionMergedAt(session, project);
    const landed = onBranch || (mergedAt !== null && mergedAt >= row.proven_at!);
    if (!landed) {
      const lost = lostCause(row, project);
      if (lost) fail(deps, project, row, lost);
      return;
    }
    if (state.canTurnOn && !state.outOfDate) return turnOn(deps, project, row);
  } else {
    const check = readQaReadinessCheck(org, row.check_id!);
    if (check?.status === 'running') return;
    if (check?.status === 'cancelled') {
      return fail(deps, project, row, 'The check of the default branch was cancelled.');
    }
    // A result of a setup that has changed since decides nothing: check again.
    if (check?.status === 'finished' && !state.outOfDate) {
      if (state.canTurnOn) return turnOn(deps, project, row);
      const gap = state.gap!;
      return fail(deps, project, row, `${gap.message} Next step: ${gap.nextStep}`);
    }
    if (row.attempts >= QA_TURN_ON_MAX_CHECKS) {
      const why =
        check?.status === 'finished'
          ? 'The setup changed during each check.'
          : (check?.error?.message ?? 'It ended without a result.');
      return fail(deps, project, row, `The default branch could not be checked. ${why}`);
    }
  }

  if (!tip) return fail(deps, project, row, 'The default branch could not be read.');
  // A project has one check at a time, so this may join one of another commit.
  // That one is not recorded, and ours starts once it has ended.
  const { check, joined } = startQaReadinessCheck(
    deps,
    { org, project, commit: tip, sessionId: null, ownerUserId: row.user_id },
    seams,
  );
  if (!joined) {
    updateRow(deps, row, { status: 'checking', check_id: check.id, attempts: row.attempts + 1 });
  }
  void waitForQaReadinessCheck(check.id).then(() => settleQaTurnOn(deps, projectId, seams, org));
}

// --- Triggers ---------------------------------------------------------------

export async function sweepQaTurnOns(deps: QaTurnOnDeps): Promise<void> {
  const org = currentDbHandle();
  const rows = org.db
    .prepare(`SELECT project_id FROM qa_setup WHERE status IN ('waiting_for_merge', 'checking')`)
    .all() as Array<{ project_id: string }>;
  for (const row of rows) await settleQaTurnOn(deps, row.project_id, {}, org);
}

let turnOnDeps: QaTurnOnDeps | null = null;
let timer: NodeJS.Timeout | null = null;

export function initQaTurnOns(deps: QaTurnOnDeps): void {
  turnOnDeps = deps;
  if (timer) clearInterval(timer);
  timer = hubJobInterval('qa-recovery', () => void sweepQaTurnOns(deps), QA_TURN_ON_SWEEP_MS);
  timer.unref?.();
}

/** The project a broadcast reports a merge for, else null. */
export function qaTurnOnProjectFor(data: Record<string, unknown>): string | null {
  const projectId = typeof data.projectId === 'string' ? data.projectId : null;
  if (data.type === 'native_pr_update' && data.action === 'merged') return projectId;
  if (data.type === 'webhook_pr_merged') return projectId;
  return null;
}

export function observeBroadcastForQaTurnOn(data: Record<string, unknown>): void {
  const projectId = turnOnDeps && qaTurnOnProjectFor(data);
  if (projectId && readQaSetupRow(projectId)) void settleQaTurnOn(turnOnDeps!, projectId);
}
