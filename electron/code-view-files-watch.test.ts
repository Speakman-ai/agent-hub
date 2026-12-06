import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { execFileSync } from 'child_process';
import os from 'os';
import path from 'path';
import * as worktree from './code-mode-worktree-path.js';
import { createCodeViewFiles } from './code-view-files.js';

const observed = vi.hoisted(
  () =>
    [] as Array<{
      directory: string;
      active: boolean;
      callback: (event: string) => void;
    }>,
);
vi.mock('fs', async (original) => ({
  ...(await original<typeof import('fs')>()),
  watch: (directory: string, callback: (event: string) => void) => {
    const observer = { directory, active: true, callback };
    observed.push(observer);
    return {
      close: () => {
        observer.active = false;
      },
      on: vi.fn(),
    };
  },
}));
function renamed(directory: string) {
  for (const observer of [...observed]) {
    if (observer.directory === directory && observer.active) observer.callback('rename');
  }
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  observed.length = 0;
});
it.each(['ignored', 'untracked'])(
  'observes a second change during a %s directory refresh with unchanged git status',
  async (kind) => {
    vi.useFakeTimers();
    const root = await mkdtemp(path.join(os.tmpdir(), 'watch-handoff-'));
    const directory = path.join(root, 'folder');
    const changed = vi.fn();
    const service = createCodeViewFiles(
      root,
      { trashItem: vi.fn(), showItemInFolder: vi.fn(), copy: vi.fn() },
      changed,
    );
    const status = () =>
      execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=normal'], {
        cwd: root,
      }).toString();
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      await mkdir(directory);
      await writeFile(path.join(directory, 'first'), '');
      if (kind === 'ignored') await writeFile(path.join(root, '.gitignore'), 'folder/\n');
      const before = status();
      await service.request({ op: 'watch' });
      await service.request({ op: 'list', path: 'folder' });
      // The first rename invalidates the current watch, just as creating a child does.
      await writeFile(path.join(directory, 'second'), '');
      renamed(directory);
      await vi.advanceTimersByTimeAsync(61);
      expect(changed).toHaveBeenCalledOnce();
      changed.mockClear();
      const read = worktree.listWorktreeDirectory;
      vi.spyOn(worktree, 'listWorktreeDirectory').mockImplementationOnce(async (...args) => {
        const snapshot = await read(...args);
        // Precisely after enumeration but before main receives it / finishes watch setup.
        await writeFile(path.join(directory, 'third'), '');
        renamed(directory);
        return snapshot;
      });
      const snapshot = await service.request({ op: 'list', path: 'folder' });
      expect(snapshot.ok && snapshot.entries?.map((e) => e.name)).toEqual(['first', 'second']);
      expect(status()).toBe(before);
      await vi.advanceTimersByTimeAsync(61);
      expect(changed).toHaveBeenCalledOnce();
      const [next] = await Promise.all([
        service.request({ op: 'list', path: 'folder' }),
        service.request({ op: 'list', path: 'folder' }),
      ]);
      expect(next.ok && next.entries?.map((e) => e.name)).toEqual(['first', 'second', 'third']);
      expect(observed.filter((o) => o.directory === directory && o.active)).toHaveLength(1);
      // A late callback from the retired watcher cannot invalidate its successor.
      changed.mockClear();
      observed.find((o) => o.directory === directory && !o.active)!.callback('rename');
      await vi.advanceTimersByTimeAsync(61);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      service.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('does not restart observation when unwatch cancels a pending watch setup', async () => {
  vi.useFakeTimers();
  const root = await mkdtemp(path.join(os.tmpdir(), 'watch-cancel-'));
  const service = createCodeViewFiles(
    root,
    { trashItem: vi.fn(), showItemInFolder: vi.fn(), copy: vi.fn() },
    vi.fn(),
  );
  const resolvePath = worktree.resolveWorktreePath;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(worktree, 'resolveWorktreePath').mockImplementationOnce(async (...args) => {
    await gate;
    return resolvePath(...args);
  });
  try {
    const pending = service.request({ op: 'watch' });
    await service.request({ op: 'unwatch' });
    release();
    await pending;
    expect(observed.filter((o) => o.active)).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    service.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
