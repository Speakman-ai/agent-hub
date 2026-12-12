/**
 * The browser Code view's file operations on one session folder: the change
 * list, per-file and per-commit diffs, a directory listing, and reading and
 * saving a single file.
 *
 * The Hub runs these against its own worktrees; a desktop app runs the same
 * code against the folder of a session that runs on it, answering the Hub's
 * `code-files` frame. So a desktop-run session is never read or written
 * through a Hub path.
 *
 * Saving is compare-and-write: the caller sends the version it read, and the
 * write is refused when the file on disk no longer has that version (an agent
 * or another tab wrote it since).
 *
 * Session folders always live on the host running this code
 * (`SessionWorktreeIo.sharing` is `host-shared`), so file ops work on real
 * paths under `io.hostPath` with symlinks resolved; git ops go through the io.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  chmod,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat as fsStat,
  writeFile,
} from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { SessionWorktreeIo } from './session-env/worktree-io.js';
import { sessionWorksInPlace } from './project-mode.js';
import type { Project } from './types.js';
import {
  CODE_FILES_CONTENT_MAX,
  CODE_FILES_OPS,
  type CodeFilesOp,
} from '../shared/utils/desktopRunnerProtocol.js';
import {
  computeCommitFileDiff,
  computeCommitFiles,
  computeFileDiff,
  computeSessionChanges,
  isHubManagedChangePath,
  isInsideGitWorkTree,
  listSessionChangedPaths,
  listSessionCommits,
  parseCommitSha,
  resolveWorktreeRelativePath,
} from './session-changes.js';

/** Largest file the editor opens or saves. Larger files show a placeholder. */
export const MAX_EDITABLE_FILE_BYTES = CODE_FILES_CONTENT_MAX;
/** Most entries one directory listing returns. */
export const MAX_DIR_ENTRIES = 2_000;
/** Bytes scanned for a NUL to call a file binary (what git does too). */
const BINARY_SNIFF_BYTES = 8_000;

export { CODE_FILES_OPS, type CodeFilesOp };

export interface CodeFilesOpRequest {
  op: CodeFilesOp;
  /** File (or, for `list`, folder) relative to the session folder. */
  path?: string | null;
  sha?: string | null;
  /** `write`: the new text. */
  content?: string | null;
  /** `write`: the version the editor read; the save is refused if it moved. */
  version?: string | null;
  /** `changes`: only committed work (merge-base against HEAD). */
  committed?: boolean;
}

/** Where the ops read: a branch diff against `baseBranch`, or an in-place folder against HEAD. */
export interface CodeFilesTarget {
  io: SessionWorktreeIo;
  mode: 'branch' | 'working-tree';
  baseBranch: string | null;
  /**
   * What writes the folder without asking right now, if anything: an agent
   * turn (`true` or `'agent'`), or a Hub background shell the agent started
   * and left running (`'background_shell'`). Saves are refused then: the
   * filesystem has no compare-and-swap, so a browser save is only safe while
   * no other writer is active. Must be synchronous; it is called again right
   * before the rename.
   */
  writerActive?: () => ActiveWriter | boolean | null;
}

/** A writer the Hub knows about and a save waits for. */
export type ActiveWriter = 'agent' | 'background_shell' | 'session_move';

/** An HTTP status and JSON body, so the Hub can answer with a machine's reply as is. */
export interface CodeFilesReply {
  status: number;
  body: Record<string, unknown>;
}

export interface FileEntry {
  name: string;
  path: string;
  directory: boolean;
}

/** Content version: the sha256 of the bytes on disk. */
export function contentVersion(bytes: Buffer | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

export function looksBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

const fail = (status: number, error: string, message?: string): CodeFilesReply => ({
  status,
  body: message ? { error, message } : { error },
});

/** A path the editor may touch: relative, inside the folder, not git's own data. */
function editablePath(raw: string | null | undefined): string | null {
  const rel = resolveWorktreeRelativePath(raw ?? '');
  return rel && !protectedPath(rel) ? rel : null;
}

/** Whether a folder-relative path is one the editor must never touch. */
function protectedPath(rel: string): boolean {
  return rel.split('/').includes('.git') || isHubManagedChangePath(rel);
}

type ResolvedTarget =
  | { kind: 'found'; abs: string; real: string }
  | { kind: 'missing' }
  | { kind: 'refused' };

/**
 * The one place a requested path becomes a disk path. Every symlink is
 * followed first, and the destination, not the path as typed, must be inside
 * the folder and outside git's data and Hub-managed files. Reads, listings,
 * the save lock and the write all use the returned `abs`, so an alias (a link
 * to `.git`, or to another file in the folder) can neither reach protected
 * data nor be replaced by a regular file.
 */
async function resolveTarget(
  io: SessionWorktreeIo,
  raw: string | null | undefined,
  opts: { allowRoot?: boolean } = {},
): Promise<ResolvedTarget> {
  let requested = '';
  if (raw || !opts.allowRoot) {
    const rel = editablePath(raw);
    if (!rel) return { kind: 'refused' };
    requested = rel;
  }
  let root: string;
  try {
    root = await realpath(io.hostPath);
  } catch {
    return { kind: 'refused' };
  }
  let abs: string;
  try {
    abs = await realpath(path.resolve(root, requested));
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'refused' };
  }
  const real = path.relative(root, abs);
  if (real.startsWith('..') || path.isAbsolute(real)) return { kind: 'refused' };
  const realPosix = real.split(path.sep).join('/');
  if (realPosix === '' ? !opts.allowRoot : protectedPath(realPosix)) return { kind: 'refused' };
  return { kind: 'found', abs, real: realPosix };
}

async function readOp(io: SessionWorktreeIo, raw: string | null | undefined) {
  const target = await resolveTarget(io, raw);
  if (target.kind === 'refused') return fail(400, 'invalid_path', 'invalid file path');
  if (target.kind === 'missing') return fail(404, 'not_found', 'The file does not exist.');
  const rel = editablePath(raw)!;
  const info = await fsStat(target.abs);
  if (!info.isFile()) return fail(400, 'not_a_file', 'Only files can be opened.');
  if (info.size > MAX_EDITABLE_FILE_BYTES) {
    return {
      status: 200,
      body: { path: rel, size: info.size, tooLarge: true, binary: false, version: null },
    };
  }
  const bytes = await readFile(target.abs);
  const version = contentVersion(bytes);
  if (looksBinary(bytes)) {
    return {
      status: 200,
      body: { path: rel, size: bytes.length, tooLarge: false, binary: true, version },
    };
  }
  const content = utf8Text(bytes);
  if (content === null) {
    // Decoding would replace the bytes it cannot read, and a save would then
    // write the replacements back: such a file is not offered for editing.
    return {
      status: 200,
      body: {
        path: rel,
        size: bytes.length,
        tooLarge: false,
        binary: false,
        unsupportedEncoding: true,
        version,
      },
    };
  }
  return {
    status: 200,
    body: { path: rel, size: bytes.length, tooLarge: false, binary: false, version, content },
  };
}

/** The text when the bytes are valid UTF-8 (a BOM is kept), otherwise null. */
export function utf8Text(bytes: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

const agentRunningReply: CodeFilesReply = {
  status: 409,
  body: {
    error: 'agent_running',
    message:
      'The agent is working in this session and may be writing files. Save again when its turn ends.',
  },
};

const backgroundShellReply: CodeFilesReply = {
  status: 409,
  body: {
    error: 'background_shell_running',
    message:
      'A background shell the agent started is still running in this folder and may be writing files. Stop it in the Background shells panel or wait for it to finish, then save again.',
  },
};

/** The refusal for the writer `check` reports, or null when none is active. */
const sessionMoveReply: CodeFilesReply = {
  status: 409,
  body: {
    error: 'session_moving',
    message:
      'This session is moving between Cloud and your computer. Save again once the move finished, where it runs then.',
  },
};

function activeWriterReply(check: () => ActiveWriter | boolean | null): CodeFilesReply | null {
  const writer = check();
  if (!writer) return null;
  if (writer === 'session_move') return sessionMoveReply;
  return writer === 'background_shell' ? backgroundShellReply : agentRunningReply;
}

async function writeOp(
  io: SessionWorktreeIo,
  req: CodeFilesOpRequest,
  writerActive: () => ActiveWriter | boolean | null,
): Promise<CodeFilesReply> {
  const rel = editablePath(req.path);
  if (!rel) return fail(400, 'invalid_path', 'invalid file path');
  if (typeof req.content !== 'string') return fail(400, 'invalid_content', 'content is required');
  if (typeof req.version !== 'string' || !req.version) {
    return fail(400, 'version_required', 'version is required');
  }
  if (Buffer.byteLength(req.content, 'utf8') > MAX_EDITABLE_FILE_BYTES) {
    return fail(413, 'too_large', 'The file is too large to save from the browser.');
  }
  const target = await resolveTarget(io, rel);
  if (target.kind === 'refused') return fail(400, 'invalid_path', 'invalid file path');
  if (target.kind === 'missing') return staleReply(null);
  if (!(await fsStat(target.abs)).isFile()) {
    return fail(400, 'not_a_file', 'Only files can be saved.');
  }
  const content = req.content;
  const version = req.version;
  const busy = activeWriterReply(writerActive);
  if (busy) return busy;
  return withFileLock(target.abs, () =>
    compareAndWrite(io.hostPath, target.abs, rel, content, version, writerActive),
  );
}

const staleReply = (currentVersion: string | null): CodeFilesReply => ({
  status: 409,
  body: {
    error: 'stale_version',
    message:
      currentVersion === null
        ? 'The file was deleted since you opened it.'
        : 'The file changed since you opened it.',
    currentVersion,
  },
});

async function versionOnDisk(file: string): Promise<string | null> {
  try {
    return contentVersion(await readFile(file));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Saves run one at a time per file, so two saves of the same version cannot
 * both pass the check. The new bytes go to a temp file beside the target and
 * replace it with a rename only after the version is checked once more, so
 * the target is never half written. The writers the Hub does not control
 * are the agent, which only writes during its turn, and the background
 * shells it starts, which only write while they run; a save is refused while
 * either runs. The rename is still pending after the last check, so the
 * save stays registered in its folder until the rename settles, and a shell
 * start waits for it ({@link startWhenNoSaveReplacing}). A process the Hub
 * did not start (a `nohup` or `setsid` child that escaped its shell, an
 * editor or watcher the person runs) is not seen, and can still lose a write
 * that lands between the last check and the rename.
 */
async function compareAndWrite(
  folder: string,
  target: string,
  rel: string,
  content: string,
  version: string,
  writerActive: () => ActiveWriter | boolean | null,
): Promise<CodeFilesReply> {
  const before = await versionOnDisk(target);
  if (before !== version) return staleReply(before);
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.agent-hub-save-${randomBytes(6).toString('hex')}`,
  );
  try {
    const { mode } = await fsStat(target);
    await writeFile(temp, content);
    await chmod(temp, mode & 0o7777);
    const now = await versionOnDisk(target);
    if (now !== version) {
      await rm(temp, { force: true });
      return staleReply(now);
    }
    // Checked last and registered in the same synchronous step: a shell start
    // either landed before this check (and refuses the save) or waits until
    // the rename settles. A turn that starts after this only writes once its
    // CLI has booted.
    const busy = activeWriterReply(writerActive);
    if (busy) {
      await rm(temp, { force: true });
      return busy;
    }
    const release = registerReplacement(folder);
    try {
      await rename(temp, target);
    } finally {
      release();
    }
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
  return {
    status: 200,
    body: { path: rel, version: contentVersion(content), size: Buffer.byteLength(content, 'utf8') },
  };
}

interface PendingReplacement {
  folder: string;
  done: Promise<void>;
}

/** Saves between their last writer check and the end of their rename. */
const pendingReplacements = new Set<PendingReplacement>();

function registerReplacement(folder: string): () => void {
  let settle!: () => void;
  const entry: PendingReplacement = {
    folder: canonicalFolder(folder),
    done: new Promise<void>((resolve) => (settle = resolve)),
  };
  pendingReplacements.add(entry);
  return () => {
    pendingReplacements.delete(entry);
    settle();
  };
}

/**
 * Run `start` (a background shell start) once no save is replacing a file in
 * a folder that overlaps `cwd`. The check and `start` run in one synchronous
 * step, so a save's last writer check sees the shell or the shell starts
 * after that save's rename has landed; its writes are never overwritten by
 * a save that was already past its checks.
 */
export async function startWhenNoSaveReplacing<T>(cwd: string, start: () => T): Promise<T> {
  const folder = canonicalFolder(cwd);
  for (;;) {
    let waitFor: Promise<void> | null = null;
    for (const entry of pendingReplacements) {
      if (foldersOverlap(entry.folder, folder)) {
        waitFor = entry.done;
        break;
      }
    }
    if (!waitFor) return start();
    await waitFor;
  }
}

const fileLocks = new Map<string, Promise<void>>();

async function withFileLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = fileLocks.get(key) ?? Promise.resolve();
  const run = previous.then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  fileLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (fileLocks.get(key) === tail) fileLocks.delete(key);
  }
}

async function listOp(io: SessionWorktreeIo, raw: string | null | undefined) {
  const rel = raw ? editablePath(raw) : '';
  if (rel === null) return fail(400, 'invalid_path', 'invalid folder path');
  const target = await resolveTarget(io, rel, { allowRoot: true });
  if (target.kind === 'refused') return fail(400, 'invalid_path', 'invalid folder path');
  if (target.kind === 'missing') return fail(404, 'not_found', 'The folder does not exist.');
  if (!(await fsStat(target.abs)).isDirectory()) {
    return fail(400, 'not_a_folder', 'Not a folder.');
  }
  const entries: FileEntry[] = [];
  for (const e of await readdir(target.abs, { withFileTypes: true })) {
    const realChild = target.real ? `${target.real}/${e.name}` : e.name;
    if (protectedPath(realChild)) continue;
    let directory = e.isDirectory();
    if (e.isSymbolicLink()) {
      // Listed as what it points at; opening it is judged by its destination.
      try {
        directory = (await fsStat(path.join(target.abs, e.name))).isDirectory();
      } catch {
        continue;
      }
    } else if (!e.isFile() && !directory) {
      continue;
    }
    entries.push({ name: e.name, path: rel ? `${rel}/${e.name}` : e.name, directory });
  }
  entries.sort((a, b) =>
    a.directory === b.directory ? a.name.localeCompare(b.name) : a.directory ? -1 : 1,
  );
  const truncated = entries.length > MAX_DIR_ENTRIES;
  return {
    status: 200,
    body: {
      path: rel,
      entries: truncated ? entries.slice(0, MAX_DIR_ENTRIES) : entries,
      truncated,
    },
  };
}

/**
 * Run one op. Bad input and "not part of this session" are 4xx replies; git
 * or disk failures throw, and the caller reports them as a 500.
 */
export async function runCodeFilesOp(
  target: CodeFilesTarget,
  req: CodeFilesOpRequest,
): Promise<CodeFilesReply> {
  const { io } = target;
  const scope =
    target.mode === 'working-tree'
      ? { io, diffBase: 'working-tree' as const }
      : { io, baseBranch: target.baseBranch };
  switch (req.op) {
    case 'read':
      return readOp(io, req.path);
    case 'write':
      return writeOp(io, req, target.writerActive ?? (() => false));
    case 'list':
      return listOp(io, req.path);
    case 'changes':
      if (target.mode === 'working-tree' && !(await isInsideGitWorkTree(io))) {
        return {
          status: 200,
          body: {
            diffBase: 'working-tree',
            notGitRepo: true,
            baseBranch: null,
            baseSha: null,
            headSha: null,
            branch: null,
            dirty: false,
            files: [],
            truncated: false,
            scope: 'all',
          },
        };
      }
      return {
        status: 200,
        body: { ...(await computeSessionChanges({ ...scope, committedOnly: req.committed })) },
      };
    case 'diff': {
      const file = resolveWorktreeRelativePath(req.path ?? '');
      if (!req.path) return fail(400, 'file query parameter is required');
      if (!file) return fail(400, 'invalid file path');
      if (target.mode === 'working-tree' && !(await isInsideGitWorkTree(io))) {
        return fail(404, 'Folder is not a git repository');
      }
      // Only a path git reports as changed for this session, from the
      // untruncated set, with `untracked` derived here and never from input.
      const entry = (await listSessionChangedPaths(scope)).get(file);
      if (!entry) return fail(404, 'file is not part of this session’s changes');
      return {
        status: 200,
        body: { ...(await computeFileDiff({ ...scope, file, untracked: entry.untracked })) },
      };
    }
    case 'commits':
      if (target.mode !== 'branch') return fail(404, 'Session has no worktree');
      return { status: 200, body: { ...(await listSessionCommits(scope)) } };
    case 'commit':
    case 'commit-diff': {
      const sha = parseCommitSha(req.sha);
      if (!sha) return fail(400, 'sha must be a full commit SHA');
      let file: string | null = null;
      if (req.op === 'commit-diff') {
        if (!req.path) return fail(400, 'file query parameter is required');
        file = resolveWorktreeRelativePath(req.path);
        if (!file) return fail(400, 'invalid file path');
      }
      if (target.mode !== 'branch') return fail(404, 'Session has no worktree');
      // A commit outside `<base>..HEAD` is not this session's.
      const { commits } = await listSessionCommits(scope);
      if (!commits.some((c) => c.sha === sha)) {
        return fail(404, 'commit is not part of this session');
      }
      if (file) {
        return { status: 200, body: { ...(await computeCommitFileDiff({ ...scope, sha, file })) } };
      }
      return { status: 200, body: { ...(await computeCommitFiles({ ...scope, sha })) } };
    }
    default:
      return fail(400, 'unknown_op');
  }
}

function canonicalFolder(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
}

/**
 * Whether a running session writes in `folder`. Saves are guarded by the
 * folder, not by the session being edited: sessions that work in place share
 * their project folder, so another session's turn can write the same files.
 * Synchronous, so the check right before a save's rename awaits nothing.
 */
export function folderHasActiveWriter(
  folder: string,
  runningSessionFolders: Iterable<string | null | undefined>,
): boolean {
  const target = canonicalFolder(folder);
  for (const other of runningSessionFolders) {
    if (other && canonicalFolder(other) === target) return true;
  }
  return false;
}

/**
 * Whether a running background shell works in `folder`: its cwd is the
 * folder, inside it, or a parent of it (a shell at a project root writes
 * into a nested worktree). Synchronous, like {@link folderHasActiveWriter}.
 */
export function folderHasRunningShell(
  folder: string,
  runningShells: Iterable<{ cwd?: string | null; status?: string }>,
): boolean {
  const target = canonicalFolder(folder);
  for (const shell of runningShells) {
    if (!shell.cwd || (shell.status !== undefined && shell.status !== 'running')) continue;
    if (foldersOverlap(canonicalFolder(shell.cwd), target)) return true;
  }
  return false;
}

/** Whether one canonical folder is the other or inside it. */
function foldersOverlap(a: string, b: string): boolean {
  const within = (inner: string, outer: string) =>
    inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
  return within(a, b) || within(b, a);
}

/** The folder a Hub or local-server session writes in: its worktree, or its project folder in place. */
export function sessionWorkFolder(
  session: Parameters<typeof sessionWorksInPlace>[1] & { worktree_path?: string | null },
  project: Project | null | undefined,
): string | null {
  if (session.worktree_path) return session.worktree_path;
  return project?.cwd && sessionWorksInPlace(project, session) ? project.cwd : null;
}

/** The `error` code a failed op reports as a 500, matching the routes' historic names. */
export const CODE_FILES_FAILURE: Record<CodeFilesOp, string> = {
  changes: 'session_changes_failed',
  diff: 'session_file_diff_failed',
  commits: 'session_commits_failed',
  commit: 'session_commit_failed',
  'commit-diff': 'session_commit_diff_failed',
  list: 'session_files_failed',
  read: 'session_file_read_failed',
  write: 'session_file_write_failed',
};
