import path from 'path';
import { isLocalBundledServer } from './local-mode.js';
import type { Project, ProjectMode } from './types.js';

export type { ProjectMode };

/** Effective mode — missing or unknown values default to dev. */
export function getProjectMode(project: Project | null | undefined): ProjectMode {
  if (
    project?.workspaceKind === 'organization' ||
    project?.organizationId ||
    project?.mode === 'workflow'
  )
    return 'workflow';
  return 'dev';
}

/**
 * A workflow (no-code) project's durable resource directory. Workflow
 * sessions never get a per-session worktree — they run directly in
 * `project.cwd` — so this is the single shared home where all of a no-code
 * project's agent-produced files live. It sits under the project's managed
 * data dir (`<projectsDir>/<id>/workspace`), which is durable (never wiped
 * except on explicit project deletion), unlike the historical `/tmp`
 * placeholder that collided across projects and vanished on reboot.
 */
export function getWorkflowWorkspaceDir(projectDataDir: string): string {
  return path.join(projectDataDir, 'workspace');
}

/**
 * Placeholder cwds that older workflow-create paths stamped when the mode
 * had no real working directory: the client's `/tmp` default and the
 * server's `config.defaultCwd` fallback (or an empty string). These carry
 * no user intent, so backfill may safely repoint them at the managed
 * workspace dir. A cwd the user set to anything else is left untouched.
 */
export function isPlaceholderWorkflowCwd(
  cwd: string | null | undefined,
  defaultCwd: string,
): boolean {
  if (!cwd) return true;
  const trimmed = cwd.replace(/\/+$/, '');
  return trimmed === '/tmp' || trimmed === defaultCwd.replace(/\/+$/, '');
}

/**
 * A local desktop project whose sessions edit the picked folder directly, the
 * way an editor opens a folder: no per-session worktree, no Finalize. Only a
 * local bundled server honors the flag, so a project record copied onto a
 * hosted Hub keeps worktree isolation.
 */
export function projectWorksInPlace(project: Project | null | undefined): boolean {
  if (!isLocalBundledServer()) return false;
  if (!project || getProjectMode(project) === 'workflow') return false;
  return project.workInPlace === true;
}

/**
 * A project that lives only in the desktop app: a local bundled server and no
 * link to a Hub project. Its board, epics and sessions are all on this
 * computer, so its epic workers run here and never wait on a machine.
 */
export function isLocalOnlyProject(project: Project | null | undefined): boolean {
  return isLocalBundledServer() && !!project && !project.remoteLink;
}

/**
 * `use_worktree` for an epic worker. Workers of one phase run in parallel, so
 * each gets its own worktree even on a project that works in place; only
 * organization workflows, which have no repo, run without one.
 */
export function epicWorkerUseWorktreeFlag(project: Project | null | undefined): 0 | 1 {
  if (project?.workspaceKind === 'organization' || project?.organizationId) return 0;
  return 1;
}

/**
 * `workInPlace` value to stamp on a project created through the API. On a
 * local bundled server a new project works in place unless the caller asks
 * for worktrees (`false`); a hosted Hub never stamps it.
 */
export function workInPlaceForNewProject(requested: unknown): boolean | undefined {
  if (!isLocalBundledServer()) return undefined;
  return requested !== false;
}

/**
 * `sessions.use_worktree` default for new rows: 1 for dev projects, 0 for
 * internal organization workflows and for local projects that work in place.
 * The flag is kept on the row so internal callers (e.g., dev-server wizard)
 * can still spawn shared-checkout sessions when they need to.
 */
export function defaultSessionUseWorktreeFlag(project: Project | null | undefined): 0 | 1 {
  if (project?.workspaceKind === 'organization' || project?.organizationId) return 0;
  return projectWorksInPlace(project) ? 0 : 1;
}

/**
 * True when this session edits the project folder directly. Keyed on the
 * session's own `use_worktree = 0`, fixed at creation, not on the project's
 * current `workInPlace`: flipping the project setting changes only the default
 * for new sessions, never how an existing session is prompted or guarded. On a
 * local server every dev session without a worktree (and that is not a
 * sidebar riding its parent's checkout) runs in the project folder.
 */
export function sessionWorksInPlace(
  project: Project | null | undefined,
  session:
    | {
        use_worktree: number;
        worktree_path?: string | null;
        sidebar_parent_id?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!session || !isLocalBundledServer()) return false;
  if (!project || getProjectMode(project) === 'workflow') return false;
  if (session.sidebar_parent_id || session.worktree_path) return false;
  return !sessionUsesWorktree(session);
}

/** True only when the session row explicitly opted into worktree isolation. */
export function sessionUsesWorktree(session: { use_worktree: number }): boolean {
  return Number(session.use_worktree) === 1;
}
