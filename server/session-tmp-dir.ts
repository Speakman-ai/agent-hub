/**
 * A private temp folder per session.
 *
 * Sessions run as the same OS user, so files they write to a shared `/tmp` under
 * the same name overwrite each other. Each session's processes get a TMPDIR of
 * their own instead. It is removed when the session is purged, and
 * `sweepSessionTmpDirs` removes the folders of sessions deleted any other way.
 *
 * Paths are kept short: tools put UNIX sockets under TMPDIR, and a socket path is
 * limited to about 100 bytes.
 */
import { createHash } from 'crypto';
import { lstatSync, mkdirSync, promises as fsp, readdirSync, renameSync } from 'fs';
import os from 'os';
import path from 'path';

const shortHash = (value: string, length: number): string =>
  createHash('sha256').update(value).digest('hex').slice(0, length);

/** The folder holding every session temp folder of the Hub that owns `dataDir`. */
export function sessionTmpRoot(dataDir: string): string {
  // macOS sets a long per-user TMPDIR that leaves no room for a socket path.
  const base = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  return path.join(base, `ah-${shortHash(path.resolve(dataDir), 8)}`);
}

export function sessionTmpDir(sessionId: string, dataDir: string): string {
  return path.join(sessionTmpRoot(dataDir), shortHash(sessionId, 12));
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

/**
 * Point `env` at the session's temp folder, creating it. When that fails the env
 * keeps the shared one, so a full or odd temp folder does not block a turn.
 */
export function applySessionTmpDir(
  env: NodeJS.ProcessEnv,
  sessionId: string,
  dataDir: string,
): void {
  let dir: string;
  try {
    dir = sessionTmpDir(sessionId, dataDir);
    makePrivateDir(path.dirname(dir));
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

export function removeSessionTmpDir(sessionId: string, dataDir: string): Promise<void> {
  return removeDir(sessionTmpDir(sessionId, dataDir));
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
  const root = sessionTmpRoot(dataDir);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0; // no session has run yet
  }
  if (names.length === 0) return 0;
  const known = new Set<string>();
  for (const id of sessionIds()) known.add(shortHash(id, 12));
  const stale = names.filter((name) => {
    if (known.has(name)) return false;
    const stat = lstatSync(path.join(root, name), { throwIfNoEntry: false });
    return stat !== undefined && now - stat.mtimeMs > ORPHAN_AGE_MS;
  });
  for (const name of stale) await removeDir(path.join(root, name));
  return stale.length;
}
