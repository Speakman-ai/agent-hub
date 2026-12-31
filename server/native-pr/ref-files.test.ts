import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { branchTips } from './git-read.js';
import { readAllBranchTips, readBranchTips, readHeadBranch } from './ref-files.js';

let root: string;
let bare: string;

const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-C', bare, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
    .toString()
    .trim();
const commit = (message: string) =>
  git('commit-tree', '-m', message, git('hash-object', '-t', 'tree', '-w', '/dev/null'));
const read = async (...branches: string[]) =>
  Object.fromEntries((await readBranchTips(bare, new Set(branches))) ?? [['asked git', '']]);

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'ref-files-'));
  bare = path.join(root, 'repo.git');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', bare]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('branch tips from files', () => {
  it('follows a branch through packing, moving, packing again and deletion', async () => {
    const [one, two, three] = [commit('one'), commit('two'), commit('three')];
    git('update-ref', 'refs/heads/main', one);
    git('update-ref', 'refs/heads/team/a', one);
    expect(await read('main', 'team/a', 'team', 'gone')).toEqual({ main: one, 'team/a': one });

    git('pack-refs', '--all');
    expect(await read('main', 'team/a', 'gone')).toEqual({ main: one, 'team/a': one });

    git('update-ref', 'refs/heads/main', two);
    expect(await read('main', 'team/a')).toEqual({ main: two, 'team/a': one });

    git('update-ref', 'refs/heads/team/a', three);
    git('pack-refs', '--all');
    expect(await read('main', 'team/a')).toEqual({ main: two, 'team/a': three });

    git('update-ref', 'refs/heads/team/b', one);
    expect(await readAllBranchTips(bare)).toEqual(
      new Map([
        ['main', two],
        ['team/a', three],
        ['team/b', one],
      ]),
    );

    git('update-ref', '-d', 'refs/heads/team/a');
    expect(await read('main', 'team/a')).toEqual({ main: two });
  });

  it('names the branch HEAD points at', async () => {
    expect(await readHeadBranch(bare)).toBe('main');
    git('symbolic-ref', 'HEAD', 'refs/heads/release/next');
    expect(await readHeadBranch(bare)).toBe('release/next');
  });

  it('leaves what the files cannot answer to git', async () => {
    const one = commit('one');
    git('update-ref', 'refs/heads/main', one);
    git('symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
    expect(await readBranchTips(bare, new Set(['alias']))).toBeNull();
    expect(await branchTips(bare, ['alias'])).toEqual(new Map([['alias', one]]));
    expect(await readAllBranchTips(bare)).toBeNull();
    expect(await readBranchTips(bare, new Set(['../../HEAD']))).toBeNull();
    expect(await readBranchTips(root, new Set(['main']))).toBeNull();
    // What a repository with reftable storage has in HEAD.
    writeFileSync(path.join(bare, 'HEAD'), 'ref: refs/heads/.invalid\n');
    expect(await readHeadBranch(bare)).toBeNull();
    expect(await readBranchTips(bare, new Set(['main']))).toBeNull();
  });
});
