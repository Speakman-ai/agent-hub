import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('./node-pty-spawn-helper.js', () => ({
  prepareNodePtySpawnHelper: vi.fn(),
  resolveNodePtySpawnHelper: vi.fn(),
  spawnHelperProblem: vi.fn(),
}));

import { spawn } from 'node-pty';
import {
  prepareNodePtySpawnHelper,
  resolveNodePtySpawnHelper,
  spawnHelperProblem,
} from './node-pty-spawn-helper.js';
import { createPtyFactory, defaultPtyFactory, ptyFailureLog } from './node-pty-factory.js';

const opts = {
  command: '/bin/bash',
  args: ['-l'],
  cwd: '/worktree',
  env: { TERM: 'xterm-256color' },
  cols: 80,
  rows: 24,
  name: 'xterm-256color',
};

let logged: string[];
beforeEach(() => {
  vi.resetAllMocks();
  logged = [];
  vi.spyOn(ptyFailureLog, 'error').mockImplementation((msg) => void logged.push(msg));
});

describe('defaultPtyFactory', () => {
  it('prepares the native helper before spawning the terminal', async () => {
    vi.mocked(spawn).mockReturnValue({ pid: 42 } as ReturnType<typeof spawn>);
    expect((await defaultPtyFactory(opts)).pid).toBe(42);
    expect(prepareNodePtySpawnHelper).toHaveBeenCalledOnce();
    expect(vi.mocked(prepareNodePtySpawnHelper).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(spawn).mock.invocationCallOrder[0],
    );
    expect(spawn).toHaveBeenCalledWith('/bin/bash', ['-l'], {
      cwd: '/worktree',
      env: opts.env,
      cols: 80,
      rows: 24,
      name: 'xterm-256color',
    });
  });

  it('includes command and worktree context when native spawning fails', async () => {
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error('posix_spawnp failed.');
    });
    await expect(defaultPtyFactory(opts)).rejects.toThrow(
      'Could not start terminal command /bin/bash in /worktree: posix_spawnp failed.',
    );
  });

  it('does not spawn after launcher preparation fails, and logs why', async () => {
    vi.mocked(prepareNodePtySpawnHelper).mockImplementation(() => {
      throw new Error('Cannot execute terminal launcher');
    });
    await expect(defaultPtyFactory(opts)).rejects.toThrow('Cannot execute terminal launcher');
    expect(spawn).not.toHaveBeenCalled();
    expect(logged).toEqual(['[terminal] Cannot execute terminal launcher']);
  });

  it('names the macOS launcher path and errno on posix_spawnp failure and logs it', async () => {
    const helper =
      '/Applications/Agent Hub.app/Contents/Resources/app.asar.unpacked.unpacked/server/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper';
    vi.mocked(resolveNodePtySpawnHelper).mockReturnValue(helper);
    vi.mocked(spawnHelperProblem).mockReturnValue('ENOENT');
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error('posix_spawnp failed.');
    });
    const run = createPtyFactory('darwin')({ ...opts, cwd: '/' });
    await expect(run).rejects.toThrow(`posix_spawnp failed. (launcher ${helper}: ENOENT)`);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`launcher ${helper}: ENOENT`);
  });
});
