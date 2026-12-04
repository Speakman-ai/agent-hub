import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  removeWorktreeFile,
  resolveWorktreeTarget,
  writeWorktreeFile,
} from './code-mode-worktree-path.js';

let tmp: string;
let worktree: string;
let outside: string;

/** Every file and folder under `dir` with its content, to prove nothing changed. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const rel = path.relative(dir, p);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) {
        out[`${rel}/`] = '';
        walk(p);
      } else {
        out[rel] = fs.readFileSync(p, 'utf8');
      }
    }
  };
  walk(dir);
  return out;
}

function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'symlink-probe-'));
  try {
    fs.symlinkSync(dir, path.join(dir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const symlinks = canSymlink();

/** Replace a worktree folder with a symlink to `to`. */
function swap(rel: string, to: string): void {
  fs.rmSync(path.join(worktree, rel), { recursive: true, force: true });
  fs.symlinkSync(to, path.join(worktree, rel), 'dir');
}

/** Rename a worktree folder aside (it stays the checked folder) and put a symlink to `to` in its place. */
function moveAside(rel: string, to: string): void {
  fs.renameSync(path.join(worktree, rel), path.join(worktree, `${rel}-moved`));
  fs.symlinkSync(to, path.join(worktree, rel), 'dir');
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-mode-write-')));
  worktree = path.join(tmp, 'session-1');
  outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(worktree, 'src', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'src', 'sub', 'file.ts'), 'agent\n');
  fs.mkdirSync(path.join(worktree, '.git', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git', 'sub', 'file.ts'), 'git metadata\n');
  // Mirrors the worktree layout so a write that followed a swapped link would land.
  fs.mkdirSync(path.join(outside, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'sub', 'file.ts'), 'outside\n');
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('writeWorktreeFile', () => {
  it('writes a file and creates missing folders', async () => {
    expect(
      await writeWorktreeFile(worktree, 'src/sub/file.ts', Buffer.from('one\n'), 0o644),
    ).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(worktree, 'src/sub/file.ts'), 'utf8')).toBe('one\n');
    expect(
      await writeWorktreeFile(worktree, 'src/new/deep/x.sh', Buffer.from('#!\n'), 0o755),
    ).toEqual({ ok: true });
    const st = fs.statSync(path.join(worktree, 'src/new/deep/x.sh'));
    expect(st.mode & 0o777).toBe(0o755);
    // No temp files are left behind.
    expect(fs.readdirSync(path.join(worktree, 'src/new/deep'))).toEqual(['x.sh']);
  });

  it('refuses paths outside the worktree or into .git without touching the disk', async () => {
    for (const rel of ['../outside/sub/file.ts', '.git/sub/file.ts', 'a/.Git/x', '/etc/x', '']) {
      expect(await writeWorktreeFile(worktree, rel, Buffer.from('x'), 0o644)).toMatchObject({
        ok: false,
      });
    }
    expect(fs.readFileSync(path.join(worktree, '.git/sub/file.ts'), 'utf8')).toBe('git metadata\n');
  });

  it('replaces an existing folder with a refusal, not a write', async () => {
    expect(await writeWorktreeFile(worktree, 'src/sub', Buffer.from('x'), 0o644)).toEqual({
      ok: false,
      error: 'src/sub is now a folder; restore it by hand.',
    });
  });
});

describe.skipIf(!symlinks)('symlinks swapped in after the check', () => {
  it('refuses a swap between resolveWorktreeTarget and the write, creating nothing outside', async () => {
    const checked = await resolveWorktreeTarget(worktree, 'src/new/deep.ts');
    expect(checked.ok).toBe(true);
    swap('src', outside);
    const before = tree(outside);
    expect(await writeWorktreeFile(worktree, 'src/new/deep.ts', Buffer.from('x'), 0o644)).toEqual({
      ok: false,
      error: "src/new/deep.ts is outside this session's worktree.",
    });
    expect(tree(outside)).toEqual(before);

    swap('src', path.join(worktree, '.git'));
    expect(await writeWorktreeFile(worktree, 'src/sub/file.ts', Buffer.from('x'), 0o644)).toEqual({
      ok: false,
      error: 'src/sub/file.ts leads into git metadata.',
    });
    expect(fs.readFileSync(path.join(worktree, '.git/sub/file.ts'), 'utf8')).toBe('git metadata\n');
  });

  for (const [label, to] of [
    ['out of the worktree', () => outside],
    ['into .git', () => path.join(worktree, '.git')],
    ['to another folder in the worktree', () => path.join(worktree, 'other')],
  ] as const) {
    it(`writes into the checked folder when a parent becomes a link ${label} right before the write`, async () => {
      fs.mkdirSync(path.join(worktree, 'other', 'sub'), { recursive: true });
      fs.writeFileSync(path.join(worktree, 'other', 'sub', 'file.ts'), 'other\n');
      const watched = [outside, path.join(worktree, '.git'), path.join(worktree, 'other')];
      const before = watched.map(tree);
      const result = await writeWorktreeFile(worktree, 'src/sub/file.ts', Buffer.from('x'), 0o644, {
        beforeMutation: () => moveAside('src', to()),
      });
      expect(result).toEqual({ ok: true });
      expect(watched.map(tree)).toEqual(before);
      // The write stayed in the folder that was checked, wherever it was renamed to.
      expect(fs.readFileSync(path.join(worktree, 'src-moved/sub/file.ts'), 'utf8')).toBe('x');
    });
  }

  it('refuses when the checked folder is moved out of the worktree right before the write', async () => {
    const before = tree(path.join(outside, 'sub'));
    const result = await writeWorktreeFile(worktree, 'src/sub/file.ts', Buffer.from('x'), 0o644, {
      beforeMutation: () => fs.renameSync(path.join(worktree, 'src'), path.join(outside, 'taken')),
    });
    expect(result).toEqual({
      ok: false,
      error: "src/sub/file.ts is outside this session's worktree.",
    });
    expect(tree(path.join(outside, 'sub'))).toEqual(before);
    expect(tree(path.join(outside, 'taken'))).toEqual({ 'sub/': '', 'sub/file.ts': 'agent\n' });
  });

  it('replaces a final name that became a link to an outside file instead of writing through', async () => {
    const target = path.join(worktree, 'src/sub/file.ts');
    const result = await writeWorktreeFile(
      worktree,
      'src/sub/file.ts',
      Buffer.from('mine\n'),
      0o644,
      {
        beforeMutation: () => {
          fs.rmSync(target);
          fs.symlinkSync(path.join(outside, 'sub', 'file.ts'), target);
        },
      },
    );
    expect(result).toEqual({ ok: true });
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('mine\n');
    expect(fs.readFileSync(path.join(outside, 'sub', 'file.ts'), 'utf8')).toBe('outside\n');
  });

  it('does not write through a hard link to an outside file', async () => {
    const target = path.join(worktree, 'src/sub/file.ts');
    fs.rmSync(target);
    fs.linkSync(path.join(outside, 'sub', 'file.ts'), target);
    expect(
      await writeWorktreeFile(worktree, 'src/sub/file.ts', Buffer.from('mine\n'), 0o644),
    ).toEqual({ ok: true });
    expect(fs.readFileSync(target, 'utf8')).toBe('mine\n');
    expect(fs.readFileSync(path.join(outside, 'sub', 'file.ts'), 'utf8')).toBe('outside\n');
  });

  it('still follows a symlinked folder that stays inside the worktree', async () => {
    fs.symlinkSync(path.join(worktree, 'src'), path.join(worktree, 'alias'), 'dir');
    expect(
      await writeWorktreeFile(worktree, 'alias/sub/file.ts', Buffer.from('via\n'), 0o644),
    ).toEqual({ ok: true });
    expect(fs.readFileSync(path.join(worktree, 'src/sub/file.ts'), 'utf8')).toBe('via\n');
  });
});

describe('removeWorktreeFile', () => {
  it('deletes a file and treats a missing one or a missing folder as done', async () => {
    expect(await removeWorktreeFile(worktree, 'src/sub/file.ts')).toEqual({ ok: true });
    expect(fs.existsSync(path.join(worktree, 'src/sub/file.ts'))).toBe(false);
    expect(await removeWorktreeFile(worktree, 'src/sub/file.ts')).toEqual({ ok: true });
    expect(await removeWorktreeFile(worktree, 'src/gone/x.ts')).toEqual({ ok: true });
    expect(fs.existsSync(path.join(worktree, 'src/gone'))).toBe(false);
  });

  it('never removes a folder', async () => {
    expect(await removeWorktreeFile(worktree, 'src/sub')).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(worktree, 'src/sub/file.ts'))).toBe(true);
  });

  it.skipIf(!symlinks)(
    'never deletes outside when a parent is swapped for a link out',
    async () => {
      const before = tree(outside);
      // Swapped right before the unlink: the checked folder loses the file, outside keeps its own.
      expect(
        await removeWorktreeFile(worktree, 'src/sub/file.ts', {
          beforeMutation: () => moveAside('src', outside),
        }),
      ).toEqual({ ok: true });
      expect(tree(outside)).toEqual(before);
      expect(fs.existsSync(path.join(worktree, 'src-moved/sub/file.ts'))).toBe(false);

      // Swapped before the call, the walk itself refuses.
      expect(await removeWorktreeFile(worktree, 'src/sub/file.ts')).toEqual({
        ok: false,
        error: "src/sub/file.ts is outside this session's worktree.",
      });
      expect(tree(outside)).toEqual(before);
    },
  );

  it.skipIf(!symlinks)('removes a link at the final name, not the file it points to', async () => {
    const target = path.join(worktree, 'src/sub/file.ts');
    fs.rmSync(target);
    fs.symlinkSync(path.join(outside, 'sub', 'file.ts'), target);
    expect(await removeWorktreeFile(worktree, 'src/sub/file.ts')).toEqual({ ok: true });
    expect(fs.existsSync(path.join(outside, 'sub', 'file.ts'))).toBe(true);
  });
});
