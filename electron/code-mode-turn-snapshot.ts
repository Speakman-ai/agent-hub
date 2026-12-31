/**
 * Turn snapshots for Code mode's Agent changes view.
 *
 * At the start and end of each agent turn the whole worktree (tracked
 * changes plus untracked files that are not ignored) is written as a git
 * tree through a temporary index file, wrapped in a parentless commit and
 * kept under a per-worktree ref:
 *
 *   refs/worktree/agent-hub/turns/<sessionId>/<turnId>/start
 *   refs/worktree/agent-hub/turns/<sessionId>/<turnId>/end
 *
 * Nothing here touches the user's index, HEAD, branch, stash or working
 * tree, except `restoreTurnFile`, which writes the one file it was asked to.
 * The snapshot tree does not depend on the branch, but each commit's subject
 * also records HEAD (commit and branch). A turn whose HEAD moved to another
 * branch, or to a commit that does not descend from the start one, is
 * reported as that move with no files: the two trees then differ by every
 * file between the two commits, and restoring turn-start content would write
 * the other branch's version. refs/worktree/ refs belong to this worktree
 * only and go away when the worktree is removed.
 */
import { execFile } from 'child_process';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import {
  MAX_DIFF_BYTES,
  type TurnChangeStatus,
  type TurnChangesSummary,
  type TurnFileChange,
  type TurnFileContent,
  headMoveHidesFiles,
  type TurnFileMoment,
  type TurnHead,
  type TurnHeadMove,
} from './code-mode-editor-protocol.js';
import { removeWorktreeFile, writeWorktreeFile } from './code-mode-worktree-path.js';

export const TURN_REF_ROOT = 'refs/worktree/agent-hub/turns';
/** Turns kept per session; older refs are deleted after each new start. */
export const KEEP_TURNS = 10;
/** Files listed per turn; more is reported as `truncated`. */
export const MAX_TURN_FILES = 500;
/** Turn-start content larger than this is not served for a diff. */
export const MAX_TURN_FILE_BYTES = MAX_DIFF_BYTES;

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const GIT_TIMEOUT_MS = 60_000;
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
// A fixed identity: the snapshot commits must not depend on (or need) the user's git config.
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Agent Hub',
  GIT_AUTHOR_EMAIL: 'agent-hub@localhost',
  GIT_COMMITTER_NAME: 'Agent Hub',
  GIT_COMMITTER_EMAIL: 'agent-hub@localhost',
};

export function isTurnId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

function turnRef(sessionId: string, turnId: string, end: 'start' | 'end'): string {
  if (!isTurnId(sessionId) || !isTurnId(turnId)) throw new Error('Invalid session or turn id.');
  return `${TURN_REF_ROOT}/${sessionId}/${turnId}/${end}`;
}

interface GitResult {
  stdout: Buffer;
}

function git(
  cwd: string,
  args: string[],
  opts: { env?: Record<string, string>; input?: string; signal?: AbortSignal } = {},
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      // No pager, no fsmonitor daemon spawns, and nothing that lets the index
      // stand in for the disk: stat must be checked (ignoreStat off), and a
      // copied index is written whole, never as a split against the user's.
      [
        '--no-pager',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.ignoreStat=false',
        '-c',
        'core.splitIndex=false',
        ...args,
      ],
      {
        cwd,
        encoding: 'buffer',
        maxBuffer: MAX_GIT_OUTPUT,
        timeout: GIT_TIMEOUT_MS,
        ...(opts.signal ? { signal: opts.signal } : {}),
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...opts.env },
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = Buffer.isBuffer(stderr) ? stderr.toString('utf8').trim() : '';
          reject(new Error(detail || err.message));
          return;
        }
        resolve({ stdout: stdout as Buffer });
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

async function gitText(cwd: string, args: string[], opts?: Parameters<typeof git>[2]) {
  return (await git(cwd, args, opts)).stdout.toString('utf8').trim();
}

/**
 * Write the worktree as a tree through a throwaway index. The real index is
 * copied first so git reuses its stat cache and only hashes changed files.
 *
 * `git add` stores content as git normalizes it: clean filters (Git LFS)
 * and end-of-line conversion are applied. With `raw`, the on-disk bytes of
 * every path git would convert are also stored, as a second tree, so the
 * file can later be put back byte for byte whatever the attributes say by
 * then. `rawTree` is null when no path converts.
 */
export async function snapshotTree(
  folder: string,
  signal?: AbortSignal,
  opts: { raw?: boolean } = {},
): Promise<{ tree: string; rawTree: string | null }> {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent-hub-turn-'));
  const index = path.join(tmp, 'index');
  try {
    const realIndex = path.resolve(
      folder,
      await gitText(folder, ['rev-parse', '--git-path', 'index'], { signal }),
    );
    await copyIndex(realIndex, index);
    const env = { GIT_INDEX_FILE: index };
    await clearIndexFlags(folder, env, signal);
    await git(folder, ['add', '--all', '--', '.'], { env, signal });
    const tree = await gitText(folder, ['write-tree'], { env, signal });
    const rawTree = opts.raw
      ? await rawBytesTree(folder, index, path.join(tmp, 'raw-index'), signal)
      : null;
    return { tree, rawTree };
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Copy the index with the time of the original, in whole seconds. Git reads a file
 * again when it is not older than the index, because an edit that keeps the size can
 * share the second of the cached one. The time of the copy itself would hide such an
 * edit. A repository without an index has nothing to copy.
 */
async function copyIndex(from: string, to: string): Promise<void> {
  try {
    const seconds = Math.floor((await fsp.stat(from)).mtimeMs / 1000);
    await fsp.copyFile(from, to);
    await fsp.utimes(to, seconds, seconds);
  } catch {
    // Without the stat cache git hashes every file.
    await fsp.rm(to, { force: true });
  }
}

/**
 * The copied index is only a stat cache. Entries marked assume-unchanged or
 * skip-worktree would make `git add` keep the indexed blob instead of reading
 * the file, so those flags are cleared, in the copy only.
 */
async function clearIndexFlags(
  folder: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<void> {
  const top = await gitText(folder, ['rev-parse', '--show-toplevel'], { signal });
  const listed = (await git(top, ['ls-files', '-v', '-z'], { env, signal })).stdout.toString(
    'utf8',
  );
  const assumed: string[] = [];
  const skipped: string[] = [];
  for (const record of listed.split('\0')) {
    // `H` is a plain cached entry; lowercase means assume-unchanged, `S`/`s` skip-worktree.
    const tag = record[0];
    if (!tag || record[1] !== ' ') continue;
    if (tag !== tag.toUpperCase()) assumed.push(record.slice(2));
    if (tag === 'S' || tag === 's') skipped.push(record.slice(2));
  }
  // update-index applies one flag change per call: the last option given wins.
  for (const [option, paths] of [
    ['--no-assume-unchanged', assumed],
    ['--no-skip-worktree', skipped],
  ] as const) {
    if (!paths.length) continue;
    await git(top, ['update-index', '-z', option, '--stdin'], {
      env,
      signal,
      input: paths.join('\0') + '\0',
    });
  }
}

/** Attributes under which `git add` may store something other than the file's bytes. */
const CONVERTING_ATTRS = ['filter', 'text', 'eol', 'crlf', 'ident', 'working-tree-encoding'];

/**
 * A tree of the raw on-disk bytes of every regular file in `index` that git
 * converts on add: any converting attribute set, or every file when
 * core.autocrlf is on. Paths are repository-root relative, like the index.
 */
async function rawBytesTree(
  folder: string,
  index: string,
  rawIndex: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const top = await gitText(folder, ['rev-parse', '--show-toplevel'], { signal });
  const env = { GIT_INDEX_FILE: index };
  const listed = (await git(top, ['ls-files', '-z', '-s'], { env, signal })).stdout.toString(
    'utf8',
  );
  const modes = new Map<string, string>();
  for (const record of listed.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const mode = record.slice(0, record.indexOf(' '));
    const file = record.slice(tab + 1);
    if (mode === '100644' || mode === '100755') modes.set(file, mode);
  }
  if (!modes.size) return null;
  let autocrlf = '';
  try {
    autocrlf = (await gitText(top, ['config', '--get', 'core.autocrlf'], { signal })).toLowerCase();
  } catch {
    // Unset: git exits 1.
  }
  let converting: string[];
  if (autocrlf === 'true' || autocrlf === 'input') converting = [...modes.keys()];
  else {
    const attrs = await git(top, ['check-attr', '-z', '--stdin', ...CONVERTING_ATTRS], {
      env,
      signal,
      input: [...modes.keys()].join('\0') + '\0',
    });
    const parts = attrs.stdout.toString('utf8').split('\0');
    const found = new Set<string>();
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const value = parts[i + 2];
      if (value !== 'unspecified' && value !== 'unset') found.add(parts[i]);
    }
    converting = [...found];
  }
  if (!converting.length) return null;
  const hashes = await hashRawBytes(top, converting, signal);
  const info = converting.map((file, i) => `${modes.get(file)} ${hashes[i]}\t${file}\0`).join('');
  const rawEnv = { GIT_INDEX_FILE: rawIndex };
  await git(top, ['update-index', '-z', '--add', '--index-info'], {
    env: rawEnv,
    signal,
    input: info,
  });
  return gitText(top, ['write-tree'], { env: rawEnv, signal });
}

/**
 * Store each file's bytes as they are on disk (no filters, no eol
 * conversion) and return the blob ids in order. --stdin-paths reads one
 * name per line, so names holding a newline go one at a time as arguments.
 * Any file that cannot be stored fails the whole snapshot: a restore must
 * never fall back to converted content.
 */
async function hashRawBytes(top: string, files: string[], signal?: AbortSignal): Promise<string[]> {
  const ids = new Map<string, string>();
  const batch = files.filter((f) => !f.includes('\n'));
  if (batch.length) {
    const out = (
      await gitText(top, ['hash-object', '-w', '--no-filters', '--stdin-paths'], {
        signal,
        input: batch.join('\n') + '\n',
      })
    ).split('\n');
    batch.forEach((f, i) => ids.set(f, out[i]));
  }
  for (const f of files.filter((name) => name.includes('\n'))) {
    ids.set(f, await gitText(top, ['hash-object', '-w', '--no-filters', '--', f], { signal }));
  }
  return files.map((f) => {
    const id = ids.get(f);
    if (!id || !/^[0-9a-f]{40,64}$/.test(id)) {
      throw new Error(`Could not store the bytes of ${JSON.stringify(f)}.`);
    }
    return id;
  });
}

async function commitTree(
  folder: string,
  tree: string,
  message: string,
  signal?: AbortSignal,
  parent?: string,
): Promise<string> {
  const args = ['commit-tree', tree, ...(parent ? ['-p', parent] : [])];
  return gitText(folder, args, { env: SNAPSHOT_IDENTITY, input: message, signal });
}

/**
 * The start snapshot commit. Raw bytes, when any, sit in a parent commit
 * so gc keeps them as long as the snapshot ref exists.
 */
async function commitSnapshot(
  folder: string,
  snapshot: { tree: string; rawTree: string | null },
  message: string,
  signal?: AbortSignal,
): Promise<string> {
  const parent = snapshot.rawTree
    ? await commitTree(folder, snapshot.rawTree, RAW_BYTES_MESSAGE, signal)
    : undefined;
  return commitTree(folder, snapshot.tree, message, signal, parent);
}

const RAW_BYTES_MESSAGE = 'Agent Hub turn raw file bytes\n';

export interface SnapshotOptions {
  /**
   * Aborting stops the git commands and keeps the ref from being written.
   * A ref written before the abort landed is removed with `deleteTurnSnapshot`.
   */
  signal?: AbortSignal;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error('The snapshot was cancelled.');
}

/**
 * Commit dates have one-second resolution, too coarse to order turns sent in
 * quick succession, so the subject carries the time in milliseconds. It also
 * carries HEAD, `-` for an unborn branch or a detached HEAD. Ref names hold
 * no whitespace, so the fields split on spaces.
 */
function snapshotMessage(turnId: string, which: 'start' | 'end', head: TurnHead): string {
  return `Agent Hub turn ${turnId} ${which} head=${head.sha ?? '-'} ref=${head.branch ? `refs/heads/${head.branch}` : '-'} at=${Date.now()}\n`;
}

function snapshotTime(subject: string | undefined, fallbackSeconds: string | undefined): number {
  const match = /\bat=(\d{1,16})$/.exec(subject ?? '');
  return match ? Number(match[1]) : Number(fallbackSeconds ?? 0) * 1000;
}

/** HEAD recorded in a snapshot subject; null for a snapshot written before HEAD was recorded. */
export function snapshotHead(subject: string | undefined): TurnHead | null {
  const match = / head=(-|[0-9a-f]{40,64}) ref=(\S+) at=\d{1,16}$/.exec(subject ?? '');
  if (!match) return null;
  const ref = match[2];
  return {
    sha: match[1] === '-' ? null : match[1],
    branch:
      ref.startsWith('refs/heads/') && ref.length > 'refs/heads/'.length ? ref.slice(11) : null,
  };
}

/** The folder's HEAD right now. */
async function currentHead(folder: string, signal?: AbortSignal): Promise<TurnHead> {
  const [sha, ref] = await Promise.all([
    gitText(folder, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { signal }).catch(
      () => '',
    ),
    gitText(folder, ['symbolic-ref', '--quiet', 'HEAD'], { signal }).catch(() => ''),
  ]);
  return {
    sha: sha || null,
    branch: ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null,
  };
}

async function isAncestor(folder: string, older: string, newer: string): Promise<boolean> {
  try {
    await git(folder, ['merge-base', '--is-ancestor', older, newer]);
    return true;
  } catch {
    // Exit 1 (not an ancestor), or a commit gc already dropped.
    return false;
  }
}

/**
 * How HEAD moved during a turn, when the snapshot diff would not be the
 * turn's own work: a different branch at a different commit, or a commit
 * that does not descend from the start one (a reset or rebase). Commits the
 * agent added on top, a fast-forward, or a new branch created where HEAD
 * already was leave the diff meaningful, so they return null.
 */
export async function turnHeadMove(
  folder: string,
  from: TurnHead | null,
  to: TurnHead | null,
): Promise<TurnHeadMove | null> {
  if (!from || !to) return null;
  if (from.branch !== to.branch) return { from, to };
  if (from.sha === to.sha) return null;
  // The first commit on an unborn branch: everything in it was new during the turn.
  if (!from.sha) return null;
  if (to.sha && (await isAncestor(folder, from.sha, to.sha))) return null;
  return { from, to };
}

/**
 * Whether `folder` is inside a git work tree. An Open Folder project may be
 * any folder; without git there is nothing to snapshot. A missing git binary
 * answers false too.
 */
export async function isGitRepository(folder: string): Promise<boolean> {
  try {
    return (await gitText(folder, ['rev-parse', '--is-inside-work-tree'])) === 'true';
  } catch {
    return false;
  }
}

/** `git init` in `folder`; the user asked for it from the Agent changes view. */
export async function initRepository(folder: string): Promise<void> {
  await git(folder, ['init']);
}

/** Record the worktree at the start of a turn, then drop the session's older turns. */
export async function recordTurnStart(
  folder: string,
  sessionId: string,
  turnId: string,
  opts: SnapshotOptions = {},
): Promise<void> {
  const ref = turnRef(sessionId, turnId, 'start');
  const head = await currentHead(folder, opts.signal);
  const snapshot = await snapshotTree(folder, opts.signal, { raw: true });
  const commit = await commitSnapshot(
    folder,
    snapshot,
    snapshotMessage(turnId, 'start', head),
    opts.signal,
  );
  throwIfAborted(opts.signal);
  await git(folder, ['update-ref', ref, commit]);
  await pruneTurns(folder, sessionId);
}

/** Record the worktree at the end of a turn; false when the turn has no start. */
export async function recordTurnEnd(
  folder: string,
  sessionId: string,
  turnId: string,
  opts: SnapshotOptions = {},
): Promise<boolean> {
  const start = await resolveRef(folder, turnRef(sessionId, turnId, 'start'));
  if (!start) return false;
  // Only turn-start content is ever read back, so the end needs no raw bytes.
  const head = await currentHead(folder, opts.signal);
  const { tree } = await snapshotTree(folder, opts.signal);
  const commit = await commitTree(folder, tree, snapshotMessage(turnId, 'end', head), opts.signal);
  throwIfAborted(opts.signal);
  await git(folder, ['update-ref', turnRef(sessionId, turnId, 'end'), commit]);
  return true;
}

/**
 * Forget a snapshot that may not show the right moment (the turn went on
 * without waiting for it). Dropping the start drops the whole turn, since
 * its baseline could include the agent's edits.
 */
export async function deleteTurnSnapshot(
  folder: string,
  sessionId: string,
  turnId: string,
  which: 'start' | 'end',
): Promise<void> {
  const refs = which === 'start' ? (['start', 'end'] as const) : (['end'] as const);
  const lines = refs.map((w) => `delete ${turnRef(sessionId, turnId, w)}\n`).join('');
  await git(folder, ['update-ref', '--stdin'], { input: lines });
}

async function resolveRef(folder: string, ref: string): Promise<string | null> {
  try {
    return (await gitText(folder, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) || null;
  } catch {
    return null;
  }
}

interface SnapshotRef {
  sha: string;
  at: number;
  head: TurnHead | null;
}

interface TurnRefs {
  turnId: string;
  start: SnapshotRef | null;
  end: SnapshotRef | null;
}

/** The session's turns, newest start first. */
async function listTurnRefs(folder: string, sessionId: string): Promise<TurnRefs[]> {
  if (!isTurnId(sessionId)) return [];
  const out = await gitText(folder, [
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(committerdate:unix)%09%(contents:subject)',
    `${TURN_REF_ROOT}/${sessionId}/`,
  ]);
  const byTurn = new Map<string, TurnRefs>();
  const prefix = `${TURN_REF_ROOT}/${sessionId}/`;
  for (const line of out.split('\n')) {
    const [ref, sha, seconds, ...rest] = line.split('\t');
    const subject = rest.join('\t');
    if (!ref?.startsWith(prefix)) continue;
    const [turnId, which] = ref.slice(prefix.length).split('/');
    if (!isTurnId(turnId) || (which !== 'start' && which !== 'end')) continue;
    const entry = byTurn.get(turnId) ?? { turnId, start: null, end: null };
    entry[which] = { sha, at: snapshotTime(subject, seconds), head: snapshotHead(subject) };
    byTurn.set(turnId, entry);
  }
  return [...byTurn.values()]
    .filter((t) => t.start)
    .sort((a, b) => b.start!.at - a.start!.at || (b.end?.at ?? 0) - (a.end?.at ?? 0));
}

/** Delete all but the newest `keep` turns of a session. */
export async function pruneTurns(
  folder: string,
  sessionId: string,
  keep = KEEP_TURNS,
): Promise<number> {
  const turns = await listTurnRefs(folder, sessionId);
  const stale = turns.slice(keep);
  if (!stale.length) return 0;
  const lines = stale.flatMap((t) =>
    (['start', 'end'] as const)
      .filter((w) => t[w])
      .map((w) => `delete ${turnRef(sessionId, t.turnId, w)}\n`),
  );
  await git(folder, ['update-ref', '--stdin'], { input: lines.join('') });
  return stale.length;
}

const STATUS: Record<string, TurnChangeStatus> = {
  A: 'added',
  M: 'modified',
  T: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'added',
};

/** Parse `diff-tree -z --name-status -M` output. */
export function parseNameStatus(
  out: string,
): Array<Omit<TurnFileChange, 'additions' | 'deletions'>> {
  const parts = out.split('\0');
  const files: Array<Omit<TurnFileChange, 'additions' | 'deletions'>> = [];
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    if (!code) continue;
    const status = STATUS[code[0]];
    if (code[0] === 'R' || code[0] === 'C') {
      const from = parts[i++];
      const to = parts[i++];
      if (status === 'renamed') files.push({ path: to, oldPath: from, status });
      else files.push({ path: to, status });
    } else {
      const p = parts[i++];
      if (status && p) files.push({ path: p, status });
    }
  }
  return files;
}

/** Parse `diff-tree -z --numstat -M` output into counts by (new) path; null for binary. */
export function parseNumstat(
  out: string,
): Map<string, { additions: number | null; deletions: number | null }> {
  const parts = out.split('\0');
  const counts = new Map<string, { additions: number | null; deletions: number | null }>();
  for (let i = 0; i < parts.length; ) {
    const head = parts[i++];
    if (!head) continue;
    // Paths can hold tabs: only the first two separate fields.
    const [a, d, ...rest] = head.split('\t');
    const p = rest.join('\t');
    let file = p;
    // A rename has an empty path field followed by the old and new paths.
    if (p === '') {
      i++;
      file = parts[i++];
    }
    if (!file) continue;
    counts.set(file, {
      additions: a === '-' ? null : Number(a),
      deletions: d === '-' ? null : Number(d),
    });
  }
  return counts;
}

/** Files that differ between two snapshot commits, sorted by path. */
export async function diffSnapshots(
  folder: string,
  from: string,
  to: string,
): Promise<{ files: TurnFileChange[]; truncated: boolean }> {
  const [names, nums] = await Promise.all([
    git(folder, ['diff-tree', '-r', '-z', '-M', '--relative', '--name-status', from, to]),
    git(folder, ['diff-tree', '-r', '-z', '-M', '--relative', '--numstat', from, to]),
  ]);
  const counts = parseNumstat(nums.stdout.toString('utf8'));
  const all = parseNameStatus(names.stdout.toString('utf8'))
    .map((f) => ({ ...f, ...(counts.get(f.path) ?? { additions: null, deletions: null }) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files: all.slice(0, MAX_TURN_FILES), truncated: all.length > MAX_TURN_FILES };
}

async function summarizeTurn(
  folder: string,
  turnId: string,
  start: SnapshotRef,
  end: SnapshotRef,
): Promise<TurnChangesSummary> {
  const times = {
    turnId,
    startedAt: new Date(start.at).toISOString(),
    finishedAt: new Date(end.at).toISOString(),
  };
  const headMove = await turnHeadMove(folder, start.head, end.head);
  if (headMove && headMoveHidesFiles(headMove)) {
    return { ...times, files: [], truncated: false, headMove };
  }
  // A switch at the same commit (`git switch -c`): the trees differ only by
  // working-tree edits, so the diff and turn-start discards stay right.
  const diff = await diffSnapshots(folder, start.sha, end.sha);
  return { ...times, ...diff, ...(headMove ? { headMove } : {}) };
}

/** The session's finished turns with their changes, newest first. */
export async function listTurns(
  folder: string,
  sessionId: string,
  limit = KEEP_TURNS,
): Promise<TurnChangesSummary[]> {
  const turns = (await listTurnRefs(folder, sessionId)).filter((t) => t.end).slice(0, limit);
  return Promise.all(turns.map((t) => summarizeTurn(folder, t.turnId, t.start!, t.end!)));
}

/** One finished turn, or null when it has no start and end snapshot. */
export async function readTurn(
  folder: string,
  sessionId: string,
  turnId: string,
): Promise<TurnChangesSummary | null> {
  const turn = (await listTurnRefs(folder, sessionId)).find((t) => t.turnId === turnId);
  if (!turn?.start || !turn.end) return null;
  return summarizeTurn(folder, turnId, turn.start, turn.end);
}

interface TreeEntry {
  mode: string;
  sha: string;
  size: number | null;
}

async function treeEntry(
  folder: string,
  treeish: string,
  relPath: string,
): Promise<TreeEntry | null> {
  // Without --full-tree, ls-tree reads from the folder's place in the repo, matching
  // the folder-relative paths diff-tree --relative reports.
  const out = await git(folder, ['ls-tree', '-z', '--long', treeish, '--', relPath]);
  const line = out.stdout.toString('utf8').split('\0')[0];
  if (!line) return null;
  // Split at the first tab only: the name after it may hold tabs itself.
  const tab = line.indexOf('\t');
  if (tab < 0) return null;
  const meta = line.slice(0, tab);
  const name = line.slice(tab + 1);
  if (name !== relPath) return null;
  const [mode, type, sha, size] = meta.split(/\s+/);
  if (type !== 'blob') return null;
  return { mode, sha, size: size === '-' ? null : Number(size) };
}

/**
 * A file at the start of a turn. `sha`/`size` name its on-disk bytes: the
 * raw copy when git converted it, otherwise the stored blob, which then is
 * the bytes.
 */
async function turnStartEntry(
  folder: string,
  sessionId: string,
  turnId: string,
  relPath: string,
): Promise<TreeEntry | null | 'no-turn'> {
  const start = await resolveRef(folder, turnRef(sessionId, turnId, 'start'));
  if (!start) return 'no-turn';
  const stored = await treeEntry(folder, start, relPath);
  if (!stored) return null;
  const rawCommit = await resolveRef(folder, `${start}^1`);
  const raw = rawCommit ? await treeEntry(folder, rawCommit, relPath) : null;
  return raw ? { ...raw, mode: stored.mode } : stored;
}

/** A file in the end snapshot, which stores git's normalized blobs only. */
async function turnEndEntry(
  folder: string,
  sessionId: string,
  turnId: string,
  relPath: string,
): Promise<TreeEntry | null | 'no-turn'> {
  const end = await resolveRef(folder, turnRef(sessionId, turnId, 'end'));
  if (!end) return 'no-turn';
  return treeEntry(folder, end, relPath);
}

function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

/**
 * A file's content at the start of a turn, for the left side of the diff, or
 * as the turn left it (`end`), which tells the agent's edits from later ones.
 */
export async function readTurnFile(
  folder: string,
  sessionId: string,
  turnId: string,
  relPath: string,
  at: TurnFileMoment = 'start',
): Promise<TurnFileContent | null> {
  const entry = await (at === 'end'
    ? turnEndEntry(folder, sessionId, turnId, relPath)
    : turnStartEntry(folder, sessionId, turnId, relPath));
  if (entry === 'no-turn') return null;
  if (!entry) return { kind: 'absent' };
  if (entry.mode === '160000') return { kind: 'binary' };
  if (entry.size !== null && entry.size > MAX_TURN_FILE_BYTES) {
    return { kind: 'tooLarge', bytes: entry.size };
  }
  const blob = (await git(folder, ['cat-file', 'blob', entry.sha])).stdout;
  if (looksBinary(blob)) return { kind: 'binary' };
  return { kind: 'text', text: blob.toString('utf8') };
}

/**
 * A file as stored in `commit` (folder-relative path). Null when the commit is
 * not in this repository, which happens when the Hub reviewed a commit this
 * laptop never fetched.
 */
export async function readCommitFile(
  folder: string,
  commit: string,
  relPath: string,
): Promise<TurnFileContent | null> {
  if (!/^[0-9a-f]{7,64}$/.test(commit)) return null;
  const sha = await resolveRef(folder, commit);
  if (!sha) return null;
  const entry = await treeEntry(folder, sha, relPath);
  if (!entry) return { kind: 'absent' };
  if (entry.mode === '160000') return { kind: 'binary' };
  if (entry.size !== null && entry.size > MAX_TURN_FILE_BYTES) {
    return { kind: 'tooLarge', bytes: entry.size };
  }
  const blob = (await git(folder, ['cat-file', 'blob', entry.sha])).stdout;
  if (looksBinary(blob)) return { kind: 'binary' };
  return { kind: 'text', text: blob.toString('utf8') };
}

export type RestoreResult = { ok: true } | { ok: false; error: string };

/**
 * Put one file back the way it was at the start of a turn: rewrite it,
 * delete it when the turn added it, recreate it when the turn deleted it.
 * `target` is the worktree-relative path `resolveWorktreeTarget` checked for
 * `relPath`. The agent can swap folders for symlinks after that check, so the
 * write and delete go through the helpers that check the path again as they
 * touch it. A turn-start symlink (mode 120000) is not recreated.
 */
export async function restoreTurnFile(
  folder: string,
  sessionId: string,
  turnId: string,
  relPath: string,
  target: string,
  /**
   * The turn's diff says the path did not exist at its start. Only then is a
   * missing start entry taken as "delete it"; otherwise it means the snapshot
   * could not be read for this name, and the file is left alone.
   */
  createdDuringTurn: boolean,
): Promise<RestoreResult> {
  const entry = await turnStartEntry(folder, sessionId, turnId, relPath);
  if (entry === 'no-turn') return { ok: false, error: 'That turn is no longer kept.' };
  if (!entry) {
    if (!createdDuringTurn) {
      return {
        ok: false,
        error: `Could not find the pre-turn content of ${relPath}, so it was left as it is.`,
      };
    }
    return removeWorktreeFile(folder, target);
  }
  if (entry.mode !== '100644' && entry.mode !== '100755') {
    return { ok: false, error: `${relPath} is not a regular file; restore it by hand.` };
  }
  const blob = (await git(folder, ['cat-file', 'blob', entry.sha])).stdout;
  return writeWorktreeFile(folder, target, blob, entry.mode === '100755' ? 0o755 : 0o644);
}
