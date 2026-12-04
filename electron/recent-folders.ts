/**
 * Folders recently opened with File > Open Folder, newest first, for File >
 * Open Recent. Saved as JSON in userData. Folders that are gone from disk
 * are dropped whenever the list is read.
 */
import { promises as fsp, readFileSync, statSync } from 'fs';
import path from 'path';

/** Local UI to main: record a folder opened with Open Folder. */
export const RECENT_FOLDERS_ADD_CHANNEL = 'recent-folders:add';

/** How many folders File > Open Recent lists. */
export const MAX_RECENT_FOLDERS = 10;

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** An absolute folder path as stored, or null for anything else. */
export function normalizeRecentFolder(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.includes('\0')) return null;
  if (!path.isAbsolute(trimmed)) return null;
  return path.resolve(trimmed);
}

export function createRecentFolders(opts: {
  filePath: string;
  max?: number;
  isDirectory?: (dir: string) => boolean;
  log?: (message: string) => void;
}) {
  const max = opts.max ?? MAX_RECENT_FOLDERS;
  const exists = opts.isDirectory ?? isDirectory;
  const log = opts.log ?? (() => {});
  let folders: string[] | null = null;
  let writing: Promise<void> = Promise.resolve();

  function load(): string[] {
    if (folders) return folders;
    try {
      const parsed = JSON.parse(readFileSync(opts.filePath, 'utf8')) as { folders?: unknown };
      const raw = Array.isArray(parsed.folders) ? parsed.folders : [];
      folders = [...new Set(raw.map(normalizeRecentFolder).filter((f): f is string => !!f))].slice(
        0,
        max,
      );
    } catch {
      folders = [];
    }
    return folders;
  }

  function save(next: string[]): Promise<void> {
    folders = next;
    const body = JSON.stringify({ folders: next });
    writing = writing
      .then(() => fsp.writeFile(opts.filePath, body))
      .catch((err: unknown) => {
        log(`[recent-folders] saving failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    return writing;
  }

  /** The folders still on disk, newest first; missing ones are dropped from the file. */
  function list(): string[] {
    const all = load();
    const present = all.filter((f) => exists(f));
    if (present.length !== all.length) void save(present);
    return present;
  }

  /** Put `folder` first. Returns false when it is not an absolute folder on disk. */
  function add(raw: unknown): boolean {
    const folder = normalizeRecentFolder(raw);
    if (!folder || !exists(folder)) return false;
    void save([folder, ...load().filter((f) => f !== folder)].slice(0, max));
    return true;
  }

  /** Forget `folder`, e.g. when it was picked from the menu after it was removed. */
  function remove(raw: unknown): void {
    const folder = normalizeRecentFolder(raw);
    const all = load();
    if (folder && all.includes(folder)) void save(all.filter((f) => f !== folder));
  }

  function clear(): Promise<void> {
    return save([]);
  }

  return { list, add, remove, clear, flush: () => writing };
}

export type RecentFolders = ReturnType<typeof createRecentFolders>;
