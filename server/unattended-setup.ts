/**
 * Setup of CI, the dev server, QA and session replay by an agent nobody answers, on projects
 * created with the self-running option.
 *
 * `startUnattendedSetup` is what the wizard routes and the Hub's own callers use.
 * It counts as automatic work: the gate of `project-autonomy.ts` can refuse it,
 * and it runs as the person automatic work runs as. A project has one run at a
 * time, because two would write the same settings.
 *
 * The agent ends its run with a `setup-record` block. The Hub does not take
 * "complete" on trust: it checks the result itself (`verify`), then lets Finalize
 * ship the commit, and the run is complete once Finalize passed. Until then the
 * session stays at Build, so nothing of a stopped run is shipped, and settings it
 * saved on the way are put back.
 *
 * A turn that asks a person something ends the run at once, and so does a fix turn
 * Finalize sends to the same session: nobody answers until the run is complete or
 * stopped. What the turn end does not see (a run that died, a wait for an approval,
 * a restart of the Hub, the outcome of Finalize) is picked up by
 * `sweepUnattendedSetups`.
 *
 * A run that stops while its change is in Finalize cancels the Finalize run, and a
 * pull request that a failed push left open is closed. Once the push itself is under
 * way every check has passed, so that is left to finish and decides the outcome.
 */
import path from 'path';
import { currentDbHandle, withDbHandle, type DbHandle } from './db.js';
import { isDevServerConfigured } from './dev-server-config.js';
import { collectDevServerSetupDraft } from './dev-server-setup-draft.js';
import { postSessionSystemNote } from './finalize/desktop-reviewer.js';
import { worktreeGitRunner } from './finalize/base-drift.js';
import { assignedFinalizeAutomationLevel } from './finalize/automation.js';
import { getServerCiConfig } from './finalize/ci-config-store.js';
import { parseCiConfig } from './finalize/ci-config.js';
import { cancelFinalizeRun, closeUnshippedPr } from './finalize/cancel-run.js';
import { defaultBranchCommit, type QaSetupCommit } from './finalize/qa-setup.js';
import { abortFinalizeRunInProcess } from './finalize/run-abort-registry.js';
import { FINALIZE_TERMINAL_STATUSES } from './finalize/terminal-statuses.js';
import { getSessionCommittableChanges } from './finalize/worktree-changes.js';
import { collectFinalizeSetupDraft } from './finalize-setup-draft.js';
import { resolveShouldAutoMerge } from './auto-merge.js';
import { isLocalBundledServer } from './local-mode.js';
import { getMembershipRole } from './memberships-store.js';
import { isAgentHubHosted } from './native-pr/host.js';
import { outsideOrg } from './org-context.js';
import { stayInOrg } from './org-work.js';
import { getActiveOrgId } from './orgs.js';
import type { PreviewRuntimeActiveLookup } from './preview/preview-runtime-lookup.js';
import {
  automaticWorkOwner,
  automaticWorkRefusal,
  automaticWorkRefusalDetail,
} from './project-autonomy.js';
import { changeProjectIn, findProjectIn } from './project-model.js';
import { STARTER_CI_PLACEHOLDER } from './provisioning/stack-defaults.js';
import { collectQaSetupDraft, type QaSetupDraft } from './qa-setup-draft.js';
import { endQaSetupOffer } from './qa-setup-offer-store.js';
import { qaSetupProof } from './qa-setup-proof.js';
import {
  clearQaSetup,
  qaSetupState,
  readQaSetupRow,
  requestQaTurnOn,
  settleQaTurnOn,
  type QaTurnOnDeps,
} from './qa-setup-turn-on.js';
import {
  collectReplaySetupDraft,
  recordingEndpoint,
  recordingValues,
  replaySetupProblem,
  revokeKeyOfRun,
} from './replay-setup.js';
import { hasAtLeastRole } from './roles.js';
import { findRumClientProject } from './rum-clients-store.js';
import { pickMainDevAgent } from './routing.js';
import { sessionMergedAt } from './session-merge.js';
import { computeSessionNeedsInput } from './session-needs-input.js';
import { sessionWorktreeIoFor } from './session-worktree-io.js';
import { startSetupSession } from './setup-wizard-session.js';
import {
  findSetupRecordBlock,
  parseSetupRecordBlock,
  type SetupRecordBlock,
} from './setup-record-block.js';
import type { FinalizeRunRow, Project, RouteDeps, SessionRow } from './types.js';
import { buildUnattendedSetupPrompt } from './unattended-setup-prompt.js';
import type { SetupRecordRow } from './unattended-setup-schema.js';
import {
  snapshotSetupSettings,
  undoSetupChanges,
  withSetupChanges,
  type SetupUndo,
} from './unattended-setup-undo.js';
import { finalizeQaMode } from '../shared/utils/finalizeQa.js';
import { AUTONOMY_ERROR, PROJECT_PAUSED } from '../shared/utils/projectAutonomy.js';
import {
  SETUP_AGENT_STOP_REASONS,
  SETUP_HUB_STOP_REASONS,
  SETUP_KINDS,
  SETUP_START_REFUSALS,
  type SetupKind,
  type SetupRecord,
  type SetupRecords,
  type SetupStartRefusal,
  type SetupStopReason,
} from '../shared/utils/setupRecord.js';

export type UnattendedSetupDeps = QaTurnOnDeps &
  Pick<
    RouteDeps,
    | 'findProject'
    | 'findAgent'
    | 'saveProjects'
    | 'broadcast'
    | 'config'
    | 'stmts'
    | 'handleChat'
    | 'handleCancel'
    | 'getDevServerRuntime'
  >;

export const SETUP_RECORD_EVENT = 'setup_record_updated';
export const UNATTENDED_SETUP_SWEEP_CRON = '* * * * *';
const MINUTE = 60_000;
/** An idle session is given this long to be resumed (error retries, boot recovery). */
export const SETUP_IDLE_MS = 5 * MINUTE;
export const SETUP_MAX_RUN_MS = 6 * 60 * MINUTE;
/** Finalize retries a failure of its own machines, and restarts after a reboot, within this. */
export const SETUP_FINALIZE_RETRY_MS = 5 * MINUTE;
export const SETUP_FINALIZE_START_MS = 15 * MINUTE;

const CI_CONFIG = '.agent-hub/ci.yaml';
const MESSAGES: Record<SetupStopReason, string> = {
  ...SETUP_AGENT_STOP_REASONS,
  ...SETUP_HUB_STOP_REASONS,
};
const PREFIXES = {
  finalize: '[Finalize Setup]',
  dev_server: '[Dev Server Setup]',
  qa: '[QA Setup]',
  replay: '[RUM Setup]',
} as const;

/**
 * Projects are loaded for the active organization only, where another one can have the same
 * id. These are of the organization the run is in, also while it is not the active one.
 */
const dataDirOf = (org: DbHandle): string => path.dirname(org.db.name);
const projectOf = (org: DbHandle, id: string): Project | null => findProjectIn(dataDirOf(org), id);

/** Not to be asked inside `withDbHandle`, which makes `org` the active one for its callback. */
const isActive = (org: DbHandle): boolean => outsideOrg(currentDbHandle).db === org.db;

// --- Rows -------------------------------------------------------------------

const OPEN = `status IN ('running', 'finalizing')`;

function readRow(org: DbHandle, projectId: string, kind: SetupKind): SetupRecordRow | null {
  return (
    (org.db
      .prepare('SELECT * FROM setup_records WHERE project_id = ? AND kind = ?')
      .get(projectId, kind) as SetupRecordRow | undefined) ?? null
  );
}

/**
 * The unattended run a session belongs to, while it has not ended: the agent is at
 * work on it, or Finalize is, which sends fix turns to the same session. Every rule
 * that rests on nobody being there asks this.
 */
export function openUnattendedSetup(
  sessionId: string | null,
  org: DbHandle = currentDbHandle(),
): SetupRecordRow | null {
  if (!sessionId) return null;
  return (
    (org.db
      .prepare(`SELECT * FROM setup_records WHERE session_id = ? AND ${OPEN}`)
      .get(sessionId) as SetupRecordRow | undefined) ?? null
  );
}

/** The session of the project's run that has not ended, if there is one. */
export function openUnattendedSetupSession(projectId: string): string | null {
  const row = currentDbHandle()
    .db.prepare(`SELECT session_id FROM setup_records WHERE project_id = ? AND ${OPEN} LIMIT 1`)
    .get(projectId) as { session_id: string } | undefined;
  return row?.session_id ?? null;
}

/**
 * `project.prEnv` without what an open run saved to try out: that is put back when
 * the run stops. A value somebody else set since counts, as it does for the undo.
 */
export function settledPrEnv(
  project: Project,
  org: DbHandle = currentDbHandle(),
): Project['prEnv'] | null {
  const rows = org.db
    .prepare(`SELECT undo FROM setup_records WHERE project_id = ? AND ${OPEN}`)
    .all(project.id) as Array<Pick<SetupRecordRow, 'undo'>>;
  const now = project.prEnv ? JSON.stringify(project.prEnv) : null;
  for (const { undo } of rows) {
    const change = (JSON.parse(undo ?? '{}') as SetupUndo).prEnv;
    if (change && change.after === now) return change.before ? JSON.parse(change.before) : null;
  }
  return project.prEnv ?? null;
}

/** Change the row, unless its status changed since it was read or a new run replaced it. */
function updateRow(org: DbHandle, row: SetupRecordRow, fields: Partial<SetupRecordRow>): boolean {
  const names = Object.keys(fields);
  return (
    org.db
      .prepare(
        `UPDATE setup_records SET ${names.map((n) => `${n} = @${n}`).join(', ')}
          WHERE project_id = @_project AND kind = @_kind AND session_id = @_session
            AND status = @_status`,
      )
      .run({
        ...fields,
        _project: row.project_id,
        _kind: row.kind,
        _session: row.session_id,
        _status: row.status,
      }).changes === 1
  );
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function viewRow(org: DbHandle, project: Project, row: SetupRecordRow): SetupRecord {
  const session = org.stmts.getSession.get(row.session_id) as SessionRow | undefined;
  const shipped = row.finalize_status === 'passed';
  return {
    kind: row.kind,
    status: row.status,
    reason: row.reason,
    detail: row.detail,
    decisions: JSON.parse(row.decisions),
    undecided: JSON.parse(row.undecided),
    verified: JSON.parse(row.verified),
    commit: row.commit_sha,
    branch: row.branch,
    finalize: {
      status: row.finalize_status,
      runId: row.finalize_run_id,
      failureReason: row.finalize_reason,
      prUrl: row.pr_url,
      mergedAt: iso(
        shipped
          ? withDbHandle(org, () =>
              sessionMergedAt(
                {
                  id: row.session_id,
                  worktree_branch: row.branch ?? session?.worktree_branch ?? null,
                },
                project,
              ),
            )
          : null,
      ),
    },
    sessionId: row.session_id,
    agentId: row.agent_id,
    startedAt: iso(row.started_at)!,
    endedAt: iso(row.ended_at),
  };
}

/** The optional ones stop what still runs when a setup ends in Finalize. */
export type SetupEndDeps = Pick<UnattendedSetupDeps, 'findProject' | 'saveProjects' | 'broadcast'> &
  Partial<Pick<RouteDeps, 'handleCancel' | 'nativePr' | 'config'>>;

/** The latest record of each kind, with what Finalize has decided by now. */
export function readSetupRecords(
  deps: SetupEndDeps,
  project: Project,
  org: DbHandle = currentDbHandle(),
): SetupRecords {
  const records = {} as SetupRecords;
  for (const kind of SETUP_KINDS) {
    const row = readRow(org, project.id, kind);
    if (row?.status === 'finalizing') settleFinalizing(deps, org, row);
    const now = readRow(org, project.id, kind);
    records[kind] = now && viewRow(org, project, now);
  }
  return records;
}

/**
 * The latest records of unattended runs that stopped. Unlike {@link readSetupRecords} it
 * settles nothing, so it can be asked about a project of any organization.
 */
export function readStoppedSetups(
  project: Project,
  org: DbHandle = currentDbHandle(),
): Partial<SetupRecords> {
  return Object.fromEntries(
    SETUP_KINDS.flatMap((kind) => {
      const row = readRow(org, project.id, kind);
      return row?.status === 'stopped' ? [[kind, viewRow(org, project, row)]] : [];
    }),
  );
}

function changed(deps: SetupEndDeps, row: SetupRecordRow, status: string): void {
  deps.broadcast({
    type: SETUP_RECORD_EVENT,
    projectId: row.project_id,
    kind: row.kind,
    sessionId: row.session_id,
    status,
  });
}

// --- Start ------------------------------------------------------------------

export type StartUnattendedSetupResult =
  | { ok: true; sessionId: string; agentId: string; session: SessionRow; draft: unknown }
  /** `code` is a `SetupStartRefusal`, an autonomy error, or the limit that holds automatic work. */
  | { ok: false; status: 409; code: string; error: string };

type Refused = Extract<StartUnattendedSetupResult, { ok: false }>;
const refused = (code: string, error: string): Refused => ({ ok: false, status: 409, code, error });
const cannotStart = (code: SetupStartRefusal) => refused(code, SETUP_START_REFUSALS[code]);

/** Why no unattended setup may start on the project now, whatever its kind. */
function heldReason(org: DbHandle, project: Project, kind: SetupKind): Refused | null {
  if (!project.autonomy) {
    return refused(
      AUTONOMY_ERROR.onlyAtCreation,
      'Self-running can only be chosen when a project is created.',
    );
  }
  if (!project.autonomy.enabled) {
    return refused(AUTONOMY_ERROR.off, 'Self-running is turned off for this project.');
  }
  const held = automaticWorkRefusal(project, 'setup', kind);
  if (held) {
    const why =
      held === PROJECT_PAUSED
        ? 'Automatic work on this project is paused.'
        : (automaticWorkRefusalDetail(project, held) ?? `Automatic work is held: ${held}.`);
    return refused(held, why);
  }
  const open = withDbHandle(org, () => openUnattendedSetupSession(project.id));
  return open ? cannotStart('setup_in_progress') : null;
}

async function fileAt(commit: QaSetupCommit, file: string): Promise<string | null> {
  try {
    return await worktreeGitRunner(commit.repoPath)(['show', `${commit.headSha}:${file}`]);
  } catch {
    return null;
  }
}

async function hasCiConfig(org: DbHandle, project: Project): Promise<boolean> {
  if (getServerCiConfig(org.stmts, project.id)) return true;
  const commit = await defaultBranchCommit(project);
  return !!commit && (await fileAt(commit, CI_CONFIG)) !== null;
}

function qaPrerequisiteMissing(project: Project, draft: QaSetupDraft): Refused | null {
  if (qaSetupState(project.id).notApplicable) return cannotStart('qa_not_applicable');
  const gaps = draft.environment.gaps.map((g) => g.code);
  if (gaps.includes('no_environment')) return cannotStart('dev_server_not_set_up');
  return gaps.includes('browser_tools_off') ? cannotStart('browser_tools_off') : null;
}

/**
 * Start an unattended setup, or say why not. Callers check who may ask for it:
 * the routes let an Admin or Owner in person, and the Hub calls this directly.
 * `fallbackOwnerUserId` is used on installs without sign-in, where automatic
 * work has no owner.
 */
export async function startUnattendedSetup(
  deps: UnattendedSetupDeps,
  args: { project: Project; kind: SetupKind; fallbackOwnerUserId?: string | null },
): Promise<StartUnattendedSetupResult> {
  const { project, kind } = args;
  const org = currentDbHandle();
  const held = heldReason(org, project, kind);
  if (held) return held;

  if (!project.cwd || (!project.githubRepo && !isAgentHubHosted(project))) {
    return cannotStart('no_repository');
  }
  const agent = pickMainDevAgent(project);
  if (!agent || !deps.findAgent(agent.id)) return cannotStart('no_agent');
  const ownerUserId = automaticWorkOwner(project) ?? args.fallbackOwnerUserId ?? null;
  if (
    ownerUserId &&
    !isLocalBundledServer() &&
    !hasAtLeastRole(getMembershipRole(ownerUserId, getActiveOrgId()), 'Admin')
  ) {
    return cannotStart('autonomy_owner_not_admin');
  }
  if (kind !== 'finalize' && !(await hasCiConfig(org, project))) {
    return cannotStart('finalize_not_set_up');
  }

  let draft: unknown;
  const recordings = kind === 'replay' ? recordingEndpoint() : null;
  if (kind === 'replay') {
    if (!recordings) return cannotStart('replay_address_not_public');
    draft = collectReplaySetupDraft(project.cwd, recordings);
  } else if (kind === 'finalize') draft = collectFinalizeSetupDraft(project.cwd);
  else if (kind === 'dev_server') {
    draft = collectDevServerSetupDraft(project.cwd, {
      existing: project.prEnv?.devServer ?? null,
    });
  } else {
    const qaDraft = await stayInOrg(() => collectQaSetupDraft(org, project));
    const missing = withDbHandle(org, () => qaPrerequisiteMissing(project, qaDraft));
    if (missing) return missing;
    draft = qaDraft;
  }

  // The project and the agent above are of the organization that was active then.
  if (!isActive(org)) {
    return refused('organization_changed', 'Another organization became active. Try again.');
  }
  // Nothing waits from here on. Everything above may have changed meanwhile.
  const heldNow = heldReason(org, project, kind);
  if (heldNow) return heldNow;
  const before = readRow(org, project.id, kind);
  // The key is made here, so that a start that was refused leaves none behind.
  const found = (id: string): unknown => {
    if (!recordings) return draft;
    return withDbHandle(org, () => {
      if (before?.status === 'stopped') revokeKeyOfRun(project.id, before.session_id);
      return { recording: recordingValues(project, id, recordings), scan: draft };
    });
  };
  const inOrg = { ...deps, stmts: org.stmts };
  const { sessionId, session } = startSetupSession(inOrg, {
    project,
    agent,
    prefix: PREFIXES[kind],
    ownerUserId,
    maySetDevServer: kind === 'dev_server' || kind === 'qa',
    prompt: (id) => buildUnattendedSetupPrompt({ kind, project, sessionId: id, draft: found(id) }),
    unattended: {
      created: (id) => {
        org.db
          .prepare(
            `INSERT OR REPLACE INTO setup_records
               (project_id, kind, session_id, agent_id, status, started_at)
             VALUES (?, ?, ?, ?, 'running', ?)`,
          )
          .run(project.id, kind, id, agent.id, Date.now());
      },
      failed: (id) => {
        const row = openUnattendedSetup(id, org);
        if (row?.status === 'running') {
          stop(deps, org, row, 'session_failed', 'The first turn could not be started.');
        }
      },
    },
  });
  if (kind === 'qa') withDbHandle(org, () => endQaSetupOffer(deps, project.id));
  const row = readRow(org, project.id, kind);
  if (row) changed(deps, row, row.status);
  return { ok: true, sessionId, agentId: agent.id, session, draft };
}

// --- Writes of a running setup ----------------------------------------------

/**
 * Run a write of project settings, and remember what it replaced when an
 * unattended setup made it.
 */
export function trackSetupWrites<T>(
  project: Project,
  sessionId: string | null,
  write: () => T,
  org: DbHandle = currentDbHandle(),
): T {
  const row = openUnattendedSetup(sessionId, org);
  if (row?.project_id !== project.id) return write();
  const before = snapshotSetupSettings(project);
  try {
    return write();
  } finally {
    const undo = withSetupChanges(
      JSON.parse(row.undo ?? '{}') as SetupUndo,
      before,
      snapshotSetupSettings(project),
    );
    updateRow(org, row, { undo: JSON.stringify(undo) });
  }
}

/**
 * After a new dev server config from an unattended setup: a preview that booted
 * from the old one proves nothing, and no person can press Restart.
 */
export async function stopOutdatedSetupPreview(
  deps: Pick<RouteDeps, 'getDevServerRuntime'>,
  sessionId: string | null,
): Promise<void> {
  if (!sessionId || !openUnattendedSetup(sessionId)) return;
  try {
    await deps.getDevServerRuntime?.()?.stopBySessionId(sessionId);
  } catch (err) {
    console.warn(`[setup] stopping the preview of ${sessionId} failed:`, (err as Error).message);
  }
}

/**
 * What the setup routes refuse to the agent of an unattended run, or null.
 * `sessionId` is who calls, never what the body names as the target.
 */
export function unattendedWriteRefusal(
  sessionId: string | null,
  body: { secrets?: unknown; storage?: unknown; session_id?: unknown },
): { status: 409; body: { error: string; code: string } } | null {
  if (!openUnattendedSetup(sessionId)) return null;
  let error: string;
  if (body.secrets !== undefined) {
    error =
      'An unattended setup has no person to get secrets from. Stop the run with reason missing_secret.';
  } else if (body.storage !== undefined && body.storage !== 'committed') {
    error = 'An unattended setup commits its CI config to the repository.';
  } else if (body.session_id !== undefined && body.session_id !== sessionId) {
    error = `An unattended setup writes only to its own session. Send session_id "${sessionId}".`;
  } else return null;
  return { status: 409, body: { error, code: 'unattended_setup' } };
}

// --- End --------------------------------------------------------------------

const recordFields = (record: SetupRecordBlock | null): Partial<SetupRecordRow> =>
  record
    ? {
        decisions: JSON.stringify(record.decisions),
        undecided: JSON.stringify(record.undecided),
        verified: JSON.stringify(record.verified),
      }
    : {};

function note(deps: SetupEndDeps, org: DbHandle, row: SetupRecordRow, text: string): void {
  try {
    postSessionSystemNote({ stmts: org.stmts, broadcast: deps.broadcast }, row.session_id, text);
  } catch (err) {
    console.warn(`[setup] note in session ${row.session_id} failed:`, (err as Error).message);
  }
}

/** The Finalize run of the setup's commit, once there is one. */
function setupFinalizeRun(org: DbHandle, row: SetupRecordRow): FinalizeRunRow | null {
  const latest = org.stmts.getLatestFinalizeRunForSession.get(row.session_id) as
    | FinalizeRunRow
    | undefined;
  return latest && latest.started_at >= row.accepted_at! - MINUTE ? latest : null;
}

const hasEnded = (run: FinalizeRunRow) => FINALIZE_TERMINAL_STATUSES.includes(run.status);

/** Nothing of a stopped setup may ship: cancel its Finalize run and close what a push left. */
function stopShipping(
  deps: SetupEndDeps,
  org: DbHandle,
  row: SetupRecordRow,
  reason: SetupStopReason,
): void {
  const run = setupFinalizeRun(org, row);
  const halt = (sessionId: string) => deps.handleCancel?.(sessionId);
  try {
    if (run && !hasEnded(run)) {
      cancelFinalizeRun({ stmts: org.stmts, broadcast: deps.broadcast }, run, halt);
    } else {
      // A failed run can still have an orchestrator about to retry it, and a turn
      // that waits for an approval is still open.
      if (run) abortFinalizeRunInProcess(run.id);
      if (reason === 'asked_a_question') halt(row.session_id);
    }
  } catch (err) {
    console.error(`[setup] cancelling Finalize of ${row.session_id} failed:`, err);
  }
  const project = projectOf(org, row.project_id);
  const session = org.stmts.getSession.get(row.session_id) as SessionRow | undefined;
  const branch = session?.worktree_branch ?? row.branch;
  if (!project || !branch) return;
  void closeUnshippedPr(deps, org, { project, sessionId: row.session_id, branch }).catch((err) => {
    console.error(`[setup] closing the pull request of ${row.session_id} failed:`, err);
    note(
      deps,
      org,
      row,
      `The pull request of branch \`${branch}\` could not be closed. Close it by hand: this setup was stopped.`,
    );
  });
}

/** End the run without a setup, and put the project's settings back. */
function stop(
  deps: SetupEndDeps,
  org: DbHandle,
  row: SetupRecordRow,
  reason: SetupStopReason,
  detail: string | null,
  fields: Partial<SetupRecordRow> = {},
): void {
  // Read again: the run may have written since `row` was read.
  const undo = openUnattendedSetup(row.session_id, org)?.undo;
  const stopped = updateRow(org, row, {
    ...fields,
    status: 'stopped',
    reason,
    detail: detail?.trim().slice(0, 4000) || null,
    undo: null,
    ended_at: Date.now(),
  });
  if (!stopped) return;
  idleSince.delete(row.session_id);
  // Its commits stay on the session's branch and are not shipped.
  org.stmts.updateSessionFinalizeAutomation.run('manual', row.session_id);
  org.stmts.setSessionDevServerWizardProject?.run(null, row.session_id);
  if (row.status === 'finalizing') stopShipping(deps, org, row, reason);
  let kept: string[] = [];
  withDbHandle(org, () => {
    if (undo) {
      changeProjectIn(dataDirOf(org), row.project_id, (project, save) => {
        kept = undoSetupChanges(project, JSON.parse(undo) as SetupUndo, save);
      });
    }
    if (readQaSetupRow(row.project_id)?.session_id === row.session_id) {
      clearQaSetup(deps, row.project_id);
    }
  });
  console.warn(
    `[setup] ${row.project_id}: ${row.kind} stopped: ${reason}${detail ? `. ${detail}` : ''}`,
  );
  note(
    deps,
    org,
    row,
    [
      `**Unattended setup stopped:** ${MESSAGES[reason]} (\`${reason}\`)`,
      'Nothing from this session is shipped, and the project settings it changed are back as they were.',
      ...(kept.length > 0
        ? [`Changed by someone else since, so left alone: ${kept.join(', ')}.`]
        : []),
    ].join('\n\n'),
  );
  changed(deps, row, 'stopped');
}

interface Verified {
  commit: QaSetupCommit;
  /** For QA: when the readiness check passed. */
  provenAt: number | null;
}

/** What the Hub can see for itself of a result the agent calls complete. */
async function verify(
  deps: UnattendedSetupDeps,
  org: DbHandle,
  project: Project,
  session: SessionRow,
  kind: SetupKind,
): Promise<Verified | string> {
  if (!session.worktree_path) return 'The session has no worktree.';
  const { hostPath } = await sessionWorktreeIoFor(session.id, session.worktree_path);
  const git = worktreeGitRunner(hostPath);
  const commit: QaSetupCommit = {
    repoPath: hostPath,
    branch: (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim(),
    headSha: (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim(),
  };
  // A new file counts too: the preview may only work because of it. What git ignores,
  // and what the Hub puts in a worktree itself (`info/exclude`), is not listed.
  const edited = (await git(['status', '--porcelain', '--untracked-files=normal'])).trim();
  if (edited) {
    return `There are changes that are neither committed nor ignored:\n${edited.slice(0, 1000)}`;
  }

  if (kind === 'finalize') {
    const yaml = await fileAt(commit, CI_CONFIG);
    if (yaml === null) return `${CI_CONFIG} is not committed.`;
    if (yaml.includes(STARTER_CI_PLACEHOLDER)) {
      return `${CI_CONFIG} still has the placeholder of the scaffold.`;
    }
    const parsed = parseCiConfig(yaml);
    return parsed.ok
      ? { commit, provenAt: null }
      : `${CI_CONFIG} is not valid: ${parsed.error.message}`;
  }
  if (kind === 'dev_server') {
    if (!isDevServerConfigured(project.prEnv?.devServer)) return 'No dev server config is saved.';
    const runtime = deps.getDevServerRuntime?.() as PreviewRuntimeActiveLookup | null | undefined;
    const status = runtime?.getActiveBySessionId(session.id)?.status ?? 'not started';
    return status === 'ready'
      ? { commit, provenAt: null }
      : `The preview of this session is ${status}, not ready.`;
  }
  if (kind === 'replay') {
    const problem = await replaySetupProblem(
      commit,
      recordingEndpoint(),
      (key) => withDbHandle(org, () => findRumClientProject(key)) === project.id,
    );
    return problem ?? { commit, provenAt: null };
  }
  const proof = await qaSetupProof(org, project, session.id, commit);
  return proof.ok ? { commit, provenAt: proof.at } : proof.message;
}

async function accept(
  deps: UnattendedSetupDeps,
  org: DbHandle,
  row: SetupRecordRow,
  record: SetupRecordBlock,
): Promise<void> {
  // Finalize runs for the active organization only. The sweep ends the run once this one is
  // active again.
  if (!isActive(org)) return;
  const fields = recordFields(record);
  const project = projectOf(org, row.project_id);
  const session = org.stmts.getSession.get(row.session_id) as SessionRow | undefined;
  if (!project || !session) return stop(deps, org, row, 'session_ended', null, fields);

  let result: Verified | string;
  let ships: Awaited<ReturnType<typeof getSessionCommittableChanges>> | null = null;
  try {
    result = await verify(deps, org, project, session, row.kind);
    if (typeof result !== 'string') {
      const io = await sessionWorktreeIoFor(session.id, session.worktree_path!);
      ships = await getSessionCommittableChanges(io);
    }
  } catch (err) {
    result = (err as Error).message;
  }
  if (!isActive(org)) return;
  const now = openUnattendedSetup(row.session_id, org);
  if (now?.status !== 'running') return;
  if (typeof result === 'string') return stop(deps, org, now, 'not_verified', result, fields);
  const nothingToShip =
    ships?.ok === false &&
    (ships.error === 'no_committable_changes' || ships.error === 'no_pushable_commits');
  if (!ships?.ok && !nothingToShip) {
    return stop(deps, org, now, 'not_verified', ships?.message ?? null, fields);
  }

  const { commit, provenAt } = result;
  const at = Date.now();
  const status = nothingToShip ? 'complete' : 'finalizing';
  const accepted = updateRow(org, now, {
    ...fields,
    status,
    commit_sha: commit.headSha,
    branch: commit.branch,
    accepted_at: at,
    ...(nothingToShip ? { finalize_status: 'not_needed', ended_at: at, undo: null } : {}),
  });
  if (!accepted) return;
  idleSince.delete(row.session_id);
  org.stmts.setSessionDevServerWizardProject?.run(null, session.id);
  if (provenAt !== null && finalizeQaMode(project.finalizeQa) === 'off') {
    withDbHandle(org, () =>
      requestQaTurnOn(deps, {
        projectId: project.id,
        session,
        commit,
        provenAt,
        userId: automaticWorkOwner(project),
      }),
    );
    if (nothingToShip) void settleQaTurnOn(deps, project.id, {}, org);
  }
  // The end of this turn starts Finalize at the level every assigned ticket gets.
  if (!nothingToShip) {
    const level = assignedFinalizeAutomationLevel(
      resolveShouldAutoMerge(undefined, project.githubWorkflow),
    );
    org.stmts.updateSessionFinalizeAutomation.run(level, session.id);
  }
  changed(deps, row, status);
}

export interface UnattendedSetupTurn {
  sessionId: string;
  /** The agent's whole reply, before control blocks are stripped from it. */
  text: string;
  /** What the turn asked a person for, in any form that waits for them. */
  asked: string[];
  /** Work the agent left running will start its next turn. */
  willResume: boolean;
}

let hub: UnattendedSetupDeps | null = null;
/**
 * When this Hub came up. A limit is not measured from before: nothing worked on a run
 * while the Hub was down. A hold is not left out, because it stops no run that has begun.
 */
let upSince = 0;

/** Give the turn-end hook and the sweep what the routes get as `deps`. */
export function initUnattendedSetups(deps: UnattendedSetupDeps): void {
  hub = deps;
  upSince = Date.now();
}

/**
 * A turn of the session is over and no further one is scheduled. Never rejects. The
 * end of a fix turn matters only when it asked something: Finalize judges the rest.
 * `org` is the organization the turn began in.
 */
export async function endUnattendedSetupTurn(
  turn: UnattendedSetupTurn,
  org: DbHandle,
  deps: UnattendedSetupDeps | null = hub,
): Promise<void> {
  try {
    const row = openUnattendedSetup(turn.sessionId, org);
    if (!deps || !row) return;
    const asked = turn.asked.length > 0 ? turn.asked.join('\n') : null;
    if (row.status === 'finalizing') {
      if (asked) settleFinalizing(deps, org, row, { asked });
      return;
    }
    if (asked) return stop(deps, org, row, 'asked_a_question', asked);
    const body = findSetupRecordBlock(turn.text);
    if (body === null) {
      if (turn.willResume || waitsForReadiness(org, turn.sessionId)) return;
      return stop(deps, org, row, 'no_record', `The last message ended: ${turn.text.slice(-1000)}`);
    }
    const parsed = parseSetupRecordBlock(body, row.kind);
    if (!parsed.ok) return stop(deps, org, row, 'malformed_record', parsed.error);
    const { record } = parsed;
    if (record.outcome === 'stopped') {
      return stop(deps, org, row, record.reason, record.detail, recordFields(record));
    }
    await accept(deps, org, row, record);
  } catch (err) {
    console.error(`[setup] ending the turn of session ${turn.sessionId} failed:`, err);
  }
}

function waitsForReadiness(org: DbHandle, sessionId: string): boolean {
  return !!org.db.prepare('SELECT 1 FROM qa_readiness_waiters WHERE session_id = ?').get(sessionId);
}

// --- Finalize and lost runs -------------------------------------------------

/** What the session waits on a person for, as the reason and detail of a stopped run. */
function waitForPerson(
  org: DbHandle,
  sessionId: string,
  run: FinalizeRunRow | null,
): { reason: SetupStopReason; detail: string } | null {
  const needs = computeSessionNeedsInput(org.stmts, sessionId);
  if (!needs) return null;
  if (needs === 'review_disputed' || needs === 'review_not_converging') {
    return { reason: 'finalize_needs_person', detail: run?.failure_reason ?? needs };
  }
  return { reason: 'asked_a_question', detail: `The session waits for a person: ${needs}.` };
}

/** Follow the Finalize run of the setup's commit, and end it when it waits for a person. */
function settleFinalizing(
  deps: SetupEndDeps,
  org: DbHandle,
  row: SetupRecordRow,
  seen: {
    /** What the turn that just ended asked a person. */
    asked?: string;
    parkedRunNeedsPerson?: UnattendedSetupSweepSeams['parkedRunNeedsPerson'];
  } = {},
): void {
  const latest = setupFinalizeRun(org, row);
  const now = Date.now();
  const fields = latest && {
    finalize_run_id: latest.id,
    finalize_reason: latest.failure_reason,
    pr_url: latest.pr_url,
  };
  const passed = latest?.status === 'pushed' || latest?.status === 'succeeded';
  // A push under way has passed every check. Its outcome decides.
  if (!passed && latest?.status !== 'pushing') {
    let wait = seen.asked
      ? { reason: 'asked_a_question' as SetupStopReason, detail: seen.asked }
      : waitForPerson(org, row.session_id, latest);
    if (!wait && latest?.status === 'ready_to_push') {
      const held = seen.parkedRunNeedsPerson?.(row.session_id, latest.id);
      if (held) wait = { reason: 'finalize_needs_person', detail: held };
    }
    if (wait) {
      stop(deps, org, row, wait.reason, wait.detail, {
        ...(latest && {
          ...fields,
          finalize_reason: hasEnded(latest) ? latest.failure_reason : 'cancelled',
          finalize_status: 'failed',
        }),
      });
      return;
    }
  }
  if (!latest) {
    if (now - Math.max(row.accepted_at!, upSince) > SETUP_FINALIZE_START_MS) {
      stop(deps, org, row, 'finalize_not_started', null, { finalize_status: 'failed' });
    }
    return;
  }
  if (passed) {
    const done = updateRow(org, row, {
      ...fields,
      finalize_reason: null,
      finalize_status: 'passed',
      status: 'complete',
      undo: null,
      ended_at: now,
    });
    if (done) changed(deps, row, 'complete');
    return;
  }
  if (hasEnded(latest) && now - (latest.ended_at ?? latest.started_at) > SETUP_FINALIZE_RETRY_MS) {
    const why = latest.failure_reason ?? latest.status;
    stop(deps, org, row, 'finalize_failed', why, { ...fields, finalize_status: 'failed' });
    return;
  }
  if (row.finalize_status !== 'running' || row.finalize_run_id !== latest.id) {
    updateRow(org, row, { ...fields, finalize_status: 'running' });
  }
}

/** Since when each running setup's session has had nothing going on. */
const idleSince = new Map<string, number>();

export interface UnattendedSetupSweepSeams {
  isSessionBusy: (sessionId: string) => boolean;
  /** Background work whose end starts the session's next turn. */
  willResume: (sessionId: string) => boolean;
  /** Background work that ended too late for the turn that waited for it, which starts no turn. */
  hasUnreadResults?: (sessionId: string) => boolean;
  startFinalize?: (sessionId: string) => Promise<void>;
  /** Why a run that passed stays unpushed until a person acts, or null when it does not. */
  parkedRunNeedsPerson?: (sessionId: string, runId: string) => string | null;
  now?: () => number;
}

function sweepRunning(
  deps: UnattendedSetupDeps,
  org: DbHandle,
  row: SetupRecordRow,
  seams: UnattendedSetupSweepSeams,
): void {
  const id = row.session_id;
  const now = (seams.now ?? Date.now)();
  const session = org.stmts.getSession.get(id) as SessionRow | undefined;
  if (!session || session.deleted_at) return stop(deps, org, row, 'session_ended', null);
  const busy = seams.isSessionBusy(id);

  const wait = waitForPerson(org, id, null);
  if (wait) {
    stop(deps, org, row, wait.reason, wait.detail);
    if (busy) deps.handleCancel?.(id);
    return;
  }
  if (now - Math.max(row.started_at, upSince) > SETUP_MAX_RUN_MS) {
    stop(deps, org, row, 'timed_out', null);
    if (busy) deps.handleCancel?.(id);
    return;
  }
  const queued = org.stmts.countQueuedMessages.get(id) as { n?: number } | undefined;
  if (busy || queued?.n || seams.willResume(id) || waitsForReadiness(org, id)) {
    idleSince.delete(id);
    return;
  }
  if (seams.hasUnreadResults?.(id)) {
    void deps
      .handleChat(null, {
        type: 'chat',
        agentId: row.agent_id,
        sessionId: id,
        content:
          'A background command you started has finished. Read its result and go on with the unattended setup.',
      })
      .catch((err: unknown) => {
        console.warn(`[setup] resuming session ${id} failed:`, (err as Error).message);
      });
    return;
  }
  const since = idleSince.get(id) ?? now;
  idleSince.set(id, since);
  if (now - since < SETUP_IDLE_MS) return;
  const error = session.last_turn_error ?? null;
  stop(deps, org, row, error ? 'session_failed' : 'session_ended', error);
}

/** End runs nothing will end, and take over what Finalize decided. */
export async function sweepUnattendedSetups(
  seams: UnattendedSetupSweepSeams,
  deps: UnattendedSetupDeps | null = hub,
): Promise<void> {
  if (!deps) return;
  const org = currentDbHandle();
  const rows = org.db
    .prepare(`SELECT * FROM setup_records WHERE ${OPEN}`)
    .all() as SetupRecordRow[];
  for (const row of rows) {
    // Starting Finalize waits. The rest is looked at once this organization is active again.
    if (!isActive(org)) return;
    try {
      if (row.status === 'running') {
        sweepRunning(deps, org, row, seams);
        continue;
      }
      settleFinalizing(deps, org, row, { parkedRunNeedsPerson: seams.parkedRunNeedsPerson });
      // A start the Hub lost to a restart, or held back while the session was busy.
      const now = openUnattendedSetup(row.session_id, org);
      const unstarted = now?.status === 'finalizing' && now.finalize_status === 'not_started';
      if (unstarted && Date.now() - row.accepted_at! > MINUTE) {
        await seams.startFinalize?.(row.session_id);
      }
    } catch (err) {
      console.error(`[setup] ${row.project_id}: checking the ${row.kind} setup failed:`, err);
    }
  }
}

/** Test seam. */
export function __resetUnattendedSetups(): void {
  idleSince.clear();
  hub = null;
  upSince = 0;
}
