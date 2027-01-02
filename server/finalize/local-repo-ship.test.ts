import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project } from '../types.js';
import {
  localShipUrl,
  mergeIntoLocalRepo,
  parseLocalShipUrl,
  pushToLocalRepo,
  shipsToLocalRepo,
} from './local-repo-ship.js';

const { resolveUserGithubToken, fetchUserInfo } = vi.hoisted(() => ({
  resolveUserGithubToken: vi.fn<(userId: string) => Promise<string | null>>(async () => null),
  fetchUserInfo: vi.fn(),
}));
vi.mock('../skill-credentials-github.js', async (original) => ({
  ...(await original<object>()),
  resolveUserGithubToken,
}));
vi.mock('../github-oauth.js', async (original) => ({
  ...(await original<object>()),
  fetchUserInfo,
}));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

let root: string;
let folder: string;
let wt: string;
let project: Project;

function commit(cwd: string, file: string, body: string) {
  writeFileSync(path.join(cwd, file), body);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', `add ${file}`);
}

beforeEach(() => {
  vi.stubEnv('AGENT_HUB_MODE', 'local');
  root = mkdtempSync(path.join(os.tmpdir(), 'local-ship-'));
  folder = path.join(root, 'project');
  wt = path.join(root, 'session');
  execFileSync('git', ['init', '-q', '-b', 'main', folder]);
  commit(folder, 'README.md', 'hello\n');
  git(folder, 'branch', 'epic/target');
  execFileSync('git', ['clone', '-q', folder, wt]);
  git(wt, 'checkout', '-q', '-b', 'agent-hub/dev/session-1', 'origin/epic/target');
  commit(wt, 'feature.txt', 'feature\n');
  project = { id: 'p', name: 'P', cwd: folder, agents: [] } as unknown as Project;
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('local ship reference', () => {
  it('round-trips base and head', () => {
    const url = localShipUrl('epic/target', 'agent-hub/dev/session-1');
    expect(parseLocalShipUrl(url)).toEqual({
      baseBranch: 'epic/target',
      headBranch: 'agent-hub/dev/session-1',
    });
    expect(parseLocalShipUrl('https://github.com/o/r/pull/1')).toBeNull();
  });
});

describe('shipsToLocalRepo', () => {
  it('is true only for a desktop-only project whose worktree cloned the folder', async () => {
    expect(await shipsToLocalRepo(project, wt)).toBe(true);
    expect(
      await shipsToLocalRepo({ ...project, remoteLink: { hubId: 'h' } } as unknown as Project, wt),
    ).toBe(false);
    expect(await shipsToLocalRepo({ ...project, gitHost: 'agenthub' } as Project, wt)).toBe(false);
    vi.stubEnv('AGENT_HUB_MODE', '');
    expect(await shipsToLocalRepo(project, wt)).toBe(false);
  });

  it('is false when the worktree origin is another remote', async () => {
    git(wt, 'remote', 'set-url', 'origin', 'https://github.com/o/r.git');
    expect(await shipsToLocalRepo(project, wt)).toBe(false);
  });
});

const WORKER = 'agent-hub/dev/session-1';

async function ship(headSha = git(wt, 'rev-parse', 'HEAD')) {
  return pushToLocalRepo({
    repoPath: folder,
    worktreePath: wt,
    branch: WORKER,
    baseBranch: 'epic/target',
    headSha,
  });
}

describe('push into the folder repo', () => {
  it('pushes the finalized commit, not a later HEAD', async () => {
    const finalized = git(wt, 'rev-parse', 'HEAD');
    commit(wt, 'unreviewed.txt', 'late\n');
    await ship(finalized);
    expect(git(folder, 'rev-parse', WORKER)).toBe(finalized);
  });

  it('lands in the project folder whatever push URLs the worktree names', async () => {
    const elsewhere = path.join(root, 'elsewhere.git');
    const another = path.join(root, 'another.git');
    execFileSync('git', ['init', '-q', '--bare', elsewhere]);
    execFileSync('git', ['init', '-q', '--bare', another]);
    git(wt, 'remote', 'set-url', '--push', 'origin', elsewhere);
    git(wt, 'remote', 'set-url', '--add', '--push', 'origin', another);
    git(wt, 'config', `url.${elsewhere}.pushInsteadOf`, folder);
    const head = git(wt, 'rev-parse', 'HEAD');
    await ship(head);
    expect(git(folder, 'rev-parse', WORKER)).toBe(head);
    for (const bare of [elsewhere, another]) {
      expect(git(bare, 'for-each-ref', '--format=%(refname)')).toBe('');
    }
  });
});

describe('merge into the folder repo', () => {
  it('moves a target nobody has checked out and never touches a working tree', async () => {
    const mainBefore = git(folder, 'rev-parse', 'main');
    const { prUrl } = await ship();
    const result = await mergeIntoLocalRepo({
      project,
      shipUrl: prUrl,
      title: 'Add feature',
      actor: 'test',
    });
    expect(result).toMatchObject({ merged: true, staleWorktrees: [] });
    expect(git(folder, 'show', 'epic/target:feature.txt')).toBe('feature');
    expect(git(folder, 'log', '-1', '--format=%s', 'epic/target')).toBe('Add feature');
    expect(git(folder, 'rev-parse', 'main')).toBe(mainBefore);
    expect(existsSync(path.join(folder, 'feature.txt'))).toBe(false);
    expect(git(folder, 'status', '--porcelain')).toBe('');
    // The merged worker branch is cleaned up, like a merged PR's head.
    expect(git(folder, 'branch', '--list', WORKER)).toBe('');
  });

  it.each([
    ['tok', 'alice-gh'],
    [null, 'Agent Hub'],
  ])('commitAsOwner with owner token %s: authored by %s', async (token, author) => {
    resolveUserGithubToken.mockResolvedValue(token);
    fetchUserInfo.mockResolvedValue({ id: 1, login: 'alice-gh' });
    const bob = 'bob-gh <2+bob-gh@users.noreply.github.com>';
    git(wt, 'commit', '-q', '--amend', '--no-edit', `--author=${bob}`);
    const { prUrl } = await ship();
    const result = await mergeIntoLocalRepo({
      project: { ...project, commitAsOwner: { enabled: true } } as Project,
      shipUrl: prUrl,
      actor: 'test',
      ownerUserId: 'alice',
    });
    expect(result).toMatchObject({ merged: true });
    expect(resolveUserGithubToken).toHaveBeenLastCalledWith('alice', expect.anything());
    expect(git(folder, 'log', '-1', '--format=%an', 'epic/target')).toBe(author);
  });

  it('refuses a target that is checked out, changing nothing', async () => {
    git(folder, 'checkout', '-q', 'epic/target');
    writeFileSync(path.join(folder, 'README.md'), 'hello, edited\n');
    const before = git(folder, 'rev-parse', 'epic/target');
    const { prUrl } = await ship();
    const result = await mergeIntoLocalRepo({ project, shipUrl: prUrl, actor: 'test' });
    expect(result.merged).toBe(false);
    expect(result.note).toMatch(/epic\/target is checked out in .*give the epic a target branch/);
    expect(git(folder, 'rev-parse', 'epic/target')).toBe(before);
    expect(git(folder, 'status', '--porcelain')).toBe('M README.md');
    expect(existsSync(path.join(folder, 'feature.txt'))).toBe(false);
    expect(git(folder, 'branch', '--list', WORKER)).not.toBe('');
  });

  describe('when a person asks to fast-forward a checked-out target', () => {
    it('lands in a clean checkout and updates its files', async () => {
      git(folder, 'checkout', '-q', 'epic/target');
      const { prUrl } = await ship();
      const result = await mergeIntoLocalRepo({
        project,
        shipUrl: prUrl,
        actor: 'test',
        fastForwardCheckout: true,
      });
      expect(result.merged).toBe(true);
      if (!result.merged) return;
      expect(git(folder, 'rev-parse', 'HEAD')).toBe(result.mergedSha);
      expect(git(folder, 'status', '--porcelain')).toBe('');
      expect(existsSync(path.join(folder, 'feature.txt'))).toBe(true);
    });

    it('refuses over uncommitted changes, changing nothing', async () => {
      git(folder, 'checkout', '-q', 'epic/target');
      writeFileSync(path.join(folder, 'README.md'), 'hello, edited\n');
      const before = git(folder, 'rev-parse', 'epic/target');
      const { prUrl } = await ship();
      const result = await mergeIntoLocalRepo({
        project,
        shipUrl: prUrl,
        actor: 'test',
        fastForwardCheckout: true,
      });
      expect(result.merged).toBe(false);
      expect(result.note).toMatch(/uncommitted changes/);
      expect(git(folder, 'rev-parse', 'epic/target')).toBe(before);
      expect(git(folder, 'status', '--porcelain')).toBe('M README.md');
      expect(existsSync(path.join(folder, 'feature.txt'))).toBe(false);
    });

    it('refuses a clean checkout with an unfinished merge, changing nothing', async () => {
      git(folder, 'checkout', '-q', 'epic/target');
      git(folder, 'branch', 'side', 'main');
      git(folder, 'checkout', '-q', 'side');
      commit(folder, 'side.txt', 'side\n');
      git(folder, 'checkout', '-q', 'epic/target');
      // Start a merge, then resolve it to HEAD's tree: clean, but unfinished.
      git(folder, 'merge', '--no-commit', '--no-ff', '-q', 'side');
      git(folder, 'reset', '-q', 'HEAD', '--', 'side.txt');
      rmSync(path.join(folder, 'side.txt'));
      expect(git(folder, 'status', '--porcelain', '--untracked-files=no')).toBe('');
      const gitDir = git(folder, 'rev-parse', '--absolute-git-dir');
      expect(existsSync(path.join(gitDir, 'MERGE_HEAD'))).toBe(true);
      const before = git(folder, 'rev-parse', 'epic/target');
      const indexBefore = readFileSync(path.join(gitDir, 'index'));
      const { prUrl } = await ship();
      const result = await mergeIntoLocalRepo({
        project,
        shipUrl: prUrl,
        actor: 'test',
        fastForwardCheckout: true,
      });
      expect(result.merged).toBe(false);
      expect(result.note).toMatch(/unfinished git operation \(MERGE_HEAD\)/);
      expect(git(folder, 'rev-parse', 'epic/target')).toBe(before);
      expect(readFileSync(path.join(gitDir, 'index')).equals(indexBefore)).toBe(true);
      expect(existsSync(path.join(folder, 'feature.txt'))).toBe(false);
      expect(existsSync(path.join(gitDir, 'MERGE_HEAD'))).toBe(true);
    });

    it('keeps the checkout from switching branches between the checks and the landing', async () => {
      git(folder, 'checkout', '-q', 'epic/target');
      git(folder, 'branch', 'other');
      const otherBefore = git(folder, 'rev-parse', 'other');
      const { prUrl } = await ship();
      let switchError: unknown = null;
      const result = await mergeIntoLocalRepo({
        project,
        shipUrl: prUrl,
        actor: 'test',
        fastForwardCheckout: true,
        beforeRefMove: () => {
          try {
            git(folder, 'switch', '-q', 'other');
          } catch (err) {
            switchError = err;
          }
        },
      });
      expect(switchError).not.toBeNull();
      expect(result.merged).toBe(true);
      if (!result.merged) return;
      expect(git(folder, 'symbolic-ref', '--short', 'HEAD')).toBe('epic/target');
      expect(git(folder, 'rev-parse', 'epic/target')).toBe(result.mergedSha);
      expect(git(folder, 'rev-parse', 'other')).toBe(otherBefore);
      expect(git(folder, 'status', '--porcelain')).toBe('');
    });

    it('puts the files back when the base moves before the ref lands', async () => {
      git(folder, 'checkout', '-q', 'epic/target');
      const { prUrl } = await ship();
      const before = git(folder, 'rev-parse', 'epic/target');
      const result = await mergeIntoLocalRepo({
        project,
        shipUrl: prUrl,
        actor: 'test',
        fastForwardCheckout: true,
        beforeRefMove: () => {
          const moved = git(folder, 'commit-tree', '-p', before, '-m', 'moved', `${before}^{tree}`);
          git(folder, 'update-ref', 'refs/heads/epic/target', moved, before);
        },
      });
      expect(result.merged).toBe(false);
      expect(result.note).toMatch(/moved while merging/);
      expect(existsSync(path.join(folder, 'feature.txt'))).toBe(false);
      expect(git(folder, 'status', '--porcelain')).toBe('');
    });
  });

  it('refuses a target checked out in a linked worktree', async () => {
    const linked = path.join(root, 'linked');
    git(folder, 'worktree', 'add', '-q', linked, 'epic/target');
    const before = git(folder, 'rev-parse', 'epic/target');
    const { prUrl } = await ship();
    const result = await mergeIntoLocalRepo({ project, shipUrl: prUrl, actor: 'test' });
    expect(result.merged).toBe(false);
    expect(git(folder, 'rev-parse', 'epic/target')).toBe(before);
    expect(git(linked, 'status', '--porcelain')).toBe('');
  });

  it('leaves the base and the branch alone when the land guard refuses', async () => {
    const before = git(folder, 'rev-parse', 'epic/target');
    const { prUrl } = await ship();
    const result = await mergeIntoLocalRepo({
      project,
      shipUrl: prUrl,
      actor: 'test',
      landGuard: () => 'the turn errored',
    });
    expect(result).toMatchObject({ merged: false });
    expect(result.note).toMatch(/the turn errored/);
    expect(git(folder, 'rev-parse', 'epic/target')).toBe(before);
    expect(git(folder, 'branch', '--list', WORKER)).not.toBe('');
  });

  it('keeps the worker branch when someone has it checked out in the folder', async () => {
    const { prUrl } = await ship();
    git(folder, 'checkout', '-q', WORKER);
    const result = await mergeIntoLocalRepo({ project, shipUrl: prUrl, actor: 'test' });
    expect(result.merged).toBe(true);
    expect(git(folder, 'symbolic-ref', '--short', 'HEAD')).toBe(WORKER);
    expect(git(folder, 'branch', '--list', WORKER)).not.toBe('');
  });

  it('holds every working tree so none can switch onto the target mid-merge', async () => {
    const linked = path.join(root, 'linked');
    git(folder, 'branch', 'other', 'epic/target');
    git(folder, 'worktree', 'add', '-q', linked, 'other');
    const { prUrl } = await ship();
    const refused: string[] = [];
    const result = await mergeIntoLocalRepo({
      project,
      shipUrl: prUrl,
      actor: 'test',
      whileLocked: () => {
        for (const tree of [folder, linked]) {
          try {
            git(tree, 'checkout', '-q', 'epic/target');
          } catch {
            refused.push(tree);
          }
        }
      },
    });
    expect(refused).toEqual([folder, linked]);
    expect(result.merged).toBe(true);
    expect(git(folder, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(git(linked, 'symbolic-ref', '--short', 'HEAD')).toBe('other');
    expect(git(folder, 'status', '--porcelain')).toBe('');
    expect(git(linked, 'status', '--porcelain')).toBe('');
    expect(existsSync(path.join(folder, '.git', 'index.lock'))).toBe(false);
  });

  it('refuses and moves nothing while another git command holds a working tree', async () => {
    const before = git(folder, 'rev-parse', 'epic/target');
    const { prUrl } = await ship();
    const lock = path.join(folder, '.git', 'index.lock');
    writeFileSync(lock, '');
    try {
      const result = await mergeIntoLocalRepo({ project, shipUrl: prUrl, actor: 'test' });
      expect(result.merged).toBe(false);
      expect(result.note).toMatch(/busy with another git command/);
      expect(git(folder, 'rev-parse', 'epic/target')).toBe(before);
      expect(existsSync(lock)).toBe(true);
    } finally {
      rmSync(lock, { force: true });
    }
  });

  describe('when a later working tree cannot be locked', () => {
    async function mergeWithLinked(breakLinked: (linked: string) => void) {
      const before = git(folder, 'rev-parse', 'epic/target');
      const linked = path.join(root, 'linked');
      git(folder, 'branch', 'other', 'epic/target');
      git(folder, 'worktree', 'add', '-q', linked, 'other');
      const { prUrl } = await ship();
      breakLinked(linked);
      const result = await mergeIntoLocalRepo({ project, shipUrl: prUrl, actor: 'test' });
      expect(result.merged).toBe(false);
      expect(result.note).toMatch(/busy with another git command/);
      expect(git(folder, 'rev-parse', 'epic/target')).toBe(before);
      // Nothing taken for the main folder is left behind.
      expect(existsSync(path.join(folder, '.git', 'index.lock'))).toBe(false);
    }

    it('releases every lock when its metadata cannot be read', async () => {
      await mergeWithLinked((linked) => {
        writeFileSync(path.join(linked, '.git'), 'gitdir: /nonexistent/worktree\n');
      });
    });

    it('releases every lock when another git command holds its lock', async () => {
      await mergeWithLinked((linked) => {
        writeFileSync(path.join(git(linked, 'rev-parse', '--absolute-git-dir'), 'index.lock'), '');
      });
    });
  });

  it('names a worktree that takes the old commit while a checked-out base fast-forwards', async () => {
    const early = path.join(root, 'early');
    git(folder, 'checkout', '-q', 'epic/target');
    const { prUrl } = await ship();
    const result = await mergeIntoLocalRepo({
      project,
      shipUrl: prUrl,
      actor: 'test',
      fastForwardCheckout: true,
      // Index locks cover checkouts, not `worktree add`.
      beforeRefMove: () => {
        git(folder, 'worktree', 'add', '-q', '--force', early, 'epic/target');
      },
    });
    if (!result.merged) throw new Error(`expected a merge: ${result.note}`);
    const base = git(folder, 'rev-parse', `${result.mergedSha}^`);
    expect(git(folder, 'status', '--porcelain')).toBe('');
    expect(result.staleWorktrees).toEqual([
      { path: early, oldSha: base, command: `git read-tree -m -u ${base} HEAD` },
    ]);
    expect(result.note).toContain(early);
  });

  it('keeps the merge when worktrees check out the old and the new commit as it lands', async () => {
    const early = path.join(root, 'early');
    const late = path.join(root, 'late');
    const { prUrl } = await ship();
    const result = await mergeIntoLocalRepo({
      project,
      shipUrl: prUrl,
      actor: 'test',
      // Takes the old commit just before the ref moves.
      beforeRefMove: () => {
        git(folder, 'worktree', 'add', '-q', early, 'epic/target');
      },
    });
    // Takes the new commit after it moved; --force allows the second checkout.
    git(folder, 'worktree', 'add', '-q', '--force', late, 'epic/target');

    expect(result.merged).toBe(true);
    const merged = git(folder, 'rev-parse', 'epic/target');
    expect(git(folder, 'show', 'epic/target:feature.txt')).toBe('feature');
    // The ref never moves back, so the checkout that saw the move stays level.
    expect(git(late, 'rev-parse', 'HEAD')).toBe(merged);
    expect(git(late, 'status', '--porcelain')).toBe('');
    // The one that took the old commit is named, with how to bring it level,
    // and its files are untouched.
    expect(result.note).toContain(early);
    if (!result.merged) throw new Error('expected a merge');
    const base = git(folder, 'rev-parse', `${merged}^`);
    expect(result.staleWorktrees).toEqual([
      { path: early, oldSha: base, command: `git read-tree -m -u ${base} HEAD` },
    ]);
    const fix = result.staleWorktrees[0].command.replace(/^git /, '');
    expect(existsSync(path.join(early, 'feature.txt'))).toBe(false);
    git(early, ...fix!.split(' '));
    expect(git(early, 'status', '--porcelain')).toBe('');
    expect(existsSync(path.join(early, 'feature.txt'))).toBe(true);
  });
});
