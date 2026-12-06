import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from 'fs/promises';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { createCodeViewFiles, parseFileStatus } from './code-view-files.js';

let root: string;
let service: ReturnType<typeof createCodeViewFiles>;
const shell = { trashItem: vi.fn(), showItemInFolder: vi.fn(), copy: vi.fn() };
const changed = vi.fn();
const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'files-rail-'));
  changed.mockClear();
  shell.trashItem
    .mockReset()
    .mockImplementation((target: string) => rm(target, { recursive: true }));
  service = createCodeViewFiles(root, shell, changed);
});
afterEach(async () => {
  service.dispose();
  await rm(root, { recursive: true, force: true });
});

it('maps staged, modified, untracked, deleted and renamed NUL-delimited filenames', () => {
  expect([...parseFileStatus(' M a\0A  b\0?? new file\0 D gone\0R  next\0old\0')]).toEqual([
    ['a', 'M'],
    ['b', 'A'],
    ['new file', 'U'],
    ['gone', 'D'],
    ['next', 'A'],
  ]);
});
it('lists one level, folders first, with ignore and git markers including deletions', async () => {
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/nested'), 'nested');
  await writeFile(path.join(root, 'gone'), 'old');
  await writeFile(path.join(root, 'modified'), 'old');
  git('add', '.');
  git('commit', '-m', 'initial');
  await rm(path.join(root, 'gone'));
  await writeFile(path.join(root, 'modified'), 'new');
  await writeFile(path.join(root, '.gitignore'), 'ignored\n');
  await writeFile(path.join(root, 'ignored'), '');
  await writeFile(path.join(root, 'added'), '');
  git('add', 'added');
  const result = await service.request({ op: 'list', path: '' });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.entries?.[0]).toMatchObject({ path: 'src', directory: true });
  expect(result.entries).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ path: 'src/nested' })]),
  );
  expect(result.entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: 'gone', status: 'D' }),
      expect.objectContaining({ path: 'modified', status: 'M' }),
      expect.objectContaining({ path: 'added', status: 'A' }),
      expect.objectContaining({ path: '.gitignore', status: 'U' }),
      expect.objectContaining({ path: 'ignored', ignored: true }),
    ]),
  );
});
it('refuses traversal, git metadata and outward symlinks for reads and writes', async () => {
  await symlink(os.tmpdir(), path.join(root, 'escape'), 'dir');
  await mkdir(path.join(root, '.git'));
  await writeFile(path.join(root, 'ok'), 'safe');
  for (const unsafe of ['../', 'escape', '.git']) {
    expect((await service.request({ op: 'list', path: unsafe })).ok).toBe(false);
    expect((await service.request({ op: 'newFile', path: `${unsafe}/bad` })).ok).toBe(false);
    expect(
      (await service.request({ op: 'rename', path: 'ok', destination: `${unsafe}/bad` })).ok,
    ).toBe(false);
  }
  expect(await readFile(path.join(root, 'ok'), 'utf8')).toBe('safe');
});
it('creates, renames, copies and requires confirmation before using the OS trash', async () => {
  expect(await service.request({ op: 'newFolder', path: 'src' })).toEqual({ ok: true });
  expect(await service.request({ op: 'newFile', path: 'src/a' })).toEqual({ ok: true });
  expect(await service.request({ op: 'newFile', path: 'src/a' })).toMatchObject({ ok: false });
  expect(await service.request({ op: 'rename', path: 'src/a', destination: 'src/b' })).toEqual({
    ok: true,
  });
  await service.request({ op: 'copyRelativePath', path: 'src/b' });
  expect(shell.copy).toHaveBeenCalledWith('src/b');
  expect(await service.request({ op: 'trash', path: 'src/b', confirmed: false })).toMatchObject({
    ok: false,
  });
  expect(await service.request({ op: 'trash', path: 'src/b', confirmed: true })).toEqual({
    ok: true,
  });
  expect(path.basename(shell.trashItem.mock.calls.at(-1)![0])).toBe('b');
  expect(shell.trashItem.mock.calls.at(-1)![0].startsWith(root + path.sep)).toBe(false);
});
it('watches loaded directories within a second and stops callbacks on disposal', async () => {
  await mkdir(path.join(root, 'src'));
  await service.request({ op: 'watch' });
  await service.request({ op: 'list', path: 'src' });
  await writeFile(path.join(root, 'src/new'), '');
  await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 900, interval: 20 });
  service.dispose();
  changed.mockClear();
  await writeFile(path.join(root, 'src/after'), '');
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(changed).not.toHaveBeenCalled();
});
it('expands deleted tracked directories without a disk walk', async () => {
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  await mkdir(path.join(root, 'gone/nested'), { recursive: true });
  await writeFile(path.join(root, 'gone/nested/file'), '');
  git('add', '.');
  git('commit', '-m', 'initial');
  await rm(path.join(root, 'gone'), { recursive: true });
  expect(await service.request({ op: 'list', path: 'gone' })).toMatchObject({
    ok: true,
    entries: [{ path: 'gone/nested', directory: true, status: 'D' }],
  });
  expect(await service.request({ op: 'list', path: 'gone/nested' })).toMatchObject({
    ok: true,
    entries: [{ path: 'gone/nested/file', directory: false, status: 'D' }],
  });
});
it('reattaches a watch when a loaded directory is replaced', async () => {
  await mkdir(path.join(root, 'src'));
  await service.request({ op: 'watch' });
  await service.request({ op: 'list', path: 'src' });
  await rm(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'src'));
  await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 900 });
  await service.request({ op: 'list', path: 'src' });
  changed.mockClear();
  await writeFile(path.join(root, 'src/new'), '');
  await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 900 });
});
it('trashes an internal symlink itself, preserving the linked file', async () => {
  await writeFile(path.join(root, 'target'), 'keep');
  await symlink('target', path.join(root, 'link'));
  expect(await service.request({ op: 'trash', path: 'link', confirmed: true })).toEqual({
    ok: true,
  });
  expect(path.basename(shell.trashItem.mock.calls.at(-1)![0])).toBe('link');
  expect(await readFile(path.join(root, 'target'), 'utf8')).toBe('keep');
});

it('distinguishes an existing folder decorated D from a missing tracked entry', async () => {
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/a.ts'), '');
  await writeFile(path.join(root, 'src/b.ts'), '');
  git('add', '.');
  git('commit', '-m', 'initial');
  await rm(path.join(root, 'src/a.ts'));
  expect(await service.request({ op: 'list', path: '' })).toMatchObject({
    ok: true,
    entries: [expect.objectContaining({ path: 'src', status: 'D', exists: true })],
  });
  expect(await service.request({ op: 'list', path: 'src' })).toMatchObject({
    ok: true,
    entries: expect.arrayContaining([
      expect.objectContaining({ path: 'src/a.ts', exists: false }),
      expect.objectContaining({ path: 'src/b.ts', exists: true }),
    ]),
  });
});
it('marks descendants of collapsed untracked directories while respecting ignored entries', async () => {
  git('init', '-b', 'main');
  await writeFile(path.join(root, '.gitignore'), '*.ignored\n');
  await mkdir(path.join(root, 'newdir/nested'), { recursive: true });
  await writeFile(path.join(root, 'newdir/a.ts'), '');
  await writeFile(path.join(root, 'newdir/a.ignored'), '');
  await writeFile(path.join(root, 'newdir/nested/b.ts'), '');
  expect(await service.request({ op: 'list', path: 'newdir' })).toMatchObject({
    ok: true,
    entries: expect.arrayContaining([
      expect.objectContaining({ path: 'newdir/a.ts', status: 'U' }),
      expect.objectContaining({ path: 'newdir/a.ignored', ignored: true, status: null }),
      expect.objectContaining({ path: 'newdir/nested', status: 'U' }),
    ]),
  });
  expect(await service.request({ op: 'list', path: 'newdir/nested' })).toMatchObject({
    ok: true,
    entries: [expect.objectContaining({ path: 'newdir/nested/b.ts', status: 'U' })],
  });
});
it('never passes a mutable worktree pathname to OS trash', async () => {
  const outside = await mkdtemp(path.join(os.tmpdir(), 'rail-outside-'));
  try {
    await mkdir(path.join(root, 'src'));
    await writeFile(path.join(root, 'src/file'), 'selected');
    await writeFile(path.join(outside, 'file'), 'outside');
    shell.trashItem.mockImplementationOnce(async (target: string) => {
      const { rename } = await import('fs/promises');
      await rename(path.join(root, 'src'), path.join(root, 'held'));
      await symlink(outside, path.join(root, 'src'), 'dir');
      await rm(target, { recursive: true });
    });
    expect(await service.request({ op: 'trash', path: 'src/file', confirmed: true })).toEqual({
      ok: true,
    });
    expect(await readFile(path.join(outside, 'file'), 'utf8')).toBe('outside');
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
it('copies a missing entry path without requiring physical existence', async () => {
  expect(await service.request({ op: 'copyPath', path: 'gone' })).toEqual({ ok: true });
  expect(shell.copy).toHaveBeenLastCalledWith(path.join(root, 'gone'));
  expect(await service.request({ op: 'copyRelativePath', path: 'gone' })).toEqual({ ok: true });
  expect(shell.copy).toHaveBeenLastCalledWith('gone');
  expect(await service.request({ op: 'copyPath', path: '../outside' })).toMatchObject({
    ok: false,
  });
});
