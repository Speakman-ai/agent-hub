/**
 * Whether a newly added project is offered "Set up QA".
 *
 *   Imported (folder, clone, Open Folder)  Its files are scanned when a client
 *                      first asks or a preview runs, never during creation. A web
 *                      interface: offered. None: never offered. No code yet, or
 *                      not clear: treated like a new app.
 *   New app            Offered once a dev-server preview of one of its sessions
 *                      becomes ready and that session's files have a web
 *                      interface. The app may not be merged by then, and setup
 *                      works on the default branch, so the offer says to merge
 *                      first until it is there.
 *
 * What was seen is kept apart from what follows from it: every ready preview is
 * recorded, and the offer is worked out from the records when it is needed.
 *
 * Workflow projects, projects linked from a Hub, projects restored from an
 * export and projects that were there before are not tracked.
 */
import { currentDbHandle, withDbHandle, type DbHandle } from './db.js';
import { resolveDockerAvailability } from './docker-availability.js';
import { worktreeGitRunner } from './finalize/base-drift.js';
import { defaultBranchCommit } from './finalize/qa-setup.js';
import { resolveRunnerBackendKind } from './finalize/runner-backend.js';
import { isLocalBundledServer } from './local-mode.js';
import { getProjectMode, projectWorksInPlace } from './project-mode.js';
import { isOnBranch } from './qa-readiness.js';
import {
  reconcileSessionMerge,
  sessionMergedAt,
  type QaSessionRunDeps,
} from './qa-session-runs.js';
import {
  endQaSetupOffer,
  readQaSetupOfferRow,
  tellQaSetupOfferChanged,
} from './qa-setup-offer-store.js';
import type { QaSetupPreviewRow } from './qa-setup-schema.js';
import { scanQaSetupRepo } from './qa-setup-scan.js';
import { qaSetupState, qaTurnOnProjectFor } from './qa-setup-turn-on.js';
import { openOrgDatabases } from './org-databases.js';
import { pickMainDevAgent } from './routing.js';
import { sessionWorktreeIoFor } from './session-worktree-io.js';
import type { Project, RouteDeps, SessionRow } from './types.js';
import { finalizeQaMode } from '../shared/utils/finalizeQa.js';
import type { QaSetupOffer } from '../shared/utils/qaSetup.js';

type MergeDeps = Pick<RouteDeps, 'broadcast'> &
  Pick<QaSessionRunDeps, 'config' | 'resolveGithubToken' | 'githubFetch'>;

/**
 * Whether Finalize runs for the project and can start an environment. A desktop
 * project that works in its folder has no Finalize, and one without Docker has
 * nothing to run the readiness check on.
 */
function canRunQa(project: Project): boolean {
  if (projectWorksInPlace(project)) return false;
  return (
    !isLocalBundledServer() ||
    resolveRunnerBackendKind() === 'remote' ||
    resolveDockerAvailability().enabled
  );
}

function canStartSetup(project: Project): boolean {
  if (getProjectMode(project) === 'workflow' || !project.cwd || !pickMainDevAgent(project)) {
    return false;
  }
  if (finalizeQaMode(project.finalizeQa) !== 'off' || !canRunQa(project)) return false;
  const { notApplicable, turnOn } = qaSetupState(project.id);
  return !notApplicable && !turnOn;
}

/** The folder a session works in. */
async function sessionFolder(session: SessionRow, project: Project): Promise<string | null> {
  if (!session.worktree_path) return project.cwd || null;
  return (await sessionWorktreeIoFor(session.id, session.worktree_path)).hostPath;
}

/**
 * Whether the app that was seen running in a session is on the default branch.
 * What else is there says nothing: a new project starts with a scaffold. So the
 * session merged since then, or it has nothing that the default branch lacks.
 */
async function hasLanded(
  deps: MergeDeps,
  org: DbHandle,
  project: Project,
  session: SessionRow,
  since: number,
): Promise<boolean> {
  await withDbHandle(org, () => reconcileSessionMerge(deps, session, project));
  const mergedAt = withDbHandle(org, () => sessionMergedAt(session, project));
  if (mergedAt !== null && mergedAt >= since) return true;
  const tip = await defaultBranchCommit(project);
  if (!tip) return false;
  try {
    const git = worktreeGitRunner((await sessionFolder(session, project))!);
    if ((await git(['status', '--porcelain'])).trim()) return false;
    return await isOnBranch(tip, (await git(['rev-parse', 'HEAD'])).trim());
  } catch {
    // The worktree is gone, so only a recorded merge would tell.
    return false;
  }
}

async function isRepository(folder: string): Promise<boolean> {
  try {
    await worktreeGitRunner(folder)(['rev-parse', '--git-dir']);
    return true;
  } catch {
    return false;
  }
}

/**
 * What the previews that ran so far say: whether one showed an app, and whether
 * that app is on the default branch.
 */
async function appSeenRunning(
  deps: MergeDeps,
  org: DbHandle,
  project: Project,
): Promise<QaSetupOffer> {
  const agents = new Set(project.agents.map((a) => a.id));
  const previews = org.db
    .prepare('SELECT * FROM qa_setup_previews ORDER BY rowid DESC')
    .all() as QaSetupPreviewRow[];
  let seen: QaSetupOffer = null;
  for (const preview of previews) {
    if (!agents.has(preview.agent_id)) continue;
    const session = org.stmts.getSession.get(preview.session_id) as SessionRow | undefined;
    if (!session) continue;
    if (!preview.has_app) {
      const folder = await sessionFolder(session, project);
      const found = !!folder && scanQaSetupRepo(folder).webInterface.found === true;
      org.db
        .prepare(
          found
            ? 'UPDATE qa_setup_previews SET has_app = 1 WHERE session_id = @id'
            : 'UPDATE qa_setup_previews SET since = @now WHERE session_id = @id AND has_app = 0',
        )
        .run(found ? { id: session.id } : { id: session.id, now: Date.now() });
      if (!found) continue;
    }
    if (await hasLanded(deps, org, project, session, preview.since)) return 'ready';
    if (!session.deleted_at) seen = 'after_merge';
  }
  return seen;
}

/**
 * What to offer now, worked out from the project's files and the previews that
 * ran. Both callers, a client that asks and a preview that became ready, go
 * through here, so it does not matter which comes first.
 */
export async function loadQaSetupOffer(deps: MergeDeps, project: Project): Promise<QaSetupOffer> {
  const org = currentDbHandle();
  const row = readQaSetupOfferRow(project.id);
  if (!row || !canStartSetup(project)) return null;
  // Setup works in a worktree, and its result has to be merged.
  if (!(await isRepository(project.cwd!))) return null;
  let offer: QaSetupOffer = row.status === 'ready' ? 'ready' : null;
  if (row.status === 'added') {
    const tip = await defaultBranchCommit(project);
    const { empty, webInterface, truncated } = scanQaSetupRepo(project.cwd!);
    if (webInterface.found === false && !empty && !truncated) {
      withDbHandle(org, () => endQaSetupOffer(deps, project.id));
      return null;
    }
    // Without a commit there is nothing setup could start from yet.
    if (webInterface.found && tip) offer = 'ready';
  }
  offer ??= await appSeenRunning(deps, org, project);
  // Changes nothing when the offer was ended in the meantime.
  const open = org.db
    .prepare(
      `UPDATE qa_setup_offers SET status = CASE status WHEN 'ready' THEN status ELSE ? END
        WHERE project_id = ?`,
    )
    .run(offer === 'ready' ? 'ready' : 'waiting_for_app', project.id).changes;
  return open ? offer : null;
}

/**
 * Remember that a session's preview became ready, whatever state the offer is in
 * and whichever org is active. What it means is worked out in `loadQaSetupOffer`.
 */
function rememberPreview(sessionId: string): void {
  for (const { orgId, handle } of openOrgDatabases()) {
    try {
      handle?.db
        .prepare(
          `INSERT OR IGNORE INTO qa_setup_previews (session_id, agent_id, since)
           SELECT id, agent_id, ? FROM sessions
            WHERE id = ? AND EXISTS (SELECT 1 FROM qa_setup_offers WHERE status != 'ready')`,
        )
        .run(Date.now(), sessionId);
    } catch (err) {
      console.warn(`[qa-setup] org ${orgId}: a preview was not recorded:`, err);
    }
  }
}

type ObserverDeps = MergeDeps & Pick<RouteDeps, 'findAgent'>;

async function previewIsReady(deps: ObserverDeps, sessionId: string): Promise<void> {
  rememberPreview(sessionId);
  const session = currentDbHandle().stmts.getSession.get(sessionId) as SessionRow | undefined;
  const project = session && deps.findAgent(session.agent_id)?.project;
  const row = project && readQaSetupOfferRow(project.id);
  if (!row || row.status === 'ready') return;
  if (await loadQaSetupOffer(deps, project!)) tellQaSetupOfferChanged(deps, project!.id);
}

/** Reacts to a preview that became ready, and to merges, which can let setup start. */
export function observeBroadcastForQaSetupOffer(
  data: Record<string, unknown>,
  deps: ObserverDeps,
): void {
  if (data.type === 'agenthub_preview' && data.kind === 'preview') {
    if (typeof data.sessionId !== 'string') return;
    void previewIsReady(deps, data.sessionId).catch((err: unknown) => {
      console.warn(`[qa-setup] looking at the preview of ${data.sessionId as string} failed:`, err);
    });
    return;
  }
  const merged = qaTurnOnProjectFor(data);
  if (merged && readQaSetupOfferRow(merged)) tellQaSetupOfferChanged(deps, merged);
}
