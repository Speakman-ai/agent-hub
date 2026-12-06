/** Lazy filesystem access. Every directory and mutation is checked against the session root. */
import { promises as fs, watch, type FSWatcher } from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  createWorktreeEntry,
  listWorktreeDirectory,
  type WorktreeDirectoryEntry,
  type WorktreeWriteHooks,
  trashWorktreeEntry,
  renameWorktreeEntry,
  resolveWorktreePath,
  resolveWorktreeTarget,
} from './code-mode-worktree-path.js';
import type { CodeFileEntry, CodeFilesRequest, CodeFilesResult } from '../shared/codeViewFiles.js';

const exec = promisify(execFile);
export function parseFileStatus(raw: string): Map<string, CodeFileEntry['status']> {
  const result = new Map<string, CodeFileEntry['status']>();
  const records = raw.split('\0');
  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    if (row.length < 4) continue;
    const xy = row.slice(0, 2);
    const name = row.slice(3).replace(/\/$/, '');
    result.set(name, xy === '??' ? 'U' : xy.includes('D') ? 'D' : /[AR]/.test(xy) ? 'A' : 'M');
    if (/[RC]/.test(xy)) i++;
  }
  return result;
}
async function status(root: string): Promise<Map<string, CodeFileEntry['status']>> {
  try {
    const { stdout } = await exec(
      'git',
      ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=normal'],
      { cwd: root, timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
    );
    return parseFileStatus(stdout);
  } catch {
    return new Map();
  }
}
async function ignoredPaths(root: string, paths: string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  // stdin avoids argument length limits and treats filenames beginning with '-' as names.
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      ['check-ignore', '-z', '--stdin'],
      { cwd: root, timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
      (_err, stdout) => resolve(new Set(stdout.split('\0').filter(Boolean))),
    );
    child.stdin?.end(paths.join('\0') + '\0');
  });
}
export interface FilesShell {
  trashItem(path: string): Promise<void>;
  showItemInFolder(path: string): void;
  copy(text: string): void;
}
export function createCodeViewFiles(
  root: string,
  shell: FilesShell,
  changed: () => void,
  readHooks: WorktreeWriteHooks = {},
) {
  const watchers = new Map<string, { watcher: FSWatcher; stale: boolean }>();
  let watchEpoch = 0;
  let disposed = false;
  let watching = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let signature = '';
  let pendingStatus: Promise<Map<string, CodeFileEntry['status']>> | null = null;
  const readStatus = () => {
    pendingStatus ??= status(root).finally(() => {
      pendingStatus = null;
    });
    return pendingStatus;
  };
  function notify() {
    if (disposed || !watching || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!disposed && watching) changed();
    }, 60);
  }
  async function checked(relative: string, kind: 'directory' | 'any' = 'any') {
    if (typeof relative !== 'string' || relative.includes('\0')) throw new Error('Invalid path.');
    if (relative !== '') {
      const target = await resolveWorktreeTarget(root, relative);
      if (!target.ok) throw new Error(target.error);
    }
    const target = await resolveWorktreePath(root, relative || '.', kind);
    if (!target.ok) throw new Error(target.error);
    if (target.relative.split('/').some((s) => s.toLowerCase() === '.git'))
      throw new Error('Git metadata is not available in Files.');
    return target;
  }
  async function watchDirectory(relative: string) {
    if (!watching || disposed) return;
    const previous = watchers.get(relative);
    if (previous && !previous.stale) return;
    const epoch = watchEpoch;
    const dir = await checked(relative, 'directory');
    // A concurrent refresh may already have installed the replacement, or the
    // session may have stopped watching while containment checks were pending.
    if (!watching || disposed || epoch !== watchEpoch || watchers.get(relative) !== previous)
      return;
    const watcher = watch(dir.path, (event) => {
      if (watchers.get(relative) !== observation) return;
      // Rename also means child creation/deletion. Keep observing until the
      // next read installs a replacement, including when the directory moved.
      if (event === 'rename') observation.stale = true;
      notify();
    });
    const observation = { watcher, stale: false };
    watcher.on('error', () => {
      watcher.close();
      if (watchers.get(relative) !== observation) return;
      watchers.delete(relative);
      notify();
    });
    watchers.set(relative, observation);
    previous?.watcher.close();
  }
  async function list(relative: string): Promise<CodeFilesResult> {
    const git = await readStatus();
    let children: WorktreeDirectoryEntry[] = [];
    try {
      // Observe before enumeration: every later change either enters this
      // snapshot or invalidates it. Names still come only from the anchored read.
      await watchDirectory(relative);
      children = await listWorktreeDirectory(root, relative, readHooks);
    } catch (err) {
      // A deleted tracked directory is a virtual ancestor of its deleted files.
      // Validate its nearest existing parent before exposing those git paths.
      const target = relative ? await resolveWorktreeTarget(root, relative) : null;
      if (
        !target?.ok ||
        ![...git].some(([p, state]) => state === 'D' && p.startsWith(relative + '/'))
      )
        throw err;
      try {
        await fs.lstat(target.path);
        throw err;
      } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    const entries: CodeFileEntry[] = [];
    for (const child of children) {
      if (child.name.toLowerCase() === '.git') continue;
      const childPath = relative ? `${relative}/${child.name}` : child.name;
      const directory = child.directory;
      const own = git.get(childPath);
      const nested = directory ? [...git].find(([p]) => p.startsWith(childPath + '/'))?.[1] : null;
      entries.push({
        name: child.name,
        path: childPath,
        directory,
        exists: true,
        ignored: false,
        status: own ?? nested ?? null,
      });
    }
    // Deleted tracked files remain visible, including a deleted directory's ancestors.
    for (const [file, state] of git) {
      if (state !== 'D' || (relative && !file.startsWith(relative + '/'))) continue;
      const tail = relative ? file.slice(relative.length + 1) : file;
      const name = tail.split('/')[0];
      if (!name || entries.some((e) => e.name === name)) continue;
      entries.push({
        name,
        path: relative ? `${relative}/${name}` : name,
        directory: tail.includes('/'),
        exists: false,
        ignored: false,
        status: 'D',
      });
    }
    const ignored = await ignoredPaths(
      root,
      entries.map((e) => e.path),
    );
    for (const entry of entries) {
      entry.ignored = ignored.has(entry.path);
      // Porcelain normal collapses a wholly untracked directory to one path.
      // Its lazily listed descendants inherit U unless git ignores them.
      if (
        !entry.ignored &&
        entry.status === null &&
        entry.path
          .split('/')
          .slice(0, -1)
          .some((_, i, parts) => git.get(parts.slice(0, i + 1).join('/')) === 'U')
      )
        entry.status = 'U';
    }
    entries.sort(
      (a, b) =>
        Number(b.directory) - Number(a.directory) ||
        a.name.localeCompare(b.name, undefined, { numeric: true }),
    );
    return { ok: true, entries, changes: git.size };
  }
  function stop() {
    watching = false;
    watchEpoch++;
    for (const { watcher } of watchers.values()) watcher.close();
    watchers.clear();
    clearInterval(poll);
    clearTimeout(timer);
    timer = undefined;
  }
  async function request(req: CodeFilesRequest): Promise<CodeFilesResult> {
    try {
      if (disposed) throw new Error('This Files tree is closed.');
      if (req.op === 'unwatch') {
        stop();
        return { ok: true };
      }
      if (req.op === 'watch') {
        if (!watching) {
          watching = true;
          const epoch = watchEpoch;
          await watchDirectory('');
          if (!watching || disposed || epoch !== watchEpoch) return { ok: true };
          // Git changes can originate in collapsed folders or the worktree's external git dir.
          poll = setInterval(async () => {
            if (polling || disposed) return;
            polling = true;
            try {
              const next = JSON.stringify([...(await readStatus())]);
              if (signature !== next) {
                signature = next;
                notify();
              }
            } finally {
              polling = false;
            }
          }, 650);
          poll.unref?.();
        }
        return { ok: true };
      }
      if (req.op === 'list') return await list(req.path);
      if (!('path' in req) || typeof req.path !== 'string' || !req.path)
        throw new Error('Choose a file or folder.');
      if (req.op === 'newFile' || req.op === 'newFolder') {
        const target = await resolveWorktreeTarget(root, req.path);
        if (!target.ok) throw new Error(target.error);
        await checked(
          path.posix.dirname(req.path) === '.' ? '' : path.posix.dirname(req.path),
          'directory',
        );
        const created = await createWorktreeEntry(root, req.path, req.op === 'newFolder');
        if (!created.ok) throw new Error(created.error);
      } else {
        if (req.op !== 'copyPath' && req.op !== 'copyRelativePath') await checked(req.path);
        const source = await resolveWorktreeTarget(root, req.path);
        if (!source.ok) throw new Error(source.error);
        if (req.op === 'trash') {
          if (req.confirmed !== true) throw new Error('Confirm moving this item to the trash.');
          const trashed = await trashWorktreeEntry(root, req.path, (staged) =>
            shell.trashItem(staged),
          );
          if (!trashed.ok) throw new Error(trashed.error);
        } else if (req.op === 'rename') {
          const target = await resolveWorktreeTarget(root, req.destination);
          if (!target.ok) throw new Error(target.error);
          await checked(
            path.posix.dirname(req.destination) === '.' ? '' : path.posix.dirname(req.destination),
            'directory',
          );
          const renamed = await renameWorktreeEntry(root, req.path, req.destination);
          if (!renamed.ok) throw new Error(renamed.error);
        } else if (req.op === 'reveal') shell.showItemInFolder(source.path);
        else if (req.op === 'copyPath') shell.copy(source.path);
        else if (req.op === 'copyRelativePath') shell.copy(req.path);
        else throw new Error('Unknown file operation.');
      }
      notify();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return {
    request,
    dispose() {
      disposed = true;
      stop();
    },
  };
}
