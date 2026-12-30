import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applySessionTmpDir, sessionTmpRoot } from '../session-tmp-dir.js';
import { enterFileTmpDir, enterRunTmpDir } from './run-tmp-dir.js';

afterEach(() => {
  vi.restoreAllMocks();
});

/** Make a folder last changed `hoursOld` hours ago, with a test file's folder in it. */
function makeRun(name: string, hoursOld: number): { dir: string; dataDir: string } {
  const dir = path.join(os.tmpdir(), name);
  const dataDir = path.join(dir, 'f-1', 'data');
  mkdirSync(dataDir, { recursive: true });
  const at = new Date(Date.now() - hoursOld * 3_600_000);
  utimesSync(dir, at, at);
  return { dir, dataDir };
}

describe('test temp folders', () => {
  it('gives this file its own folder inside the folder of the run', () => {
    expect(path.basename(os.tmpdir())).toMatch(/^f-/);
    expect(path.basename(path.dirname(os.tmpdir()))).toMatch(/^ahtest-/);
    expect(process.env.AGENT_HUB_DATA_DIR).toBe(path.join(os.tmpdir(), 'data'));
  });

  it('deletes what was left in the folder and restores the temp folder', async () => {
    const before = os.tmpdir();
    const { leave } = enterFileTmpDir();
    const left = mkdtempSync(path.join(os.tmpdir(), 'left-behind-'));
    writeFileSync(path.join(left, 'agent-hub.db'), 'data');
    expect(path.dirname(path.dirname(left))).toBe(before);

    await leave();

    expect(existsSync(left)).toBe(false);
    expect(os.tmpdir()).toBe(before);
  });

  it('removes the folder of a killed run, and nothing newer or not its own', async () => {
    const dirs = [
      makeRun('ahtest-killed', 7),
      makeRun('ahtest-running', 1),
      makeRun('someone-elses', 100),
    ].map((run) => run.dir);

    await (
      await enterRunTmpDir()
    )();

    expect(dirs.map((dir) => existsSync(dir))).toEqual([false, true, true]);
  });
});

// macOS keeps session folders in /tmp, outside the folders above.
describe.skipIf(process.platform === 'win32')('session temp folders on macOS', () => {
  function makeSessionRoot(dataDir: string): string {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    applySessionTmpDir({}, 'session-a', dataDir);
    const root = sessionTmpRoot(dataDir);
    expect(path.dirname(root)).toBe('/tmp');
    expect(existsSync(root)).toBe(true);
    return root;
  }

  it('go when the test file finishes', async () => {
    const { dataDir, leave } = enterFileTmpDir();
    const root = makeSessionRoot(dataDir);
    await leave();
    expect(existsSync(root)).toBe(false);
  });

  it('go when the run ends, for a test file that was killed', async () => {
    const leaveRun = await enterRunTmpDir();
    const file = enterFileTmpDir();
    const root = makeSessionRoot(file.dataDir);
    await leaveRun();
    expect(existsSync(root)).toBe(false);
  });

  it('go in a later run when the whole run was killed, and stay while it is running', async () => {
    const killed = makeRun('ahtest-killed-mac', 7);
    const running = makeRun('ahtest-running-mac', 1);
    const killedRoot = makeSessionRoot(killed.dataDir);
    const runningRoot = makeSessionRoot(running.dataDir);

    await (
      await enterRunTmpDir()
    )();

    expect(existsSync(killedRoot)).toBe(false);
    expect(existsSync(runningRoot)).toBe(true);
    // Its owner is not a real run, so clean it up as an abandoned one.
    utimesSync(running.dir, new Date(0), new Date(0));
    await (
      await enterRunTmpDir()
    )();
    expect(existsSync(runningRoot)).toBe(false);
  });
});
