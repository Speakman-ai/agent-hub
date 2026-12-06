import { mkdtemp, mkdir, rename, symlink, rm, writeFile, readdir, readFile } from 'fs/promises';
import os from 'os';
import { createCodeViewFiles } from './code-view-files.js';
import path from 'path';
import {
  createWorktreeEntry,
  renameWorktreeEntry,
  trashWorktreeEntry,
} from './code-mode-worktree-path.js';
it.each(['file', 'folder', 'rename'])(
  'anchors %s operations when a parent is replaced by an outward symlink',
  async (op) => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'rail-race-'));
    const root = path.join(temp, 'root');
    const outside = path.join(temp, 'outside');
    try {
      await mkdir(path.join(root, 'src'), { recursive: true });
      await mkdir(outside);
      await writeFile(path.join(root, 'src/a'), '');
      const hooks = {
        beforeMutation: async () => {
          await rename(path.join(root, 'src'), path.join(root, 'held'));
          await symlink(outside, path.join(root, 'src'), 'dir');
        },
      };
      const result =
        op === 'rename'
          ? await renameWorktreeEntry(root, 'src/a', 'src/b', hooks)
          : await createWorktreeEntry(root, 'src/new', op === 'folder', hooks);
      expect(result.ok).toBe(true);
      expect(await readdir(outside)).toEqual([]);
      expect(await readdir(path.join(root, 'held'))).toContain(op === 'rename' ? 'b' : 'new');
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);

it('stages trash from the anchored parent even when the original parent is replaced', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'trash-race-'));
  const root = path.join(temp, 'root');
  const outside = path.join(temp, 'outside');
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(outside);
    await writeFile(path.join(root, 'src/file'), 'selected');
    await writeFile(path.join(outside, 'file'), 'outside');
    const trash = vi.fn(async (staged: string) => {
      expect(staged.startsWith(root + path.sep)).toBe(false);
      expect(await readFile(staged, 'utf8')).toBe('selected');
      await rm(staged);
    });
    const result = await trashWorktreeEntry(root, 'src/file', trash, {
      beforeMutation: async () => {
        await rename(path.join(root, 'src'), path.join(root, 'held'));
        await symlink(outside, path.join(root, 'src'), 'dir');
      },
    });
    expect(result).toEqual({ ok: true });
    expect(trash).toHaveBeenCalledOnce();
    expect(await readFile(path.join(outside, 'file'), 'utf8')).toBe('outside');
    expect(await readdir(temp)).toEqual(expect.arrayContaining(['root', 'outside']));
    expect((await readdir(temp)).some((name) => name.startsWith('.agent-hub-trash-'))).toBe(false);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
it('retains a recoverable staged item if OS trash fails', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'trash-failure-'));
  const root = path.join(temp, 'root');
  let stagedPath = '';
  try {
    await mkdir(root);
    await writeFile(path.join(root, 'file'), 'keep');
    const result = await trashWorktreeEntry(root, 'file', async (staged) => {
      stagedPath = staged;
      throw new Error('OS trash unavailable');
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(stagedPath) });
    expect(await readFile(stagedPath, 'utf8')).toBe('keep');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it('preserves both files when a destination is created immediately before rename', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rename-collision-'));
  try {
    await writeFile(path.join(root, 'source'), 'source contents');
    const result = await renameWorktreeEntry(root, 'source', 'destination', {
      beforeRename: () => writeFile(path.join(root, 'destination'), 'concurrent contents'),
    });
    expect(result.ok).toBe(false);
    expect(await readFile(path.join(root, 'source'), 'utf8')).toBe('source contents');
    expect(await readFile(path.join(root, 'destination'), 'utf8')).toBe('concurrent contents');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it('never returns outside filenames after a checked directory is replaced', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'listing-race-'));
  const root = path.join(temp, 'root');
  const outside = path.join(temp, 'outside');
  const service = createCodeViewFiles(
    root,
    { trashItem: vi.fn(), showItemInFolder: vi.fn(), copy: vi.fn() },
    vi.fn(),
    {
      beforeMutation: async () => {
        await rename(path.join(root, 'src'), path.join(root, 'held'));
        await symlink(outside, path.join(root, 'src'), 'dir');
      },
    },
  );
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(outside);
    await writeFile(path.join(root, 'src/inside'), '');
    await writeFile(path.join(outside, 'secret-name'), '');
    const result = await service.request({ op: 'list', path: 'src' });
    expect(JSON.stringify(result)).not.toContain('secret-name');
    if (result.ok) expect(result.entries?.map((e) => e.name)).toEqual(['inside']);
  } finally {
    service.dispose();
    await rm(temp, { recursive: true, force: true });
  }
});

it.each(['empty directory', 'nonempty directory', 'symlink'])(
  'never replaces a concurrent %s destination',
  async (kind) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'rename-dir-collision-'));
    try {
      await mkdir(path.join(root, 'source'));
      await writeFile(path.join(root, 'source/original'), 'keep');
      await writeFile(path.join(root, 'target'), 'target');
      const result = await renameWorktreeEntry(root, 'source', 'destination', {
        beforeRename: async () => {
          if (kind === 'symlink') await symlink('target', path.join(root, 'destination'));
          else {
            await mkdir(path.join(root, 'destination'));
            if (kind === 'nonempty directory')
              await writeFile(path.join(root, 'destination/concurrent'), 'new');
          }
        },
      });
      expect(result.ok).toBe(false);
      expect(await readFile(path.join(root, 'source/original'), 'utf8')).toBe('keep');
      if (kind === 'symlink')
        expect(await readFile(path.join(root, 'destination'), 'utf8')).toBe('target');
      else
        expect(await readdir(path.join(root, 'destination'))).toEqual(
          kind === 'empty directory' ? [] : ['concurrent'],
        );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
it('renames a nonempty directory without copying its contents', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rename-directory-'));
  try {
    await mkdir(path.join(root, 'source'));
    await writeFile(path.join(root, 'source/file'), 'keep');
    expect(await renameWorktreeEntry(root, 'source', 'destination')).toEqual({ ok: true });
    expect(await readdir(root)).toEqual(['destination']);
    expect(await readFile(path.join(root, 'destination/file'), 'utf8')).toBe('keep');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses enumeration when the held directory itself moves outside the worktree', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'listing-moved-out-'));
  const root = path.join(temp, 'root');
  const service = createCodeViewFiles(
    root,
    { trashItem: vi.fn(), showItemInFolder: vi.fn(), copy: vi.fn() },
    vi.fn(),
    {
      beforeMutation: () => rename(path.join(root, 'src'), path.join(temp, 'moved')),
    },
  );
  try {
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src/inside'), '');
    expect(await service.request({ op: 'list', path: 'src' })).toMatchObject({ ok: false });
  } finally {
    service.dispose();
    await rm(temp, { recursive: true, force: true });
  }
});
