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
let buf = Buffer.alloc(0);
const reply = (r) => process.stdout.write(JSON.stringify(r) + '\n', () => process.exit(0));
const lstat = (p) => {
  try { return fs.lstatSync(p, { bigint: true }); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
};
const where = () => {
  const rel = path.relative(req.root, fs.realpathSync.native('.'));
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return 'outside';
  if (rel.split(path.sep).some((s) => s.toLowerCase() === '.git')) return 'git';
  return null;
};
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
const mutate = () => {
  const bad = where();
  if (bad) return reply({ ok: false, reason: bad });
  const name = req.segments[req.segments.length - 1];
  const existing = lstat(name);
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
      if (bad === 'missing') return reply({ ok: true });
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

type HelperReason = 'outside' | 'git' | 'moved' | 'broken' | 'notFolder' | 'folder' | 'error';
type HelperReply = { ok: true } | { ok: false; reason: HelperReason; message?: string };

interface HelperRequest {
  op: 'write' | 'remove';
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
            if (line === 'ready') {
              Promise.resolve(hooks.beforeMutation?.()).then(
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
          })}\n`,
        );
      }),
  );
}

function refusal(reason: HelperReason, relative: string, verb: string): string {
  switch (reason) {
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
