/**
 * Who may change the goals of a self-running project, and how a change ships.
 *
 * A person edits them in the project settings: the file is committed in a session of
 * its own and goes through Finalize like any change. An agent edits the file in its own
 * session, and what happens then follows the project's level:
 *
 *   supervised     No automated merge lands a goals file that no person saved
 *                  (`project-goals-merge.ts`). It waits for a person's Merge.
 *   self_running   It merges like any other change, after review.
 *
 * A project with the option off works like any other.
 */
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import type { Request } from 'express';
import type { AuthenticatedRequest } from './auth.js';
import { childEnvFromHub } from './child-env.js';
import { currentDbHandle, withDbHandle, type DbHandle } from './db.js';
import { resolveAgentSpawnEngineAndModel } from './effective-model.js';
import { createAndProvisionCommitTarget } from './finalize/finalize-setup-apply-target.js';
import { sessionIsLockedAfterFinalizePush } from './finalize/post-push-session-lock.js';
import { defaultBranchCommit } from './finalize/qa-setup.js';
import { execGit } from './git-exec.js';
import { orgBroadcast, stayInOrg } from './org-work.js';
import { isPersonStart } from './person-caller.js';
import {
  goalsDocument,
  goalsFileContent,
  gitBlobId,
  parseGoalsFile,
} from './project-goals-file.js';
import { lastGoalEdit, recordGoalEdit } from './project-goals-store.js';
import { goalsAtCommit } from './project-goals.js';
import { hasAtLeastRole } from './roles.js';
import { sessionWorkInProgress } from './session-chat-busy.js';
import { sessionMergedAt } from './session-merge.js';
import { resolveOwnerUserId, setSessionOwner } from './session-ownership.js';
import { markSessionFinalizeAutomation } from './session-ship.js';
import type { ActiveTaskRow, Project, RouteDeps, SessionRow } from './types.js';
import { getUserProjectDefaultFinalizeAutomation } from './user-project-settings.js';
import {
  PROJECT_GOALS_FILE,
  type GoalsEdit,
  type ProjectGoalsWire,
} from '../shared/utils/projectGoals.js';
import { proposeAgentIdFor } from '../shared/utils/projectRules.js';

export type GoalsEditDeps = Pick<
  RouteDeps,
  'config' | 'broadcast' | 'activeProcesses' | 'provisionSessionWorkspace'
>;

export class GoalsEditError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 500,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Why this caller may not edit the goals or enter a number, or null. */
export function goalsWriteRefusal(req: Request): GoalsEditError | null {
  if (!isPersonStart(req)) {
    return new GoalsEditError(
      403,
      'goals_require_person',
      `The goals are edited here by a person signed in to Agent Hub. An agent changes ${PROJECT_GOALS_FILE} in its own session.`,
    );
  }
  const { authLocalOrgBypass, authRole } = req as AuthenticatedRequest;
  if (!authLocalOrgBypass && !hasAtLeastRole(authRole, 'Admin')) {
    return new GoalsEditError(
      403,
      'goals_require_admin',
      'Editing the goals requires the Admin role or higher.',
    );
  }
  return null;
}

/** The file in a worktree. A link is never followed. */
async function goalsTextIn(worktree: string): Promise<string | null> {
  const file = path.join(worktree, PROJECT_GOALS_FILE);
  try {
    return (await fs.lstat(file)).isFile() ? await fs.readFile(file, 'utf8') : null;
  } catch {
    return null;
  }
}

/** The caller's last edit while it is not merged, or null. `org` is the one the project is in. */
export async function pendingGoalsEdit(
  deps: Pick<GoalsEditDeps, 'activeProcesses'>,
  org: DbHandle,
  project: Project,
  userId: string | null,
  current: string | null,
): Promise<ProjectGoalsWire['pending']> {
  const edit = lastGoalEdit(org.db, project.id, userId);
  if (!edit || edit.blob === current) return null;
  const { stmts } = org;
  const session = stmts.getSession.get(edit.sessionId) as SessionRow | undefined;
  if (!session?.worktree_path || session.deleted_at) return null;
  if (withDbHandle(org, () => sessionMergedAt(session, project)) !== null) return null;
  const text = await goalsTextIn(session.worktree_path);
  if (text === null) return null;
  const task = stmts.getActiveTask.get(session.id) as ActiveTaskRow | undefined;
  const busy =
    sessionIsLockedAfterFinalizePush(stmts, session) ||
    !!stmts.getActiveFinalizeRunForSession.get(session.id) ||
    sessionWorkInProgress(session.id, deps.activeProcesses, task);
  return {
    sessionId: session.id,
    agentId: session.agent_id,
    open: !busy,
    document: goalsDocument(text),
  };
}

function contentOf(edit: GoalsEdit): string {
  try {
    const content = edit.goals
      ? goalsFileContent(edit.goals)
      : `${(edit.content ?? '').replace(/\r\n?/g, '\n').trimEnd()}\n`;
    const { error } = parseGoalsFile(content);
    if (error) throw new Error(error);
    return content;
  } catch (err) {
    throw new GoalsEditError(
      400,
      'goals_invalid',
      `These goals do not fit: ${String((err as Error).message)}.`,
    );
  }
}

/** Replace the file in the worktree, without writing through a link the repository has there. */
async function writeGoals(worktree: string, content: string): Promise<void> {
  const file = path.join(worktree, PROJECT_GOALS_FILE);
  const dir = path.dirname(file);
  await fs.mkdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err;
  });
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error('.agent-hub is not a folder');
  const temp = path.join(dir, `.goals.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, content, { flag: 'wx' });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function commitGoals(worktree: string): Promise<void> {
  const who = { name: 'Agent Hub', email: 'agent-hub-bot@local' };
  const opts = {
    cwd: worktree,
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
    env: {
      ...childEnvFromHub(),
      ...{ GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email },
      ...{ GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email },
    },
  };
  await execGit(['add', '--', PROJECT_GOALS_FILE], opts);
  // Only this file, whatever else the session has staged.
  await execGit(['commit', '-o', '-m', 'Update the project goals', '--', PROJECT_GOALS_FILE], opts);
}

async function newSession(
  deps: GoalsEditDeps,
  { stmts }: DbHandle,
  project: Project,
  userId: string | null,
): Promise<{ id: string; worktree_path: string }> {
  // Of this project, not of the one with its id in the organization active by now.
  const agentId = proposeAgentIdFor(project);
  const agent = project.agents?.find((a) => a.id === agentId);
  if (!agent) {
    throw new GoalsEditError(
      409,
      'no_agent',
      'The project has no agent whose session could hold the change. Add a Dev agent first.',
    );
  }
  const { engine, model } = resolveAgentSpawnEngineAndModel(deps.config, agent, userId);
  const target = await createAndProvisionCommitTarget(
    { stmts, provisionSessionWorkspace: deps.provisionSessionWorkspace },
    { agentId: agent.id, name: 'Edit the project goals', engine, model: model ?? '' },
    (id) => setSessionOwner(id, userId),
  );
  if (!target) {
    throw new GoalsEditError(
      409,
      'no_worktree',
      'A session for the change could not be prepared, because the repository could not be copied.',
    );
  }
  const level = getUserProjectDefaultFinalizeAutomation(stmts, userId, project.id);
  if (level) markSessionFinalizeAutomation(stmts, target.id, level);
  return target;
}

const saves = new Map<string, Promise<unknown>>();

/** Run after the saves of this person that are under way. The Hub is one process. */
async function afterOtherSaves<T>(key: string, save: () => Promise<T>): Promise<T> {
  const before = saves.get(key) ?? Promise.resolve();
  const run = before.then(save);
  const settled = run.catch(() => undefined);
  saves.set(key, settled);
  try {
    return await run;
  } finally {
    if (saves.get(key) === settled) saves.delete(key);
  }
}

/** Commit the edit in a session of the caller, ready for Finalize. Throws {@link GoalsEditError}. */
export function saveGoalsEdit(
  deps: GoalsEditDeps,
  req: Request,
  project: Project,
  edit: GoalsEdit,
): Promise<SessionRow> {
  const userId = resolveOwnerUserId(req as AuthenticatedRequest);
  // The organization belongs to the request: the session, the commit and its record go
  // there, whichever one is active by the time each of them is written.
  const org = currentDbHandle();
  const inOrg = { ...deps, broadcast: orgBroadcast(deps.broadcast) };
  // One at a time from the version check to the record of the edit: a second save then
  // finds the first one and is refused, instead of writing the same file or session twice.
  const key = JSON.stringify([org.db.name, project.id, userId]);
  // Pinned too, for what setting up a session looks up by itself.
  return stayInOrg(() => afterOtherSaves(key, () => saveNow(inOrg, org, project, userId, edit)));
}

async function saveNow(
  deps: GoalsEditDeps,
  org: DbHandle,
  project: Project,
  userId: string | null,
  edit: GoalsEdit,
): Promise<SessionRow> {
  const content = contentOf(edit);
  const commit = await defaultBranchCommit(project);
  if (!commit) {
    throw new GoalsEditError(409, 'no_repository', 'The project has no readable repository.');
  }
  const current = (await goalsAtCommit(commit)).version;
  const pending = await pendingGoalsEdit(deps, org, project, userId, current);
  if (pending && !pending.open) {
    throw new GoalsEditError(
      409,
      'goals_edit_under_way',
      'Your last edit is still at work in its session. Wait until it is merged, or delete that session.',
    );
  }
  const base = pending ? pending.document.version : current;
  if (base !== edit.version) {
    throw new GoalsEditError(
      409,
      'goals_changed',
      'The goals were changed since you opened them. Reload the page and edit again.',
    );
  }
  const blob = gitBlobId(content);
  if (blob === base) throw new GoalsEditError(400, 'nothing_changed', 'Nothing was changed.');

  const { stmts } = org;
  const { broadcast } = deps;
  const target = pending
    ? {
        id: pending.sessionId,
        worktree_path: (stmts.getSession.get(pending.sessionId) as SessionRow).worktree_path!,
      }
    : await newSession(deps, org, project, userId);
  try {
    await writeGoals(target.worktree_path, content);
    await commitGoals(target.worktree_path);
  } catch (err) {
    if (!pending) stmts.softDeleteSession.run(target.id);
    throw err;
  }
  recordGoalEdit(org.db, project.id, { sessionId: target.id, blob, userId });
  const messageId = randomUUID();
  stmts.addMessage.run(
    ...[messageId, target.id, 'system'],
    `The project goals were edited in the project settings and committed here (${PROJECT_GOALS_FILE}). Finalize ships the change.`,
    ...Array<null>(7).fill(null),
  );
  stmts.touchSession.run(target.id);
  const session = stmts.getSession.get(target.id) as SessionRow;
  if (pending) {
    broadcast({
      type: 'message',
      sessionId: target.id,
      message: stmts.getMessageById.get(messageId),
    });
  } else {
    broadcast({ type: 'session_created', agentId: session.agent_id, session });
  }
  return session;
}
