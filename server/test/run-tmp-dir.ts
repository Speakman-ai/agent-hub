/**
 * Where server tests put their temp files.
 *
 * Hundreds of test files call `mkdtempSync(os.tmpdir())` and few remove what they
 * made, which can fill the disk of the machine running them. So each run gets one
 * folder (global-setup.ts) and each test file a folder inside it (setup.ts), with
 * TMPDIR pointing there, and both are deleted whole.
 *
 * Names are short because tests put UNIX sockets under TMPDIR, and a socket path is
 * limited to about 100 bytes.
 */
import { lstatSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';

const RUN_PREFIX = 'ahtest-';
const FILE_PREFIX = 'f-';

/** Longer than any run: a folder this old belongs to one that was killed. */
const ABANDONED_AFTER_MS = 6 * 60 * 60 * 1000;

function removeQuietly(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    console.warn(`[test tmp] could not remove ${dir}: ${(err as Error).message}`);
  }
}

/** Point TMPDIR at a new folder. `restore` puts it back and leaves the folder in place. */
function useNewTmpDir(prefix: string): { dir: string; restore: () => void } {
  const names = process.platform === 'win32' ? ['TEMP', 'TMP'] : ['TMPDIR'];
  const before = names.map((name) => [name, process.env[name]] as const);
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const name of names) process.env[name] = dir;
  const restore = () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  return { dir, restore };
}

/** The Hub data folder of the test file whose temp folder is `fileDir`. */
const dataDirIn = (fileDir: string): string => path.join(fileDir, 'data');

/**
 * Delete the session temp folders of `dataDir`. On macOS they are in `/tmp` whatever
 * TMPDIR says, so deleting the test's own folder does not reach them. Imported here
 * because a module loaded before the test file is out of reach of its `vi.mock`.
 */
async function removeSessionTmpRoot(dataDir: string): Promise<void> {
  try {
    const { sessionTmpRoot } = await import('../session-tmp-dir.js');
    removeQuietly(sessionTmpRoot(dataDir));
  } catch (err) {
    // A test file that mocks `fs` or `os` must not fail on its cleanup.
    console.warn(`[test tmp] session folders of ${dataDir}: ${(err as Error).message}`);
  }
}

/** Give a test file its temp folder and data folder. `leave` deletes both. */
export function enterFileTmpDir(): { dataDir: string; leave: () => Promise<void> } {
  const { dir, restore } = useNewTmpDir(FILE_PREFIX);
  const dataDir = dataDirIn(dir);
  const leave = async () => {
    await removeSessionTmpRoot(dataDir);
    restore();
    removeQuietly(dir);
  };
  return { dataDir, leave };
}

/**
 * Delete a run's folder. A test file whose process was killed still has its folder
 * here, and the folder's path is what names its session temp folders, so those go first.
 */
async function removeRun(runDir: string): Promise<void> {
  for (const name of readdirSync(runDir)) {
    if (name.startsWith(FILE_PREFIX))
      await removeSessionTmpRoot(dataDirIn(path.join(runDir, name)));
  }
  removeQuietly(runDir);
}

async function removeAbandonedRuns(): Promise<void> {
  const base = os.tmpdir();
  for (const name of readdirSync(base)) {
    if (!name.startsWith(RUN_PREFIX)) continue;
    const dir = path.join(base, name);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || Date.now() - stat.mtimeMs <= ABANDONED_AFTER_MS) continue;
    try {
      await removeRun(dir);
    } catch (err) {
      // Another run starting now can be removing the same folder.
      console.warn(`[test tmp] could not remove ${dir}: ${(err as Error).message}`);
    }
  }
}

/** Give the run its temp folder. The returned function deletes it. */
export async function enterRunTmpDir(): Promise<() => Promise<void>> {
  await removeAbandonedRuns();
  const { dir, restore } = useNewTmpDir(RUN_PREFIX);
  return async () => {
    restore();
    await removeRun(dir);
  };
}
