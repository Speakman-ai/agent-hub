/** Trial merges and the queue's pair check, on separate shallow clones as sessions have them. */
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { branchChangedPaths, inspectBaseDrift } from './base-drift.js';
import { landingsCollide, type LandingChange } from './landing-collision.js';
import { trialMerge } from './trial-merge.js';

const HAZARDS = ['**/migrations/**'];
const LIST = 'docs/list.yaml';
const rows = (over: Record<number, string> = {}): string =>
  Array.from({ length: 60 }, (_, i) => `${over[i] ?? `line ${i}`}\n`).join('');
const list = (...ids: string[]): string => ids.map((id) => `- id: ${id}\n`).join('');

let root: string;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();

function commit(dir: string, files: Record<string, string>): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'change');
  return git(dir, 'rev-parse', 'HEAD');
}

/** A commit on main. */
function mainGains(files: Record<string, string>): string {
  const seed = path.join(root, 'seed');
  const sha = commit(seed, files);
  git(path.join(root, 'origin.git'), 'fetch', '-q', seed, 'HEAD:main');
  return sha;
}

/** A session's own depth-1 clone of main with one commit on top. */
async function session(id: string, files: Record<string, string>): Promise<LandingChange> {
  const worktreePath = path.join(root, id);
  git(root, 'clone', '-q', '--depth', '1', `file://${root}/origin.git`, id);
  expect(git(worktreePath, 'rev-parse', '--is-shallow-repository')).toBe('true');
  const baseSha = git(worktreePath, 'rev-parse', 'HEAD');
  const headSha = commit(worktreePath, files);
  const paths = await branchChangedPaths({ worktreePath, baseSha, headSha });
  return { worktreePath, baseSha, headSha, paths: paths ?? [] };
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'collision-'));
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'clone', '-q', 'origin.git', 'seed');
  mainGains({ 'app/x.ts': rows() });
  mainGains({ [LIST]: list('one', 'two') });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const collide = (a: LandingChange, b: LandingChange, additivePaths: string[] = []) =>
  landingsCollide(a, b, { hazardPaths: HAZARDS, additivePaths, onWarn: warn });
const warn = vi.fn();
beforeEach(() => warn.mockReset());
/** The last check was answered by a merge, not by the fallback. */
const decided = () => expect(warn).not.toHaveBeenCalled();

describe('landingsCollide', () => {
  it('lets changes share a folder or a file as long as they merge', async () => {
    const a = await session('a', { 'app/x.ts': rows({ 5: 'a' }), 'app/a.ts': 'a\n' });
    const b = await session('b', { 'app/x.ts': rows({ 50: 'b' }), 'app/b.ts': 'b\n' });
    expect(await collide(a, b)).toBe(false);
    decided();
  });

  it('stops changes to the same lines', async () => {
    const a = await session('a', { 'app/x.ts': rows({ 5: 'a' }) });
    const b = await session('b', { 'app/x.ts': rows({ 5: 'b' }) });
    expect(await collide(a, b)).toBe(true);
    decided();
  });

  it('stops different files in one migrations folder, which git would merge', async () => {
    const a = await session('a', { 'app/migrations/0002_a.py': 'a\n' });
    const b = await session('b', { 'app/migrations/0002_b.py': 'b\n' });
    const sides = { base: a.baseSha, ours: a.headSha, theirs: b.headSha };
    const repos = { repoPath: b.worktreePath, otherRepos: [a.worktreePath] };
    expect((await trialMerge({ ...repos, ...sides })).kind).toBe('clean');
    expect(await collide(a, b)).toBe(true);
  });

  it('lets registry entries through only where the repo opted in', async () => {
    const a = await session('a', { [LIST]: list('one', 'two', 'a') });
    const b = await session('b', { [LIST]: list('one', 'two', 'b') });
    expect(await collide(a, b)).toBe(true);
    expect(await collide(a, b, [LIST])).toBe(false);
    const other = await session('c', { [LIST]: list('one', 'two', 'a', 'c') });
    // `a` added twice: the merge would not validate.
    expect(await collide(a, other, [LIST])).toBe(true);
    decided();
  });

  describe('conflicts the rebase resolves by itself', () => {
    const imports = (...names: string[]): string =>
      [...names.map((n) => `import { ${n} } from './${n}';`), '', 'run();', ''].join('\n');
    const pair = async (file: string, base: string, ours: string, theirs: string) => {
      mainGains({ [file]: base });
      return [await session('a', { [file]: ours }), await session('b', { [file]: theirs })];
    };

    it.each([
      ['imports added at one spot', 'app/i.ts', imports('m'), imports('m', 'x'), imports('m', 'y')],
      ['indentation', 'app/i.ts', 'if (a)\nb();\n', 'if (a)\n  b();\n', 'if (a)\n\tb();\n'],
      ['a lockfile', 'package-lock.json', '{ "v": 1 }\n', '{ "v": 2 }\n', '{ "v": 3 }\n'],
    ])('do not make a run wait: %s', async (_name, file, base, ours, theirs) => {
      const [a, b] = await pair(file, base, ours, theirs);
      const repos = { repoPath: b.worktreePath, otherRepos: [a.worktreePath] };
      const sides = { base: a.baseSha, ours: a.headSha, theirs: b.headSha };
      expect(await trialMerge({ ...repos, ...sides })).toMatchObject({
        kind: 'mechanical',
        files: [file],
      });
      expect(await collide(a, b)).toBe(false);
      decided();
    });

    it('still wait when an import has side effects, or other code conflicts too', async () => {
      const effect = (name: string) => `import './${name}';\n${imports('m')}`;
      const [a, b] = await pair('app/i.ts', imports('m'), effect('x'), effect('y'));
      expect(await collide(a, b)).toBe(true);
      const files = (n: string) => ({
        'app/i.ts': imports('m', n),
        'app/x.ts': rows({ 5: n }),
      });
      const c = await session('c', files('x'));
      const d = await session('d', files('y'));
      expect(await collide(c, d)).toBe(true);
      decided();
    });

    it('wait when one side deleted the file', async () => {
      const [a, b] = await pair('app/i.ts', imports('m'), imports('m', 'x'), imports('m', 'y'));
      git(b.worktreePath, 'rm', '-q', 'app/i.ts');
      git(b.worktreePath, 'commit', '-qm', 'delete');
      const deleted = { ...b, headSha: git(b.worktreePath, 'rev-parse', 'HEAD') };
      expect(await collide(a, deleted)).toBe(true);
      decided();
    });
  });

  it('does not blame a run for what main changed between the two bases', async () => {
    const a = await session('a', { 'app/a.ts': 'a\n' });
    mainGains({ 'app/x.ts': rows({ 5: 'main' }) });
    const b = await session('b', { 'app/x.ts': rows({ 5: 'main', 50: 'b' }) });
    const c = await session('c', { 'app/x.ts': rows({ 5: 'main', 50: 'c' }) });
    expect(a.baseSha).not.toBe(b.baseSha);
    // Only main's own edit separates `d` from `b`.
    const d = { ...a, headSha: commit(a.worktreePath, { 'app/x.ts': rows({ 30: 'd' }) }) };
    d.paths = ['app/a.ts', 'app/x.ts'];
    expect(await collide(d, b)).toBe(false);
    expect(await collide(b, d)).toBe(false);
    expect(await collide(b, c)).toBe(true);
    decided();
  });

  it('compares files when the merge cannot be tried', async () => {
    const a = await session('a', { 'app/x.ts': rows({ 5: 'a' }) });
    const b = await session('b', { 'app/x.ts': rows({ 50: 'b' }) });
    const gone = { ...a, headSha: 'f'.repeat(40) };
    expect(await collide(gone, b)).toBe(true);
    expect(await collide({ ...gone, paths: ['app/other.ts'] }, b)).toBe(false);
    expect(await collide({ ...a, worktreePath: path.join(root, 'nowhere') }, b)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('leaves the session repos as they were', async () => {
    const a = await session('a', { [LIST]: list('one', 'two', 'a') });
    const b = await session('b', { [LIST]: list('one', 'two', 'b') });
    const state = () =>
      [a, b].map(({ worktreePath: dir }) => [
        git(dir, 'count-objects', '-v'),
        git(dir, 'status', '--porcelain'),
        git(dir, 'for-each-ref'),
        readdirSync(path.join(dir, '.git')).sort(),
      ]);
    const before = state();
    await collide(a, b, [LIST]);
    expect(state()).toEqual(before);
  });
});

describe('inspectBaseDrift on a shallow clone', () => {
  const inspect = (run: LandingChange) =>
    inspectBaseDrift({
      worktreePath: run.worktreePath,
      baseBranch: 'main',
      validatedBaseSha: run.baseSha,
      headSha: run.headSha,
      hazardPaths: HAZARDS,
      onWarn: warn,
    });

  it('clears on a clean merge and goes stale once main conflicts', async () => {
    const run = await session('a', { 'app/x.ts': rows({ 5: 'a' }) });
    mainGains({ 'app/x.ts': rows({ 50: 'main' }), 'app/y.ts': 'y\n' });
    expect(await inspect(run)).toMatchObject({ kind: 'clear', reason: 'no_collision' });
    mainGains({ 'app/x.ts': rows({ 5: 'main', 50: 'main' }) });
    expect(await inspect(run)).toMatchObject({
      kind: 'stale',
      cause: 'conflict',
      overlap: ['app/x.ts'],
    });
    decided();
  });

  it('goes stale when main gained a migration next to one of the branch', async () => {
    const run = await session('a', { 'app/migrations/0002_a.py': 'a\n' });
    mainGains({ 'app/migrations/0002_b.py': 'b\n' });
    expect(await inspect(run)).toMatchObject({ kind: 'stale', cause: 'hazard_path' });
  });
});
