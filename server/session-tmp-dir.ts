/**
 * A private temp folder per session.
 *
 * Sessions run as the same OS user, so files they write to a shared `/tmp` under
 * the same name overwrite each other. Each session's processes get a TMPDIR of
 * their own instead. It is removed when the session is purged, and
 * `sweepSessionTmpDirs` removes the folders of sessions deleted any other way.
 *
 * The folders are in the Hub's data folder when that is on another disk than the
 * shared temp folder. On a server the temp folder is on the system disk, which is
 * small and shared with Docker, and a session can write many GB. On one disk they
 * stay in the shared temp folder, as moving them would gain nothing.
 *
 * Paths are kept short: tools put UNIX sockets under TMPDIR, and a socket path is
 * limited to about 100 bytes. When the path in the data folder is long, or has
 * characters that scripts tend not to quote, sessions get it through a short link in
 * the shared temp folder.
 */
import { createHash } from 'crypto';
import {
  lstatSync,
  mkdirSync,
  promises as fsp,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'fs';
import os from 'os';
import path from 'path';

const shortHash = (value: string, length: number): string =>
  createHash('sha256').update(value).digest('hex').slice(0, length);

// macOS sets a long per-user TMPDIR that leaves no room for a socket path.
const sharedTmpDir = (): string => (process.platform === 'darwin' ? '/tmp' : os.tmpdir());

const rootInSharedTmp = (dataDir: string): string =>
  path.join(sharedTmpDir(), `ah-${shortHash(path.resolve(dataDir), 8)}`);

const rootInDataDir = (dataDir: string): string => path.join(path.resolve(dataDir), 'session-tmp');

/** Leaves 65 bytes of a socket path for the session's folder and the socket's own name. */
const MAX_ROOT_LENGTH = 42;

/** Which disk a folder is on. Throws when it does not exist. */
export type DiskOf = (dir: string) => number | bigint;
const diskOf: DiskOf = (dir) => statSync(dir).dev;

/** Where the session temp folders of the Hub that owns `dataDir` are stored. */
export function sessionTmpStore(dataDir: string, disk: DiskOf = diskOf): string {
  try {
    if (disk(path.resolve(dataDir)) !== disk(sharedTmpDir())) return rootInDataDir(dataDir);
  } catch {
    // No such data folder yet.
  }
  return rootInSharedTmp(dataDir);
}

/** The path sessions reach that folder by: itself, or a short link to it. */
export function sessionTmpRoot(dataDir: string, disk?: DiskOf): string {
  const store = sessionTmpStore(dataDir, disk);
  const usable = store.length <= MAX_ROOT_LENGTH && /^[\w./-]+$/.test(store);
  return usable || store === rootInSharedTmp(dataDir) ? store : `${rootInSharedTmp(dataDir)}-data`;
}

export function sessionTmpDir(sessionId: string, dataDir: string, disk?: DiskOf): string {
  return path.join(sessionTmpRoot(dataDir, disk), shortHash(sessionId, 12));
}

/** The session id a Design Studio chat runs under. It has no row in `sessions`. */
export const designSessionId = (designId: string): string => `design:${designId}`;

/** Make `dir` for this user only. Throws when something else is already there. */
function makePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
    throw new Error(`${dir} is not a folder of this user`);
  }
}

/** Make `link` lead to `target`. Throws when something of another user is in its place. */
function linkTo(link: string, target: string): void {
  const stat = lstatSync(link, { throwIfNoEntry: false });
  const uid = process.getuid?.();
  if (stat) {
    if (!stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid)) {
      throw new Error(`${link} is not a link of this user`);
    }
    if (path.resolve(readlinkSync(link)) === target) return;
    rmSync(link);
  }
  try {
    // A junction needs no special rights on Windows. Ignored elsewhere.
    symlinkSync(target, link, 'junction');
  } catch (err) {
    // Another process of this Hub made it first.
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    if (path.resolve(readlinkSync(link)) !== target) throw err;
  }
}

/**
 * Point `env` at the session's temp folder, creating it. When that fails the env
 * keeps the shared one, so a full or odd temp folder does not block a turn.
 */
export function applySessionTmpDir(
  env: NodeJS.ProcessEnv,
  sessionId: string,
  dataDir: string,
  disk?: DiskOf,
): void {
  let dir: string;
  try {
    const store = sessionTmpStore(dataDir, disk);
    dir = sessionTmpDir(sessionId, dataDir, disk);
    makePrivateDir(store);
    if (path.dirname(dir) !== store) linkTo(path.dirname(dir), store);
    makePrivateDir(dir);
  } catch (err) {
    console.warn(
      `[session-tmp] session ${sessionId} uses the shared temp folder: ${(err as Error).message}`,
    );
    return;
  }
  env.TMPDIR = dir;
  if (process.platform === 'win32') {
    env.TEMP = dir;
    env.TMP = dir;
  }
}

/** Moved aside at once, then deleted in the background: it can hold any number of files. */
async function removeDir(dir: string): Promise<void> {
  let target = dir;
  if (!dir.endsWith('.removing')) {
    try {
      target = `${dir}.removing`;
      renameSync(dir, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      target = dir;
    }
  }
  try {
    await fsp.rm(target, { recursive: true, force: true });
  } catch (err) {
    console.warn(`[session-tmp] could not remove ${target}: ${(err as Error).message}`);
  }
}

/** Both places a session's folder can be: the data folder can move to another disk. */
const allRoots = (dataDir: string): string[] => [rootInDataDir(dataDir), rootInSharedTmp(dataDir)];

export async function removeSessionTmpDir(sessionId: string, dataDir: string): Promise<void> {
  for (const root of allRoots(dataDir)) {
    await removeDir(path.join(root, shortHash(sessionId, 12)));
  }
}

/**
 * How long a folder without a session is left alone. A desktop app can open a
 * terminal for a Hub session it has no row for yet.
 */
const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Remove the folders of sessions that are not in `sessionIds` and saw no change for
 * a day. Returns how many.
 */
export async function sweepSessionTmpDirs(
  dataDir: string,
  sessionIds: () => Iterable<string>,
  now: number = Date.now(),
): Promise<number> {
  const dirs = allRoots(dataDir).flatMap((root) => {
    try {
      return readdirSync(root).map((name) => path.join(root, name));
    } catch {
      return []; // no session has run there
    }
  });
  if (dirs.length === 0) return 0;
  const known = new Set<string>();
  for (const id of sessionIds()) known.add(shortHash(id, 12));
  const stale = dirs.filter((dir) => {
    if (known.has(path.basename(dir))) return false;
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    return stat !== undefined && now - stat.mtimeMs > ORPHAN_AGE_MS;
  });
  for (const dir of stale) await removeDir(dir);
  return stale.length;
}
