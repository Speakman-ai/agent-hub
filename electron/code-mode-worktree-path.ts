/**
 * Resolves a file path the panel asks to open against the session worktree.
 *
 * The path comes from chat text, so it is untrusted: relative paths are taken
 * from the worktree root, absolute ones must already point inside it. Both
 * sides go through realpath before the containment check, so `..` segments
 * and symlinks that lead out of the worktree are refused.
 */
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { constants as fsConstants, promises as fsp } from 'fs';
import path from 'path';
import { createRequire } from 'module';

import { MAX_PATH_LENGTH } from './code-mode-editor-protocol.js';

const require = createRequire(import.meta.url);

export interface FileOpenRequest {
  path: string;
  line?: number;
  column?: number;
  preview?: boolean;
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
  const p = typeof r.path === 'string' ? r.path : '';
  if (!p || p.length > MAX_PATH_LENGTH || p.includes('\0')) {
    return { ok: false, error: 'That is not a file path.' };
  }
  const line = positive(r.line);
  const column = positive(r.column);
  return {
    ok: true,
    value: {
      ...(typeof r.preview === 'boolean' ? { preview: r.preview } : {}),
      path: p,
      ...(line ? { line } : {}),
      ...(column ? { column } : {}),
    },
  };
}

/** A diff the page asks the editor to show; paths are worktree-relative, refs full SHAs. */
export interface FileDiffRequest {
  path: string;
  oldPath?: string;
  base: string;
  head?: string;
}

const DIFF_SHA_RE = /^[0-9a-f]{40}$/;

/** Validates the page's diff payload for shape; containment is resolveWorktreeTarget's job. */
export function parseFileDiffRequest(
  raw: unknown,
): { ok: true; value: FileDiffRequest } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Missing diff.' };
  const r = raw as Record<string, unknown>;
  const isPath = (v: unknown): v is string =>
    typeof v === 'string' && !!v && v.length <= MAX_PATH_LENGTH && !v.includes('\0');
  if (!isPath(r.path)) return { ok: false, error: 'That is not a file path.' };
  if (r.oldPath !== undefined && !isPath(r.oldPath))
    return { ok: false, error: 'That is not a file path.' };
  if (typeof r.base !== 'string' || !DIFF_SHA_RE.test(r.base))
    return { ok: false, error: 'The diff base is not a commit.' };
  if (r.head !== undefined && (typeof r.head !== 'string' || !DIFF_SHA_RE.test(r.head)))
    return { ok: false, error: 'The diff head is not a commit.' };
  return {
    ok: true,
    value: {
      path: r.path,
      ...(typeof r.oldPath === 'string' ? { oldPath: r.oldPath } : {}),
      base: r.base,
      ...(typeof r.head === 'string' ? { head: r.head } : {}),
    },
  };
}

/**
 * Whether `target` is `root` or inside it. `p` is the platform's path module
 * (tests pass path.win32): on Windows the comparison ignores case, and a
 * target on another drive comes back from relative() as an absolute path.
 */
export function isInsideRoot(
  root: string,
  target: string,
  p: typeof path.posix | typeof path.win32 = path,
): boolean {
  const rel = p.relative(root, target);
  // `..config` is a child; only `..` itself or `../…` leaves the root.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

function inside(root: string, target: string): boolean {
  return isInsideRoot(root, target);
}

export async function resolveWorktreePath(
  worktree: string,
  requested: string,
  kind: 'file' | 'directory' | 'any' = 'file',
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
  if (kind === 'file' && !stat.isFile())
    return { ok: false, error: `${shown} is a folder, not a file.` };
  if (kind === 'directory' && !stat.isDirectory())
    return { ok: false, error: `${shown} is not a folder.` };
  return { ok: true, path: real, relative: path.relative(root, real).split(path.sep).join('/') };
}

/** A `.git` folder or file, in any case: macOS and Windows disks ignore case. */
function isGitMetadata(segment: string): boolean {
  return segment.toLowerCase() === '.git';
}

/** The `/`-separated segments of a worktree-relative write target, or null when it is unsafe. */
function targetSegments(relative: string): string[] | null {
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
    return null;
  }
  return segments;
}

/**
 * Resolves a worktree-relative path that may not exist yet, for writes that
 * recreate or delete a file. The nearest existing parent folder goes through
 * realpath and must be inside the worktree, so a symlinked folder cannot
 * lead the write out, and the result must not be inside any `.git`, so it
 * cannot reach git metadata either. The last segment itself is not followed.
 * The answer can go stale once the agent swaps a folder for a symlink, so
 * the write or delete itself goes through writeWorktreeFile/removeWorktreeFile.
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
  const segments = targetSegments(relative);
  if (!segments) {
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

export type WorktreeWriteResult = { ok: true } | { ok: false; error: string };

/** Test seam: runs after the last check, right before the file is written or deleted. */
export interface WorktreeWriteHooks {
  beforeMutation?: () => Promise<void> | void;
  beforeRename?: () => Promise<void> | void;
}

// Windows has no O_NOFOLLOW. There the temp file's random name plus O_EXCL is
// what refuses a planted symlink; the folder checks below are the same.
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const TEMP_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW;
const HELPER_TIMEOUT_MS = 30_000;

/**
 * Runs in a short-lived child process whose working directory is the
 * worktree root. Node has no openat, but a process's working directory is
 * held by inode, not by path: every name below is one segment resolved
 * against the folder the process is in, so swapping any folder above it for
 * a symlink cannot redirect the next step. The walk enters one segment at a
 * time with chdir, creating missing folders with a plain mkdir, and after
 * each step checks the folder's current real path is inside the root and
 * outside any `.git`. The write goes to a new O_EXCL|O_NOFOLLOW temp file
 * that is renamed over the final name, which replaces a symlink or hard link
 * there instead of writing through it. If the folder was moved out of the
 * worktree meanwhile, the written file is removed and the write refused.
 */
const ANCHORED_SCRIPT = String.raw`
const fs = require('fs');
const path = require('path');
let req = null;
let renameReady = false;
let buf = Buffer.alloc(0);
const reply = (r) => process.stdout.write(JSON.stringify(r) + '\n', () => process.exit(0));
const lstat = (p) => {
  try { return fs.lstatSync(p, { bigint: true }); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
};
const contained = (resolved) => {
  const rel = path.relative(req.root, resolved);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return 'outside';
  if (rel.split(path.sep).some((s) => s.toLowerCase() === '.git')) return 'git';
  return null;
};
const where = () => contained(fs.realpathSync.native('.'));
const walk = () => {
  const st = fs.lstatSync('.', { bigint: true });
  if (fs.realpathSync.native('.') !== req.root || String(st.dev) !== req.dev || String(st.ino) !== req.ino) return 'moved';
  for (const seg of req.segments.slice(0, -1)) {
    if (!lstat(seg)) {
      if (!req.create) return 'missing';
      try { fs.mkdirSync(seg); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    try { process.chdir(seg); } catch (e) { return e.code === 'ENOTDIR' ? 'notFolder' : 'broken'; }
    const bad = where();
    if (bad) return bad;
  }
  return null;
};
// Node rename overwrites. These kernel operations atomically refuse any existing
// destination, including directories and symlinks. No check/rename fallback.
const renameExclusive = (source, destination) => {
  const koffi = require(req.nativeModule);
  let result;
  let code;
  if (process.platform === 'linux') {
    const lib = koffi.load(null);
    const rename = lib.func('int renameat2(int, const char *, int, const char *, unsigned int)');
    result = rename(-100, source, -100, destination, 1); // AT_FDCWD, RENAME_NOREPLACE
    code = koffi.errno();
  } else if (process.platform === 'darwin') {
    const lib = koffi.load('/usr/lib/libSystem.B.dylib');
    result = lib.func('int renamex_np(const char *, const char *, unsigned int)')(source, destination, 4); // RENAME_EXCL
    code = koffi.errno();
  } else if (process.platform === 'win32') {
    const lib = koffi.load('kernel32.dll');
    const move = lib.func('int __stdcall MoveFileExW(const char16_t *, const char16_t *, uint32_t)');
    const lastError = lib.func('uint32_t __stdcall GetLastError()');
    // Zero flags deliberately excludes REPLACE_EXISTING and COPY_ALLOWED.
    result = move(source, destination, 0) ? 0 : -1;
    code = lastError();
  } else {
    throw new Error('Atomic no-replace rename is unavailable on this platform.');
  }
  if (result !== 0 && (process.platform === 'win32' ? code === 80 || code === 183 : code === 17)) return false;
  if (result !== 0) throw new Error('Rename refused (OS error ' + code + '); an existing destination is never replaced.');
  return true;
};
const mutate = () => {
  const bad = where();
  if (bad) return reply({ ok: false, reason: bad });
  const name = req.segments[req.segments.length - 1];
  if (req.op === 'list') {
    const entries = [];
    for (const child of fs.readdirSync('.', { withFileTypes: true })) {
      if (child.name.toLowerCase() === '.git') continue;
      let directory = child.isDirectory();
      if (child.isSymbolicLink()) {
        try {
          if (contained(fs.realpathSync.native(child.name))) continue;
          directory = fs.statSync(child.name).isDirectory();
          if (contained(fs.realpathSync.native(child.name))) continue;
        } catch { continue; }
      }
      entries.push({ name: child.name, directory });
    }
    return reply(where() ? { ok: false, reason: 'moved' } : { ok: true, entries });
  }
  const existing = lstat(name);
  if (req.op === 'createFile' || req.op === 'createFolder') {
    if (existing) return reply({ ok: false, reason: 'error', message: 'An item already exists at that path.' });
    if (req.op === 'createFolder') fs.mkdirSync(name);
    else fs.closeSync(fs.openSync(name, req.flags, 0o644));
    if (where()) {
      try { if (req.op === 'createFolder') fs.rmdirSync(name); else fs.unlinkSync(name); } catch {}
      return reply({ ok: false, reason: 'moved' });
    }
    return reply({ ok: true });
  }
  if (req.op === 'stageTrash') {
    // Destination was minted by main in a private sibling folder, never by the page.
    fs.renameSync(name, req.destination);
    return reply({ ok: true });
  }
  if (req.op === 'rename') {
    if (!renameReady) {
      renameReady = true;
      if (req.pauseRename) return process.stdout.write('readyRename\n');
    }
    if (!renameExclusive(name, req.destination)) return reply({ ok: false, reason: 'exists' });
    return reply(where() ? { ok: false, reason: 'moved' } : { ok: true });
  }
  if (existing && existing.isDirectory()) return reply({ ok: false, reason: 'folder' });
  if (req.op === 'remove') {
    if (existing) fs.unlinkSync(name);
    return reply({ ok: true });
  }
  const fd = fs.openSync(req.temp, req.flags, req.mode);
  let st;
  try {
    st = fs.fstatSync(fd, { bigint: true });
    fs.writeFileSync(fd, Buffer.from(req.data, 'base64'));
    fs.fchmodSync(fd, req.mode);
  } catch (e) {
    fs.closeSync(fd);
    try { fs.unlinkSync(req.temp); } catch {}
    throw e;
  }
  fs.closeSync(fd);
  fs.renameSync(req.temp, name);
  if (where()) {
    const now = lstat(name);
    if (now && now.dev === st.dev && now.ino === st.ino) fs.unlinkSync(name);
    return reply({ ok: false, reason: 'moved' });
  }
  reply({ ok: true });
};
const step = (line) => {
  try {
    if (!req) {
      req = JSON.parse(line);
      const bad = walk();
      if (bad === 'missing') return reply(req.op === 'remove' ? { ok: true } : { ok: false, reason: 'broken' });
      if (bad) return reply({ ok: false, reason: bad });
      if (req.pause) return process.stdout.write('ready\n');
    }
    mutate();
  } catch (e) {
    reply({ ok: false, reason: 'error', message: e && e.message ? e.message : String(e) });
  }
};
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  let i;
  while ((i = buf.indexOf(10)) >= 0) {
    const line = buf.subarray(0, i).toString('utf8');
    buf = buf.subarray(i + 1);
    step(line);
  }
});
`;

type HelperReason =
  | 'exists'
  | 'outside'
  | 'git'
  | 'moved'
  | 'broken'
  | 'notFolder'
  | 'folder'
  | 'error';
export interface WorktreeDirectoryEntry {
  name: string;
  directory: boolean;
}
type HelperReply =
  | { ok: true; entries?: WorktreeDirectoryEntry[] }
  | { ok: false; reason: HelperReason; message?: string };

interface HelperRequest {
  op: 'write' | 'remove' | 'createFile' | 'createFolder' | 'rename' | 'stageTrash' | 'list';
  destination?: string;
  segments: string[];
  create: boolean;
  temp?: string;
  flags?: number;
  mode?: number;
  data?: string;
}

function runAnchored(
  root: string,
  request: HelperRequest,
  hooks: WorktreeWriteHooks,
): Promise<HelperReply> {
  const nativeModule =
    request.op === 'rename'
      ? require.resolve('koffi').replace(/app\.asar([/\\])/, 'app.asar.unpacked$1')
      : undefined;
  return fsp.lstat(root, { bigint: true }).then(
    (rootStat) =>
      new Promise<HelperReply>((resolve, reject) => {
        // Electron's binary acts as plain Node with this set; the bundled server runs the same way.
        const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
        delete env.NODE_OPTIONS;
        const child = spawn(process.execPath, ['-e', ANCHORED_SCRIPT], {
          cwd: root,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn();
        };
        const timer = setTimeout(() => {
          child.kill();
          finish(() => reject(new Error('the file helper did not answer.')));
        }, HELPER_TIMEOUT_MS);
        let out = '';
        let errText = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          out += chunk;
          let i;
          while ((i = out.indexOf('\n')) >= 0) {
            const line = out.slice(0, i);
            out = out.slice(i + 1);
            if (line === 'ready' || line === 'readyRename') {
              Promise.resolve(
                line === 'ready' ? hooks.beforeMutation?.() : hooks.beforeRename?.(),
              ).then(
                () => child.stdin.write('go\n'),
                (err: unknown) => {
                  child.kill();
                  finish(() => reject(err));
                },
              );
            } else {
              try {
                const parsed = JSON.parse(line) as HelperReply;
                finish(() => resolve(parsed));
              } catch {
                finish(() => reject(new Error(`the file helper sent ${line.slice(0, 200)}`)));
              }
            }
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          errText += chunk.toString('utf8');
        });
        child.on('error', (err) => finish(() => reject(err)));
        child.on('close', (code) =>
          finish(() =>
            reject(new Error(errText.trim() || `the file helper exited with code ${code}.`)),
          ),
        );
        child.stdin.on('error', () => undefined);
        child.stdin.write(
          `${JSON.stringify({
            ...request,
            root,
            dev: String(rootStat.dev),
            ino: String(rootStat.ino),
            pause: Boolean(hooks.beforeMutation),
            pauseRename: Boolean(hooks.beforeRename),
            nativeModule,
          })}\n`,
        );
      }),
  );
}

function refusal(reason: HelperReason, relative: string, verb: string): string {
  switch (reason) {
    case 'exists':
      return 'An item already exists at that path.';
    case 'outside':
      return `${relative} is outside this session's worktree.`;
    case 'git':
      return `${relative} leads into git metadata.`;
    case 'broken':
      return `${relative} goes through a broken link.`;
    case 'notFolder':
      return `${relative} goes through a file, not a folder.`;
    case 'folder':
      return `${relative} is now a folder; ${verb} it by hand.`;
    default:
      return `${relative} moved while it was being restored.`;
  }
}

async function anchored(
  worktree: string,
  relative: string,
  request: (segments: string[]) => HelperRequest,
  verb: string,
  hooks: WorktreeWriteHooks,
): Promise<WorktreeWriteResult> {
  let root: string;
  try {
    root = await fsp.realpath(worktree);
  } catch {
    return { ok: false, error: 'The session worktree is not on this machine anymore.' };
  }
  const segments = targetSegments(relative);
  if (!segments) return { ok: false, error: `${relative} is not a path inside this worktree.` };
  const reply = await runAnchored(root, request(segments), hooks);
  if (reply.ok) return { ok: true };
  if (reply.reason === 'error') throw new Error(reply.message ?? 'the file helper failed.');
  return { ok: false, error: refusal(reply.reason, relative, verb) };
}

/**
 * Writes `data` to a worktree-relative path the agent may be racing with
 * symlinks, creating missing folders. See ANCHORED_SCRIPT for why a folder
 * swapped at any point cannot send the write outside the worktree or into
 * `.git`.
 */
export function writeWorktreeFile(
  worktree: string,
  relative: string,
  data: Uint8Array,
  mode: number,
  hooks: WorktreeWriteHooks = {},
): Promise<WorktreeWriteResult> {
  return anchored(
    worktree,
    relative,
    (segments) => ({
      op: 'write',
      segments,
      create: true,
      temp: `.${segments[segments.length - 1].slice(0, 64)}.${randomBytes(8).toString('hex')}.tmp`,
      flags: TEMP_FLAGS,
      mode,
      data: Buffer.from(data).toString('base64'),
    }),
    'restore',
    hooks,
  );
}

/**
 * Deletes a worktree-relative file (or a symlink, never what it points to)
 * the same anchored way. Folders are refused; nothing here removes
 * recursively. A path whose folder is gone is already deleted.
 */
export function removeWorktreeFile(
  worktree: string,
  relative: string,
  hooks: WorktreeWriteHooks = {},
): Promise<WorktreeWriteResult> {
  return anchored(
    worktree,
    relative,
    (segments) => ({ op: 'remove', segments, create: false }),
    'remove',
    hooks,
  );
}

/** Create without overwriting, anchored to the parent inode like restore writes. */
export function createWorktreeEntry(
  worktree: string,
  relative: string,
  directory: boolean,
  hooks: WorktreeWriteHooks = {},
): Promise<WorktreeWriteResult> {
  return anchored(
    worktree,
    relative,
    (segments) => ({
      op: directory ? 'createFolder' : 'createFile',
      segments,
      create: false,
      flags: TEMP_FLAGS,
    }),
    'create',
    hooks,
  );
}

/** Rename within one parent; a rename never follows the final symlink. */
export function renameWorktreeEntry(
  worktree: string,
  relative: string,
  destination: string,
  hooks: WorktreeWriteHooks = {},
): Promise<WorktreeWriteResult> {
  const dest = targetSegments(destination);
  const source = targetSegments(relative);
  if (!dest || !source || dest.slice(0, -1).join('/') !== source.slice(0, -1).join('/')) {
    return Promise.resolve({ ok: false, error: 'Rename must stay in the same folder.' });
  }
  return anchored(
    worktree,
    relative,
    (segments) => ({ op: 'rename', segments, create: false, destination: dest.at(-1) }),
    'rename',
    hooks,
  );
}

/**
 * Move the selected entry from an inode-anchored parent to a private sibling
 * of the worktree before handing a pathname to the OS trash API. No segment
 * of that pathname is inside the mutable worktree. Same-volume rename is
 * atomic; if staging cannot be atomic (EXDEV), it fails without a copy/delete
 * fallback. OS trash failure keeps the staged item and reports its recovery
 * path. Cleanup only removes an empty staging directory, never its contents.
 */
export async function trashWorktreeEntry(
  worktree: string,
  relative: string,
  trash: (stagedPath: string) => Promise<void>,
  hooks: WorktreeWriteHooks = {},
): Promise<WorktreeWriteResult> {
  const segments = targetSegments(relative);
  if (!segments) return { ok: false, error: 'Choose an entry inside this worktree.' };
  const root = await fsp.realpath(worktree);
  const staging = await fsp.mkdtemp(path.join(path.dirname(root), '.agent-hub-trash-'));
  const stagedPath = path.join(staging, segments.at(-1)!);
  try {
    const result = await anchored(
      root,
      relative,
      (parts) => ({ op: 'stageTrash', segments: parts, create: false, destination: stagedPath }),
      'trash',
      hooks,
    );
    if (!result.ok) return result;
    await trash(stagedPath);
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A failed helper reply can still follow a successful rename. Always
    // check staging before reporting failure so the recovery location is kept.
    try {
      await fsp.lstat(stagedPath);
      return {
        ok: false,
        error: `Could not move ${relative} to Trash. Your item is safe at ${stagedPath}. ${message}`,
      };
    } catch {
      return { ok: false, error: `Could not move ${relative} to Trash. ${message}` };
    }
  } finally {
    await fsp.rmdir(staging).catch(() => undefined);
  }
}

/** Enumerate one directory against the helper's held cwd, never a checked pathname. */
export async function listWorktreeDirectory(
  worktree: string,
  relative: string,
  hooks: WorktreeWriteHooks = {},
): Promise<WorktreeDirectoryEntry[]> {
  const segments = relative === '' ? [] : targetSegments(relative);
  if (!segments) throw new Error('Choose a directory inside this worktree.');
  const root = await fsp.realpath(worktree);
  // The helper walks all but the final segment. The sentinel is never opened.
  const reply = await runAnchored(
    root,
    { op: 'list', segments: [...segments, '.listing'], create: false },
    hooks,
  );
  if (!reply.ok) throw new Error(reply.message ?? refusal(reply.reason, relative, 'list'));
  return reply.entries ?? [];
}
