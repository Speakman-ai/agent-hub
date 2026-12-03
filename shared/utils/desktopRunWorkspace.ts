/**
 * The branch a desktop-run session has checked out on its machine, as the
 * desktop app last reported it. Shown in the session header on web, mobile
 * and Electron.
 */
import { isDesktopRunSession, type DesktopRunSessionFields } from './desktopRunSession';

export interface DesktopRunWorkspaceFields extends DesktopRunSessionFields {
  runner_branch?: string | null;
  runner_worktree_name?: string | null;
}

/** The reported branch, or null for other sessions and before the first report. */
export function runnerBranchLabel(s: DesktopRunWorkspaceFields | null | undefined): string | null {
  if (!s || !isDesktopRunSession(s)) return null;
  return s.runner_branch?.trim() || null;
}

/**
 * Header text: the branch and, when known, the folder it is checked out in
 * on the machine. Only the folder's name is known: paths never leave it.
 */
export function runnerWorkspaceLabel(
  s: DesktopRunWorkspaceFields | null | undefined,
): string | null {
  const branch = runnerBranchLabel(s);
  if (!branch) return null;
  const folder = s?.runner_worktree_name?.trim();
  return folder ? `${branch} · ${folder}` : branch;
}

/** Hover text: the branch and the folder it is checked out in on the machine. */
export function runnerBranchTitle(s: DesktopRunWorkspaceFields | null | undefined): string | null {
  const branch = runnerBranchLabel(s);
  if (!branch) return null;
  const folder = s?.runner_worktree_name?.trim();
  return folder ? `Branch ${branch} in ${folder}` : `Branch ${branch}`;
}
