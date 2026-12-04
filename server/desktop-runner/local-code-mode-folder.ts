/**
 * The folder Code mode opens for a session on this local server: the
 * session's worktree when it has one, or, for a session that works in place
 * (an Open Folder project), its own project's folder. Either must be on disk.
 * The folder always comes from the session row and its project, never from
 * the page asking, so a page cannot name an arbitrary path.
 */
import { statSync } from 'node:fs';

export interface LocalCodeModeSessionRow {
  project_id?: string | null;
  worktree_path?: string | null;
  use_worktree?: number | null;
  sidebar_parent_id?: string | null;
  deleted_at?: string | null;
}

export interface LocalCodeModeProject {
  id: string;
  cwd?: string | null;
  mode?: string | null;
  workspaceKind?: string | null;
  organizationId?: string | null;
}

export type LocalCodeModeFolderResult = { ok: true; folder: string } | { ok: false; error: string };

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Mirrors `sessionWorksInPlace` (project-mode.ts) for a local server: no
 * worktree, not a sidebar riding its parent's checkout, `use_worktree = 0`,
 * and a project that is not an internal workflow.
 */
function worksInPlace(
  session: LocalCodeModeSessionRow,
  project: LocalCodeModeProject | null | undefined,
): boolean {
  if (!project) return false;
  // getProjectMode's workflow test: these projects have no code folder to open.
  if (project.mode === 'workflow' || project.workspaceKind === 'organization') return false;
  if (project.organizationId) return false;
  if (session.sidebar_parent_id || session.worktree_path?.trim()) return false;
  return Number(session.use_worktree ?? 1) === 0;
}

export function localCodeModeFolder(
  session: LocalCodeModeSessionRow | undefined,
  deps: {
    /** Looks up the session's own project by id. */
    getProject?: (projectId: string) => LocalCodeModeProject | null | undefined;
    isDirectory?: (dir: string) => boolean;
  } = {},
): LocalCodeModeFolderResult {
  if (!session || session.deleted_at) {
    return { ok: false, error: 'This session is not on the local server.' };
  }
  const exists = deps.isDirectory ?? isDirectory;
  const worktree = session.worktree_path?.trim();
  if (worktree) {
    if (!exists(worktree)) {
      return { ok: false, error: 'The session worktree is not on this computer any more.' };
    }
    return { ok: true, folder: worktree };
  }
  const project = session.project_id ? deps.getProject?.(session.project_id) : null;
  if (project && project.id === session.project_id && worksInPlace(session, project)) {
    const folder = project.cwd?.trim();
    if (!folder) return { ok: false, error: 'This project has no folder on this computer.' };
    if (!exists(folder)) {
      return { ok: false, error: 'The project folder is not on this computer any more.' };
    }
    return { ok: true, folder };
  }
  return { ok: false, error: 'This session has no worktree on this computer.' };
}
