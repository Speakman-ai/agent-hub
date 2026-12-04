/**
 * The folder Code mode opens for a session on this local server: the
 * session's worktree, when the session exists here and the worktree is on
 * disk. Sessions without one are refused with a reason the window can show.
 */
import { statSync } from 'node:fs';

export interface LocalCodeModeSessionRow {
  worktree_path?: string | null;
  deleted_at?: string | null;
}

export type LocalCodeModeFolderResult = { ok: true; folder: string } | { ok: false; error: string };

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function localCodeModeFolder(
  session: LocalCodeModeSessionRow | undefined,
  deps: { isDirectory?: (dir: string) => boolean } = {},
): LocalCodeModeFolderResult {
  if (!session || session.deleted_at) {
    return { ok: false, error: 'This session is not on the local server.' };
  }
  const folder = session.worktree_path?.trim();
  if (!folder) {
    return { ok: false, error: 'This session has no worktree on this computer.' };
  }
  if (!(deps.isDirectory ?? isDirectory)(folder)) {
    return { ok: false, error: 'The session worktree is not on this computer any more.' };
  }
  return { ok: true, folder };
}
