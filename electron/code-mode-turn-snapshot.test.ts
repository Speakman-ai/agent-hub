import { execFileSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import {
  deleteTurnSnapshot,
  initRepository,
  isGitRepository,
  KEEP_TURNS,
  listTurns,
  MAX_TURN_FILE_BYTES,
  parseNameStatus,
  parseNumstat,
  readTurn,
  readTurnFile,
  recordTurnEnd,
  recordTurnStart,
  restoreTurnFile,
  snapshotHead,
  TURN_REF_ROOT,
} from './code-mode-turn-snapshot.js';
import { resolveWorktreeTarget } from './code-mode-worktree-path.js';

// Test setup switches branches; the session git guard only applies to agent sessions.
const ENV = { ...process.env, AGENT_HUB_SESSION_ID: '', AGENT_HUB_PROTECT_SESSION_BRANCH: '' };

let repo: string;

function sh(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }).trim();
}

function write(rel: string, text: string | Buffer): void {
  const file = path.join(repo, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const read = (rel: string) => readFileSync(path.join(repo, rel), 'utf8');

beforeEach(() => {
  repo = mkdtempSync(path.join(os.tmpdir(), 'turn-snapshot-'));
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 'dev@example.com');
  sh('config', 'user.name', 'Dev');
  write('.gitignore', 'build/\n');
  write('src/keep.ts', 'keep\n');
  write('src/edit.ts', 'one\ntwo\n');
  write('src/gone.ts', 'bye\n');
  write('src/move-me.ts', 'a fairly long line so rename detection has content to match\n');
  sh('add', '.');
  sh('commit', '-qm', 'init');
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('turn snapshots', () => {
  it('lists modified, added untracked, deleted and renamed files, leaving ignored ones out', async () => {
    write('src/staged.ts', 'staged before the turn\n');
    sh('add', 'src/staged.ts');
    await recordTurnStart(repo, 's1', 't1');

    write('src/edit.ts', 'one\nTWO\nthree\n');
    write('src/new.ts', 'new\n');
    rmSync(path.join(repo, 'src/gone.ts'));
    execFileSync('mv', [path.join(repo, 'src/move-me.ts'), path.join(repo, 'src/moved.ts')]);
    write('build/out.js', 'ignored\n');
    expect(await recordTurnEnd(repo, 's1', 't1')).toBe(true);

    const turn = await readTurn(repo, 's1', 't1');
    expect(turn?.files).toEqual([
      { path: 'src/edit.ts', status: 'modified', additions: 2, deletions: 1 },
      { path: 'src/gone.ts', status: 'deleted', additions: 0, deletions: 1 },
      {
        path: 'src/moved.ts',
        oldPath: 'src/move-me.ts',
        status: 'renamed',
        additions: 0,
        deletions: 0,
      },
      { path: 'src/new.ts', status: 'added', additions: 1, deletions: 0 },
    ]);
    expect(turn?.truncated).toBe(false);
  });

  it("never touches the user's index, HEAD, branch, stash or working tree", async () => {
    write('src/keep.ts', 'stashed\n');
    sh('stash', 'push', '-q');
    write('src/edit.ts', 'changed\n');
    sh('add', 'src/edit.ts');
    write('untracked.txt', 'u\n');
    const before = {
      status: sh('status', '--porcelain=v1'),
      head: sh('rev-parse', 'HEAD'),
      branch: sh('symbolic-ref', 'HEAD'),
      stash: sh('stash', 'list'),
      index: readFileSync(path.join(repo, '.git', 'index')),
    };
    await recordTurnStart(repo, 's1', 't1');
    write('src/new.ts', 'x\n');
    await recordTurnEnd(repo, 's1', 't1');
    rmSync(path.join(repo, 'src/new.ts'));
    expect(sh('status', '--porcelain=v1')).toBe(before.status);
    expect(sh('rev-parse', 'HEAD')).toBe(before.head);
    expect(sh('symbolic-ref', 'HEAD')).toBe(before.branch);
    expect(sh('stash', 'list')).toBe(before.stash);
    expect(readFileSync(path.join(repo, '.git', 'index')).equals(before.index)).toBe(true);
    expect(before.stash).toMatch(/stash@\{0\}/);
    expect(read('src/edit.ts')).toBe('changed\n');
    // Kept under per-worktree refs, not branches or tags.
    expect(sh('for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags')).toBe(
      'refs/heads/main',
    );
    expect(sh('for-each-ref', '--format=%(refname)', TURN_REF_ROOT)).toBe(
      [`${TURN_REF_ROOT}/s1/t1/end`, `${TURN_REF_ROOT}/s1/t1/start`].join('\n'),
    );
  });

  it('reports a branch switch during the turn as a move, with no files', async () => {
    sh('checkout', '-q', '-b', 'other');
    write('src/edit.ts', 'on other\n');
    write('src/only-other.ts', 'other\n');
    sh('add', '.');
    sh('commit', '-qm', 'other');
    sh('checkout', '-q', 'main');
    const mainSha = sh('rev-parse', 'HEAD');
    const otherSha = sh('rev-parse', 'other');

    await recordTurnStart(repo, 's1', 't1');
    sh('checkout', '-q', 'other');
    // The agent's own edit after the switch is not listed either: its turn-start
    // content is main's, so neither a diff nor a discard against it would be right.
    write('src/keep.ts', 'agent edit\n');
    expect(await recordTurnEnd(repo, 's1', 't1')).toBe(true);

    const turn = await readTurn(repo, 's1', 't1');
    expect(turn?.files).toEqual([]);
    expect(turn?.truncated).toBe(false);
    expect(turn?.headMove).toEqual({
      from: { sha: mainSha, branch: 'main' },
      to: { sha: otherSha, branch: 'other' },
    });
    expect((await listTurns(repo, 's1'))[0]?.headMove).toEqual(turn?.headMove);
  });

  it('reports a reset to a commit that does not descend from the start as a move', async () => {
    const start = sh('rev-parse', 'HEAD');
    write('src/edit.ts', 'next\n');
    sh('commit', '-qam', 'next');
    const next = sh('rev-parse', 'HEAD');
    sh('reset', '-q', '--hard', start);
    sh('checkout', '-q', '-b', 'side');
    write('src/keep.ts', 'side\n');
    sh('commit', '-qam', 'side');
    sh('checkout', '-q', 'main');
    sh('reset', '-q', '--hard', next);

    await recordTurnStart(repo, 's1', 't1');
    sh('reset', '-q', '--hard', 'side');
    await recordTurnEnd(repo, 's1', 't1');

    const turn = await readTurn(repo, 's1', 't1');
    expect(turn?.files).toEqual([]);
    expect(turn?.headMove?.from).toEqual({ sha: next, branch: 'main' });
    expect(turn?.headMove?.to).toEqual({ sha: sh('rev-parse', 'side'), branch: 'main' });
  });

  it('still lists files when the agent commits on top of its branch', async () => {
    await recordTurnStart(repo, 's1', 't1');
    write('src/edit.ts', 'committed\n');
    sh('commit', '-qam', 'agent commit');
    write('src/new.ts', 'uncommitted\n');
    await recordTurnEnd(repo, 's1', 't1');

    const turn = await readTurn(repo, 's1', 't1');
    expect(turn?.headMove).toBeUndefined();
    expect(turn?.files.map((f) => f.path)).toEqual(['src/edit.ts', 'src/new.ts']);
  });

  it('names a switch to another branch at the same commit and keeps its edits listed', async () => {
    const sha = sh('rev-parse', 'HEAD');
    await recordTurnStart(repo, 's1', 't1');
    sh('checkout', '-q', '-b', 'feature');
    write('src/new.ts', 'x\n');
    await recordTurnEnd(repo, 's1', 't1');
    const turn = await readTurn(repo, 's1', 't1');
    expect(turn?.headMove).toEqual({
      from: { sha, branch: 'main' },
      to: { sha, branch: 'feature' },
    });
    expect(turn?.files.map((f) => f.path)).toEqual(['src/new.ts']);
  });

  it('reports a switch from an unborn branch to a populated one as a move', async () => {
    sh('checkout', '-q', '--orphan', 'empty');
    sh('rm', '-rq', '--cached', '.');
    for (const f of ['.gitignore', 'src'])
      rmSync(path.join(repo, f), { recursive: true, force: true });
    await recordTurnStart(repo, 's1', 't1');
    sh('checkout', '-q', 'main');
    await recordTurnEnd(repo, 's1', 't1');
    const turn = await readTurn(repo, 's1', 't1');
    expect(turn?.files).toEqual([]);
    expect(turn?.headMove).toEqual({
      from: { sha: null, branch: 'empty' },
      to: { sha: sh('rev-parse', 'main'), branch: 'main' },
    });
  });

  it("lists the first commit on an unborn branch as the turn's work", async () => {
    sh('checkout', '-q', '--orphan', 'fresh');
    sh('rm', '-rq', '--cached', '.');
    for (const f of ['.gitignore', 'src'])
      rmSync(path.join(repo, f), { recursive: true, force: true });
    await recordTurnStart(repo, 's1', 't1');
    write('first.ts', 'first\n');
    sh('add', '.');
    sh('commit', '-qm', 'first');
    await recordTurnEnd(repo, 's1', 't1');
    const turn = await readTurn(repo, 's1', 't1');
    expect(turn?.headMove).toBeUndefined();
    expect(turn?.files.map((f) => f.path)).toEqual(['first.ts']);
  });

  it('records a detached HEAD without a branch', async () => {
    const first = sh('rev-parse', 'HEAD');
    write('src/edit.ts', 'next\n');
    sh('commit', '-qam', 'next');
    await recordTurnStart(repo, 's1', 't1');
    sh('checkout', '-q', '--detach', first);
    await recordTurnEnd(repo, 's1', 't1');
    const turn = await readTurn(repo, 's1', 't1');
    expect(turn?.headMove?.to).toEqual({ sha: first, branch: null });
  });

  it('lists files for turns recorded before HEAD was kept in the snapshot', () => {
    expect(snapshotHead('Agent Hub turn t1 start at=1700000000000')).toBeNull();
    expect(
      snapshotHead(`Agent Hub turn t1 end head=${'a'.repeat(40)} ref=refs/heads/x=y at=1`),
    ).toEqual({ sha: 'a'.repeat(40), branch: 'x=y' });
    expect(snapshotHead('Agent Hub turn t1 end head=- ref=- at=1')).toEqual({
      sha: null,
      branch: null,
    });
  });

  it('sees an edit of the same size made in the second the file was indexed', async () => {
    const second = Math.floor(Date.now() / 1000) - 10;
    const file = path.join(repo, 'src/edit.ts');
    // The change time cannot be set, and would give the edit away.
    sh('config', 'core.trustctime', 'false');
    utimesSync(file, second, second);
    sh('update-index', '--refresh');
    utimesSync(path.join(repo, '.git', 'index'), second, second);
    await recordTurnStart(repo, 's1', 't1');
    write('src/edit.ts', 'changed\n');
    utimesSync(file, second, second);
    await recordTurnEnd(repo, 's1', 't1');
    expect((await readTurn(repo, 's1', 't1'))?.files.map((f) => f.path)).toEqual(['src/edit.ts']);
  });

  it('reports paths relative to a folder that is a subfolder of the repository', async () => {
    const sub = path.join(repo, 'src');
    await recordTurnStart(sub, 's1', 't1');
    write('src/edit.ts', 'changed\n');
    write('outside.txt', 'not in the folder\n');
    await recordTurnEnd(sub, 's1', 't1');
    expect((await readTurn(sub, 's1', 't1'))?.files.map((f) => f.path)).toEqual(['edit.ts']);
    expect(await readTurnFile(sub, 's1', 't1', 'edit.ts')).toEqual({
      kind: 'text',
      text: 'one\ntwo\n',
    });
    await restoreTurnFile(sub, 's1', 't1', 'edit.ts', 'edit.ts', false);
    expect(read('src/edit.ts')).toBe('one\ntwo\n');
  });

  it('reads and restores a file whose name holds a tab', async () => {
    write('src/a\tb.txt', 'before\n');
    sh('add', '.');
    sh('commit', '-qm', 'tab');
    await recordTurnStart(repo, 's1', 'tab1');
    write('src/a\tb.txt', 'after\nmore\n');
    await recordTurnEnd(repo, 's1', 'tab1');

    expect((await readTurn(repo, 's1', 'tab1'))?.files).toEqual([
      { path: 'src/a\tb.txt', status: 'modified', additions: 2, deletions: 1 },
    ]);
    expect(await readTurnFile(repo, 's1', 'tab1', 'src/a\tb.txt')).toEqual({
      kind: 'text',
      text: 'before\n',
    });
    await restoreTurnFile(repo, 's1', 'tab1', 'src/a\tb.txt', 'src/a\tb.txt', false);
    expect(read('src/a\tb.txt')).toBe('before\n');
  });

  it('reports no end for a turn that never started', async () => {
    expect(await recordTurnEnd(repo, 's1', 'nope')).toBe(false);
    expect(await readTurn(repo, 's1', 'nope')).toBeNull();
  });

  it('keeps the newest turns per session and prunes older refs', async () => {
    for (let i = 0; i < KEEP_TURNS + 2; i++) {
      await recordTurnStart(repo, 's1', `t${i}`);
      write('src/edit.ts', `turn ${i}\n`);
      await recordTurnEnd(repo, 's1', `t${i}`);
    }
    await recordTurnStart(repo, 's2', 'other-session');
    const turns = await listTurns(repo, 's1');
    expect(turns.map((t) => t.turnId)).toEqual(
      Array.from({ length: KEEP_TURNS }, (_, i) => `t${KEEP_TURNS + 1 - i}`),
    );
    expect(sh('for-each-ref', '--format=%(refname)', `${TURN_REF_ROOT}/s1/t0/`)).toBe('');
    expect(sh('for-each-ref', '--format=%(refname)', `${TURN_REF_ROOT}/s2/`)).toContain(
      'other-session/start',
    );
  });

  it('refuses ids that are not safe ref names', async () => {
    await expect(recordTurnStart(repo, 's1', '../evil')).rejects.toThrow(/Invalid/);
    await expect(recordTurnStart(repo, 'a b', 't1')).rejects.toThrow(/Invalid/);
  });
});

describe('turn-start content', () => {
  beforeEach(async () => {
    write('bin.dat', Buffer.from([0, 1, 2, 3]));
    write('big.txt', 'x'.repeat(MAX_TURN_FILE_BYTES + 1));
    await recordTurnStart(repo, 's1', 't1');
  });

  it('serves text, and says when a file was absent, binary or too large', async () => {
    expect(await readTurnFile(repo, 's1', 't1', 'src/edit.ts')).toEqual({
      kind: 'text',
      text: 'one\ntwo\n',
    });
    expect(await readTurnFile(repo, 's1', 't1', 'src/new.ts')).toEqual({ kind: 'absent' });
    expect(await readTurnFile(repo, 's1', 't1', 'bin.dat')).toEqual({ kind: 'binary' });
    expect(await readTurnFile(repo, 's1', 't1', 'big.txt')).toEqual({
      kind: 'tooLarge',
      bytes: MAX_TURN_FILE_BYTES + 1,
    });
    expect(await readTurnFile(repo, 's1', 'missing', 'src/edit.ts')).toBeNull();
  });

  it('serves the file as the turn left it from the end snapshot', async () => {
    expect(await readTurnFile(repo, 's1', 't1', 'src/edit.ts', 'end')).toBeNull();
    write('src/edit.ts', 'agent edit\n');
    await recordTurnEnd(repo, 's1', 't1');
    write('src/edit.ts', 'later edit\n');
    expect(await readTurnFile(repo, 's1', 't1', 'src/edit.ts', 'end')).toEqual({
      kind: 'text',
      text: 'agent edit\n',
    });
    expect(await readTurnFile(repo, 's1', 't1', 'src/edit.ts')).toEqual({
      kind: 'text',
      text: 'one\ntwo\n',
    });
  });

  it('restores modified and deleted files and deletes added ones', async () => {
    write('src/edit.ts', 'agent edit\n');
    rmSync(path.join(repo, 'src/gone.ts'));
    write('src/new/deep.ts', 'new\n');
    for (const rel of ['src/edit.ts', 'src/gone.ts', 'src/new/deep.ts']) {
      expect(await restoreTurnFile(repo, 's1', 't1', rel, rel, rel === 'src/new/deep.ts')).toEqual({
        ok: true,
      });
    }
    expect(read('src/edit.ts')).toBe('one\ntwo\n');
    expect(read('src/gone.ts')).toBe('bye\n');
    expect(existsSync(path.join(repo, 'src/new/deep.ts'))).toBe(false);
  });

  it('leaves a file alone when its start entry is missing and the turn did not create it', async () => {
    write('src/unknown.ts', 'keep me\n');
    expect(
      await restoreTurnFile(repo, 's1', 't1', 'src/unknown.ts', 'src/unknown.ts', false),
    ).toEqual({
      ok: false,
      error: 'Could not find the pre-turn content of src/unknown.ts, so it was left as it is.',
    });
    expect(read('src/unknown.ts')).toBe('keep me\n');
  });

  it('keeps the executable bit from the start of the turn', async () => {
    write('run.sh', '#!/bin/sh\n');
    execFileSync('chmod', ['755', path.join(repo, 'run.sh')]);
    await recordTurnStart(repo, 's1', 't2');
    rmSync(path.join(repo, 'run.sh'));
    await restoreTurnFile(repo, 's1', 't2', 'run.sh', 'run.sh', false);
    expect(statSync(path.join(repo, 'run.sh')).mode & 0o111).not.toBe(0);
  });

  it('refuses a restore after a folder is swapped for a link out of the worktree', async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'turn-outside-'));
    try {
      writeFileSync(path.join(outside, 'edit.ts'), 'outside\n');
      write('src/edit.ts', 'agent edit\n');
      const checked = await resolveWorktreeTarget(repo, 'src/edit.ts');
      expect(checked.ok).toBe(true);
      try {
        rmSync(path.join(repo, 'src'), { recursive: true });
        symlinkSync(outside, path.join(repo, 'src'), 'dir');
      } catch {
        return; // Symlinks are not permitted here.
      }
      // The write (a modified file) and the delete (a file the turn added).
      for (const [relPath, created] of [
        ['src/edit.ts', false],
        ['src/new.ts', true],
      ] as const) {
        expect(await restoreTurnFile(repo, 's1', 't1', relPath, 'src/edit.ts', created)).toEqual({
          ok: false,
          error: "src/edit.ts is outside this session's worktree.",
        });
      }
      expect(readFileSync(path.join(outside, 'edit.ts'), 'utf8')).toBe('outside\n');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('filtered files', () => {
  it('restores CRLF files and smudge-filtered files as they were on disk', async () => {
    // A stand-in for Git LFS: the blob holds a pointer, the working tree the real content.
    sh('config', 'filter.fake-lfs.clean', 'sed s/^/pointer:/');
    sh('config', 'filter.fake-lfs.smudge', 'sed s/^pointer://');
    write('.gitattributes', '*.crlf text eol=crlf\n*.big filter=fake-lfs\n');
    write('src/win.crlf', 'one\r\ntwo\r\n');
    write('src/sub/asset.big', 'real bytes\n');
    await recordTurnStart(repo, 's1', 'f1');
    write('src/win.crlf', 'changed\r\n');
    write('src/sub/asset.big', 'agent bytes\n');
    await recordTurnEnd(repo, 's1', 'f1');

    for (const rel of ['src/win.crlf', 'src/sub/asset.big']) {
      await restoreTurnFile(repo, 's1', 'f1', rel, rel, false);
    }
    expect(read('src/win.crlf')).toBe('one\r\ntwo\r\n');
    expect(read('src/sub/asset.big')).toBe('real bytes\n');
    expect(await readTurnFile(repo, 's1', 'f1', 'src/sub/asset.big')).toEqual({
      kind: 'text',
      text: 'real bytes\n',
    });

    // From a folder below the repository root the same bytes come back.
    const sub = path.join(repo, 'src');
    expect(await readTurnFile(sub, 's1', 'f1', 'win.crlf')).toEqual({
      kind: 'text',
      text: 'one\r\ntwo\r\n',
    });
  });
});

describe("flags in the user's index", () => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    it(`sees and restores edits to a file marked ${flag}`, async () => {
      sh('update-index', flag, 'src/edit.ts');
      // The file already differs from its indexed blob before the turn.
      write('src/edit.ts', 'pre-turn bytes\n');
      const userIndex = readFileSync(path.join(repo, '.git', 'index'));
      await recordTurnStart(repo, 's1', 'a1');
      write('src/edit.ts', 'agent edit\n');
      await recordTurnEnd(repo, 's1', 'a1');

      expect((await readTurn(repo, 's1', 'a1'))?.files.map((f) => f.path)).toEqual(['src/edit.ts']);
      expect(await readTurnFile(repo, 's1', 'a1', 'src/edit.ts')).toEqual({
        kind: 'text',
        text: 'pre-turn bytes\n',
      });
      await restoreTurnFile(repo, 's1', 'a1', 'src/edit.ts', 'src/edit.ts', false);
      expect(read('src/edit.ts')).toBe('pre-turn bytes\n');
      // The user's index, flag included, is untouched.
      expect(readFileSync(path.join(repo, '.git', 'index')).equals(userIndex)).toBe(true);
    });
  }

  it('checks stat even when core.ignoreStat is on', async () => {
    sh('config', 'core.ignoreStat', 'true');
    await recordTurnStart(repo, 's1', 'a2');
    write('src/edit.ts', 'agent edit\n');
    await recordTurnEnd(repo, 's1', 'a2');
    expect((await readTurn(repo, 's1', 'a2'))?.files.map((f) => f.path)).toEqual(['src/edit.ts']);
  });
});

describe('turns that change .gitattributes', () => {
  beforeEach(() => {
    sh('config', 'filter.fake-lfs.clean', 'sed s/^/pointer:/');
    sh('config', 'filter.fake-lfs.smudge', 'sed s/^pointer://');
  });

  it('restores the pre-turn bytes after the turn drops the filter and eol rules', async () => {
    write('.gitattributes', '*.crlf text eol=crlf\n*.big filter=fake-lfs\n');
    write('win.crlf', 'one\r\ntwo\r\n');
    write('asset.big', 'real bytes\n');
    sh('add', '.');
    sh('commit', '-qm', 'attrs');
    await recordTurnStart(repo, 's1', 'g1');
    write('.gitattributes', '');
    write('win.crlf', 'agent\n');
    write('asset.big', 'agent bytes\n');
    await recordTurnEnd(repo, 's1', 'g1');

    expect(await readTurnFile(repo, 's1', 'g1', 'asset.big')).toEqual({
      kind: 'text',
      text: 'real bytes\n',
    });
    for (const rel of ['win.crlf', 'asset.big']) {
      await restoreTurnFile(repo, 's1', 'g1', rel, rel, false);
    }
    expect(read('win.crlf')).toBe('one\r\ntwo\r\n');
    expect(read('asset.big')).toBe('real bytes\n');
  });

  it('restores the pre-turn bytes after the turn adds a filter and eol rule', async () => {
    write('plain.big', 'plain bytes\n');
    write('lf.crlf', 'a\nb\n');
    await recordTurnStart(repo, 's1', 'g2');
    write('.gitattributes', '*.crlf text eol=crlf\n*.big filter=fake-lfs\n');
    write('plain.big', 'agent\n');
    write('lf.crlf', 'agent\r\n');
    await recordTurnEnd(repo, 's1', 'g2');

    for (const rel of ['plain.big', 'lf.crlf']) {
      await restoreTurnFile(repo, 's1', 'g2', rel, rel, false);
    }
    expect(read('plain.big')).toBe('plain bytes\n');
    expect(read('lf.crlf')).toBe('a\nb\n');
  });

  it('restores a converted file whose name holds a newline byte for byte', async () => {
    write('.gitattributes', '*.crlf text eol=crlf\n*.big filter=fake-lfs\n');
    write('odd\nname.crlf', 'one\r\ntwo\r\n');
    write('odd\nasset.big', 'real bytes\n');
    write('plain.crlf', 'x\r\n');
    await recordTurnStart(repo, 's1', 'nl');
    write('odd\nname.crlf', 'agent\r\n');
    write('odd\nasset.big', 'agent bytes\n');
    await recordTurnEnd(repo, 's1', 'nl');

    for (const rel of ['odd\nname.crlf', 'odd\nasset.big']) {
      await restoreTurnFile(repo, 's1', 'nl', rel, rel, false);
    }
    expect(
      readFileSync(path.join(repo, 'odd\nname.crlf')).equals(Buffer.from('one\r\ntwo\r\n')),
    ).toBe(true);
    expect(read('odd\nasset.big')).toBe('real bytes\n');
  });

  it('keeps raw bytes for every file under core.autocrlf', async () => {
    sh('config', 'core.autocrlf', 'true');
    write('dos.txt', 'x\r\ny\r\n');
    await recordTurnStart(repo, 's1', 'g3');
    sh('config', 'core.autocrlf', 'false');
    write('dos.txt', 'agent\n');
    await restoreTurnFile(repo, 's1', 'g3', 'dos.txt', 'dos.txt', false);
    expect(read('dos.txt')).toBe('x\r\ny\r\n');
  });
});

describe('folders without git', () => {
  it('tells a plain folder from a repository, and initializes one', async () => {
    const plain = mkdtempSync(path.join(os.tmpdir(), 'turn-plain-'));
    try {
      expect(await isGitRepository(repo)).toBe(true);
      expect(await isGitRepository(plain)).toBe(false);
      await initRepository(plain);
      expect(await isGitRepository(plain)).toBe(true);
      expect(existsSync(path.join(plain, '.git'))).toBe(true);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('cancelled snapshots', () => {
  it('writes no ref once aborted, and deleting a start forgets the turn', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      recordTurnStart(repo, 's1', 't1', { signal: controller.signal }),
    ).rejects.toThrow();
    expect(sh('for-each-ref', TURN_REF_ROOT)).toBe('');

    await recordTurnStart(repo, 's1', 't2');
    await recordTurnEnd(repo, 's1', 't2');
    await deleteTurnSnapshot(repo, 's1', 't2', 'start');
    expect(sh('for-each-ref', TURN_REF_ROOT)).toBe('');
    expect(await recordTurnEnd(repo, 's1', 't2')).toBe(false);
  });
});

describe('diff output parsing', () => {
  it('reads renames from name-status and numstat', () => {
    expect(parseNameStatus('M\0a.ts\0R087\0old.ts\0new.ts\0A\0b.ts\0')).toEqual([
      { path: 'a.ts', status: 'modified' },
      { path: 'new.ts', oldPath: 'old.ts', status: 'renamed' },
      { path: 'b.ts', status: 'added' },
    ]);
    const counts = parseNumstat('1\t2\ta.ts\0' + '0\t0\t\0old.ts\0new.ts\0' + '-\t-\tbin\0');
    expect(counts.get('a.ts')).toEqual({ additions: 1, deletions: 2 });
    expect(counts.get('new.ts')).toEqual({ additions: 0, deletions: 0 });
    expect(counts.get('bin')).toEqual({ additions: null, deletions: null });
    expect(parseNumstat('3\t1\tdir/a\tb.txt\0').get('dir/a\tb.txt')).toEqual({
      additions: 3,
      deletions: 1,
    });
  });
});
