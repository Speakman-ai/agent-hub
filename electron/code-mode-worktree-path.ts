/**
 * Resolves a file path the panel asks to open against the session worktree.
 *
 * The path comes from chat text, so it is untrusted: relative paths are taken
 * from the worktree root, absolute ones must already point inside it. Both
 * sides go through realpath before the containment check, so `..` segments
 * and symlinks that lead out of the worktree are refused.
 */
import { promises as fsp } from 'fs';
import path from 'path';
import { MAX_PATH_LENGTH } from './code-mode-editor-protocol.js';

export interface FileOpenRequest {
  path: string;
  line?: number;
  column?: number;
}

export type WorktreePathResult =
  | { ok: true; path: string; relative: string }
  | { ok: false; error: string };

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/** Validates the panel's `openFile` payload; the path is only checked for shape here. */
export function parseFileOpenRequest(
  raw: unknown,
): { ok: true; value: FileOpenRequest } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Missing file.' };
  const r = raw as Record<string, unknown>;
  const p = typeof r.path === 'string' ? r.path.trim() : '';
  if (!p || p.length > MAX_PATH_LENGTH || p.includes('\0')) {
    return { ok: false, error: 'That is not a file path.' };
  }
  const line = positive(r.line);
  const column = positive(r.column);
  return {
    ok: true,
    value: { path: p, ...(line ? { line } : {}), ...(column ? { column } : {}) },
  };
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  // `..config` is a child; only `..` itself or `../…` leaves the root.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export async function resolveWorktreePath(
  worktree: string,
  requested: string,
): Promise<WorktreePathResult> {
  const shown = requested.length > 200 ? `${requested.slice(0, 200)}…` : requested;
  let root: string;
  try {
    root = await fsp.realpath(worktree);
  } catch {
    return { ok: false, error: 'The session worktree is not on this machine anymore.' };
  }
  const candidate = path.isAbsolute(requested)
    ? path.normalize(requested)
    : path.resolve(root, requested);
  // Checked before touching the disk so a path outside is refused, not reported missing.
  if (!inside(root, candidate) && !inside(path.resolve(worktree), candidate)) {
    return { ok: false, error: `${shown} is outside this session's worktree.` };
  }
  let real: string;
  try {
    real = await fsp.realpath(candidate);
  } catch {
    return { ok: false, error: `${shown} does not exist in this worktree.` };
  }
  if (!inside(root, real)) {
    return { ok: false, error: `${shown} is outside this session's worktree.` };
  }
  const stat = await fsp.stat(real);
  if (!stat.isFile()) return { ok: false, error: `${shown} is a folder, not a file.` };
  return { ok: true, path: real, relative: path.relative(root, real).split(path.sep).join('/') };
}

/** A `.git` folder or file, in any case: macOS and Windows disks ignore case. */
function isGitMetadata(segment: string): boolean {
  return segment.toLowerCase() === '.git';
}

/**
 * Resolves a worktree-relative path that may not exist yet, for writes that
 * recreate or delete a file. The nearest existing parent folder goes through
 * realpath and must be inside the worktree, so a symlinked folder cannot
 * lead the write out, and the result must not be inside any `.git`, so it
 * cannot reach git metadata either. The last segment itself is not followed.
 */
export async function resolveWorktreeTarget(
  worktree: string,
  relative: string,
): Promise<WorktreePathResult> {
  let root: string;
  try {
    root = await fsp.realpath(worktree);
  } catch {
    return { ok: false, error: 'The session worktree is not on this machine anymore.' };
  }
  const segments = relative.split('/');
  if (
    !relative ||
    relative.length > MAX_PATH_LENGTH ||
    relative.includes('\0') ||
    relative.includes('\\') ||
    path.isAbsolute(relative) ||
    segments.some((s) => s === '' || s === '.' || s === '..') ||
    segments.some(isGitMetadata)
  ) {
    return { ok: false, error: `${relative} is not a path inside this worktree.` };
  }
  const candidate = path.join(root, ...segments);
  let dir = path.dirname(candidate);
  let realDir: string | null = null;
  while (inside(root, dir)) {
    try {
      realDir = await fsp.realpath(dir);
      break;
    } catch {
      if (dir === root) break;
      dir = path.dirname(dir);
    }
  }
  if (!realDir || !inside(root, realDir)) {
    return { ok: false, error: `${relative} is outside this session's worktree.` };
  }
  const resolved = path.join(realDir, path.relative(dir, candidate));
  const resolvedRelative = path.relative(root, resolved).split(path.sep).join('/');
  // Checked again after realpath: a symlinked folder can lead into .git.
  if (resolvedRelative.split('/').some(isGitMetadata)) {
    return { ok: false, error: `${relative} leads into git metadata.` };
  }
  return {
    ok: true,
    path: resolved,
    relative: resolvedRelative,
  };
}
