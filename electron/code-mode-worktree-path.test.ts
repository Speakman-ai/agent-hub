import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  isInsideRoot,
  parseFileOpenRequest,
  resolveWorktreePath,
  resolveWorktreeTarget,
} from './code-mode-worktree-path.js';

let tmp: string;
let worktree: string;
let real: (p: string) => string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'code-mode-path-'));
  worktree = path.join(tmp, 'session-1');
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'src', 'a.ts'), 'x');
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'outside');
  fs.mkdirSync(path.join(tmp, 'session-10'));
  fs.writeFileSync(path.join(tmp, 'session-10', 'b.ts'), 'sibling');
  real = (p) => fs.realpathSync(p);
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('resolveWorktreePath', () => {
  it('resolves a relative path from the worktree root', async () => {
    expect(await resolveWorktreePath(worktree, 'src/a.ts')).toEqual({
      ok: true,
      path: real(path.join(worktree, 'src', 'a.ts')),
      relative: 'src/a.ts',
    });
    expect(await resolveWorktreePath(worktree, './src/a.ts')).toMatchObject({ ok: true });
  });

  it('accepts an absolute path inside the worktree', async () => {
    expect(await resolveWorktreePath(worktree, path.join(worktree, 'src', 'a.ts'))).toMatchObject({
      ok: true,
      relative: 'src/a.ts',
    });
  });

  it('refuses an absolute path outside, including a sibling sharing the prefix', async () => {
    expect(await resolveWorktreePath(worktree, path.join(tmp, 'secret.txt'))).toEqual({
      ok: false,
      error: expect.stringMatching(/outside this session's worktree/),
    });
    expect(await resolveWorktreePath(worktree, path.join(tmp, 'session-10', 'b.ts'))).toMatchObject(
      { ok: false },
    );
  });

  it('refuses .. escapes, even to files that exist', async () => {
    expect(await resolveWorktreePath(worktree, '../secret.txt')).toEqual({
      ok: false,
      error: expect.stringMatching(/outside/),
    });
    expect(await resolveWorktreePath(worktree, 'src/../../secret.txt')).toMatchObject({
      ok: false,
    });
  });

  it('opens a child whose name starts with two dots, still refusing parent traversal', async () => {
    fs.mkdirSync(path.join(worktree, '..config'));
    fs.writeFileSync(path.join(worktree, '..config', 'settings.json'), '{}');
    fs.writeFileSync(path.join(worktree, '..env'), 'x');
    expect(await resolveWorktreePath(worktree, '..config/settings.json')).toMatchObject({
      ok: true,
      relative: '..config/settings.json',
    });
    expect(
      await resolveWorktreePath(worktree, path.join(worktree, '..config', 'settings.json')),
    ).toMatchObject({ ok: true });
    expect(await resolveWorktreePath(worktree, '..env')).toMatchObject({ ok: true });
    expect(await resolveWorktreePath(worktree, '..')).toMatchObject({ ok: false });
    expect(await resolveWorktreePath(worktree, '../secret.txt')).toMatchObject({ ok: false });
  });

  it('opens a file with spaces and no extension', async () => {
    fs.mkdirSync(path.join(worktree, 'my scripts'));
    fs.writeFileSync(path.join(worktree, 'my scripts', 'deploy'), '#!/bin/sh');
    expect(await resolveWorktreePath(worktree, 'my scripts/deploy')).toMatchObject({
      ok: true,
      relative: 'my scripts/deploy',
    });
  });

  it('refuses a symlink inside the worktree that points out of it', async () => {
    fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(worktree, 'link.txt'));
    fs.symlinkSync(tmp, path.join(worktree, 'up'));
    expect(await resolveWorktreePath(worktree, 'link.txt')).toEqual({
      ok: false,
      error: expect.stringMatching(/outside/),
    });
    expect(await resolveWorktreePath(worktree, 'up/secret.txt')).toMatchObject({ ok: false });
  });

  it('allows a symlink that stays inside the worktree', async () => {
    fs.symlinkSync(path.join(worktree, 'src', 'a.ts'), path.join(worktree, 'alias.ts'));
    expect(await resolveWorktreePath(worktree, 'alias.ts')).toMatchObject({
      ok: true,
      relative: 'src/a.ts',
    });
  });

  it('works when the worktree path itself goes through a symlink', async () => {
    const linked = path.join(tmp, 'linked-worktree');
    fs.symlinkSync(worktree, linked);
    expect(await resolveWorktreePath(linked, path.join(linked, 'src', 'a.ts'))).toMatchObject({
      ok: true,
      relative: 'src/a.ts',
    });
  });

  it('says when a file is missing or is a folder', async () => {
    expect(await resolveWorktreePath(worktree, 'src/nope.ts')).toEqual({
      ok: false,
      error: 'src/nope.ts does not exist in this worktree.',
    });
    expect(await resolveWorktreePath(worktree, 'src')).toEqual({
      ok: false,
      error: 'src is a folder, not a file.',
    });
  });

  it('says when the worktree is gone', async () => {
    expect(await resolveWorktreePath(path.join(tmp, 'gone'), 'a.ts')).toMatchObject({
      ok: false,
      error: expect.stringMatching(/worktree is not on this machine/),
    });
  });
});

describe('parseFileOpenRequest', () => {
  it('keeps path, line and column; drops bad numbers', () => {
    expect(parseFileOpenRequest({ path: ' src/a.ts ', line: 3, column: 2 })).toEqual({
      ok: true,
      value: { path: ' src/a.ts ', line: 3, column: 2 },
    });
    expect(parseFileOpenRequest({ path: 'a.ts', line: 0, column: 1.5 })).toEqual({
      ok: true,
      value: { path: 'a.ts' },
    });
  });

  it('refuses a missing, empty or NUL path', () => {
    expect(parseFileOpenRequest(null).ok).toBe(false);
    expect(parseFileOpenRequest({ path: '' }).ok).toBe(false);
    expect(parseFileOpenRequest({ path: 'a\0b' }).ok).toBe(false);
    expect(parseFileOpenRequest({ path: 'a'.repeat(5000) }).ok).toBe(false);
  });
});

describe('resolveWorktreeTarget', () => {
  it('resolves a file that does not exist yet, in a folder that does not either', async () => {
    expect(await resolveWorktreeTarget(worktree, 'src/new/deep.ts')).toEqual({
      ok: true,
      path: path.join(real(worktree), 'src', 'new', 'deep.ts'),
      relative: 'src/new/deep.ts',
    });
  });

  it('refuses paths outside the worktree and the .git folder', async () => {
    for (const p of ['../secret.txt', '/etc/passwd', 'src/../../secret.txt', '.git/config', '']) {
      expect(await resolveWorktreeTarget(worktree, p)).toMatchObject({ ok: false });
    }
  });

  it('refuses a folder symlinked into .git, in any case', async () => {
    fs.mkdirSync(path.join(worktree, '.git'));
    fs.writeFileSync(path.join(worktree, '.git', 'config'), '[core]\n');
    fs.rmSync(path.join(worktree, 'src'), { recursive: true });
    fs.symlinkSync(path.join(worktree, '.git'), path.join(worktree, 'src'));
    expect(await resolveWorktreeTarget(worktree, 'src/config')).toEqual({
      ok: false,
      error: 'src/config leads into git metadata.',
    });
    expect(await resolveWorktreeTarget(worktree, 'src/new/hooks')).toMatchObject({ ok: false });
    expect(await resolveWorktreeTarget(worktree, '.GIT/config')).toMatchObject({ ok: false });
    expect(await resolveWorktreeTarget(worktree, 'vendor/lib/.git/HEAD')).toMatchObject({
      ok: false,
    });
  });

  it('refuses a folder symlinked out of the worktree', async () => {
    fs.symlinkSync(tmp, path.join(worktree, 'out'));
    expect(await resolveWorktreeTarget(worktree, 'out/secret.txt')).toEqual({
      ok: false,
      error: "out/secret.txt is outside this session's worktree.",
    });
    expect(await resolveWorktreeTarget(worktree, 'out/missing/x.ts')).toMatchObject({ ok: false });
  });
});

describe('worktree containment with Windows paths', () => {
  const root = 'C:\\Users\\ana\\.agent-hub\\workspaces\\app\\session-1';
  const win = path.win32;

  it('accepts files under the worktree, whatever the case or slash style', () => {
    expect(isInsideRoot(root, `${root}\\src\\main.ts`, win)).toBe(true);
    expect(isInsideRoot(root, root, win)).toBe(true);
    expect(isInsideRoot(root, 'c:/users/ANA/.agent-hub/workspaces/app/session-1/a.ts', win)).toBe(
      true,
    );
    expect(isInsideRoot(root, `${root}\\..config`, win)).toBe(true);
  });

  it('refuses parent folders, siblings, other drives and UNC shares', () => {
    expect(isInsideRoot(root, `${root}\\..\\session-2\\a.ts`, win)).toBe(false);
    expect(isInsideRoot(root, 'C:\\Users\\ana\\.agent-hub\\workspaces\\app\\session-10', win)).toBe(
      false,
    );
    expect(
      isInsideRoot(root, 'D:\\Users\\ana\\.agent-hub\\workspaces\\app\\session-1\\a.ts', win),
    ).toBe(false);
    expect(isInsideRoot(root, '\\\\server\\share\\a.ts', win)).toBe(false);
  });
});
