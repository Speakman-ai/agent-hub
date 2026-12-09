import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createDefaultBranchSyncer,
  syncProjectDefaultBranch,
  syncsDefaultBranch,
  type GitRunner,
} from './default-branch-sync.js';
import type { Project } from './types.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function commit(cwd: string, file: string, body: string): string {
  writeFileSync(path.join(cwd, file), body);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', `${file}: ${body}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

let root: string;
let upstream: string;
let local: string;
let prevMode: string | undefined;

function project(extra: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: 'p1',
    cwd: local,
    ahw: local,
    syncDefaultBranch: true,
    ...extra,
  } as Project;
}

beforeEach(() => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  root = mkdtempSync(path.join(tmpdir(), 'default-branch-sync-'));
  upstream = path.join(root, 'upstream');
  execFileSync('git', ['init', '-q', '-b', 'main', upstream]);
  commit(upstream, 'a.txt', 'one');
  local = path.join(root, 'local');
  execFileSync('git', ['clone', '-q', upstream, local]);
});

afterEach(() => {
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
  rmSync(root, { recursive: true, force: true });
});

describe('syncProjectDefaultBranch', () => {
  it('reports up to date when the remote has not moved', async () => {
    const r = await syncProjectDefaultBranch(project());
    expect(r.status).toBe('up_to_date');
    expect(r.branch).toBe('main');
  });

  it('fast-forwards the checked-out default branch and its files', async () => {
    const head = commit(upstream, 'b.txt', 'two');
    const r = await syncProjectDefaultBranch(project());
    expect(r.status).toBe('updated');
    expect(r.afterSha).toBe(head);
    expect(git(local, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(local, 'status', '--porcelain')).toBe('');
  });

  it('moves the default branch ref when another branch is checked out', async () => {
    git(local, 'switch', '-q', '-c', 'feature');
    const featureHead = commit(local, 'f.txt', 'mine');
    const head = commit(upstream, 'b.txt', 'two');
    const r = await syncProjectDefaultBranch(project());
    expect(r.status).toBe('updated');
    expect(git(local, 'rev-parse', 'main')).toBe(head);
    expect(git(local, 'rev-parse', 'HEAD')).toBe(featureHead);
  });

  it('leaves a checked-out branch with uncommitted changes alone', async () => {
    const before = git(local, 'rev-parse', 'HEAD');
    writeFileSync(path.join(local, 'a.txt'), 'edited');
    commit(upstream, 'b.txt', 'two');
    const r = await syncProjectDefaultBranch(project());
    expect(r.status).toBe('dirty');
    expect(git(local, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(local, 'status', '--porcelain')).toContain('a.txt');
  });

  it('treats a new untracked file as uncommitted work', async () => {
    const before = git(local, 'rev-parse', 'HEAD');
    writeFileSync(path.join(local, 'notes.txt'), 'scratch');
    commit(upstream, 'b.txt', 'two');
    const r = await syncProjectDefaultBranch(project());
    expect(r.status).toBe('dirty');
    expect(git(local, 'rev-parse', 'HEAD')).toBe(before);
  });

  it('never overwrites an ignored local file the remote starts tracking', async () => {
    const before = git(local, 'rev-parse', 'HEAD');
    writeFileSync(path.join(local, '.git', 'info', 'exclude'), '.env\n');
    writeFileSync(path.join(local, '.env'), 'SECRET=mine');
    commit(upstream, '.env', 'SECRET=theirs');
    const r = await syncProjectDefaultBranch(project());
    expect(r.status).toBe('error');
    expect(readFileSync(path.join(local, '.env'), 'utf8')).toBe('SECRET=mine');
    expect(git(local, 'rev-parse', 'HEAD')).toBe(before);
  });

  it('never rewrites local commits the remote lacks', async () => {
    const mine = commit(local, 'mine.txt', 'local');
    commit(upstream, 'b.txt', 'two');
    const r = await syncProjectDefaultBranch(project());
    expect(r.status).toBe('diverged');
    expect(git(local, 'rev-parse', 'main')).toBe(mine);
  });

  it('does not move the default branch while it is being rebased', async () => {
    const pushed = commit(local, 'mine.txt', 'one');
    git(upstream, 'pull', '-q', '--ff-only', local, 'main');
    commit(upstream, 'b.txt', 'two');
    // Rewrite the pushed commit with an interactive rebase that stops on it.
    execFileSync('git', ['rebase', '-i', 'HEAD~1'], {
      cwd: local,
      env: { ...GIT_ENV, GIT_SEQUENCE_EDITOR: "sed -i -e 's/^pick/edit/'" },
    });
    expect(git(local, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
    const r = await syncProjectDefaultBranch(project());
    expect(r.status).toBe('busy');
    expect(git(local, 'rev-parse', 'main')).toBe(pushed);
    git(local, 'rebase', '--abort');
  });

  it('does not move the default branch while another branch rebase updates it', async () => {
    const mainTip = commit(local, 'm.txt', 'pushed');
    git(upstream, 'pull', '-q', '--ff-only', local, 'main');
    git(local, 'switch', '-q', '-c', 'feature');
    commit(local, 'f.txt', 'mine');
    commit(upstream, 'b.txt', 'two');
    execFileSync('git', ['rebase', '-i', '--update-refs', 'HEAD~2'], {
      cwd: local,
      env: { ...GIT_ENV, GIT_SEQUENCE_EDITOR: "sed -i -e '1s/^pick/edit/'" },
    });
    const r = await syncProjectDefaultBranch(project());
    expect(r.status).toBe('busy');
    expect(git(local, 'rev-parse', 'main')).toBe(mainTip);
    git(local, 'rebase', '--abort');
  });

  it('skips a folder without the remote', async () => {
    git(local, 'remote', 'remove', 'origin');
    const r = await syncProjectDefaultBranch(project());
    expect(r.status).toBe('skipped');
  });

  it('sends the saved Hub key only to the linked Hub repo', async () => {
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const hubUrl = 'https://hub.example.com';
    const remoteUrl = `${hubUrl}/git/remote-p.git`;
    const runGit: GitRunner = async (args, opts) => {
      calls.push({ args, env: opts.env });
      if (args[0] === 'remote') return remoteUrl;
      if (args[0] === 'ls-remote') return `ref: refs/heads/main\tHEAD\n${'a'.repeat(40)}\tHEAD`;
      if (args[0] === 'rev-parse') return 'a'.repeat(40);
      throw new Error('unexpected');
    };
    const linked = project({
      remoteLink: {
        hubId: 'h',
        hubUrl,
        projectId: 'remote-p',
        projectName: 'remote-p',
        gitRemoteName: 'agenthub',
        linkedAt: '2026-12-01T00:00:00.000Z',
      },
    } as Partial<Project>);
    const r = await syncProjectDefaultBranch(linked, {
      runGit,
      hubKey: async () => 'ahub_secret',
    });
    expect(r.status).toBe('up_to_date');
    expect(r.remote).toBe('agenthub');
    const lsRemote = calls.find((c) => c.args[0] === 'ls-remote')!;
    expect(lsRemote.args).toEqual(['ls-remote', '--symref', 'agenthub', 'HEAD']);
    const n = Number(lsRemote.env.GIT_CONFIG_COUNT) - 1;
    expect(lsRemote.env[`GIT_CONFIG_KEY_${n}`]).toBe(`http.${remoteUrl}.extraHeader`);
    expect(lsRemote.env[`GIT_CONFIG_VALUE_${n}`]).toBe('Authorization: Bearer ahub_secret');
    const localCall = calls.find((c) => c.args[0] === 'remote')!;
    expect(Object.values(localCall.env).join('\n')).not.toContain('ahub_secret');
  });

  it('redacts the Hub key from git errors', async () => {
    const hubUrl = 'https://hub.example.com';
    const runGit: GitRunner = async (args) => {
      if (args[0] === 'remote') return `${hubUrl}/git/remote-p.git`;
      throw Object.assign(new Error('x'), { stderr: 'fatal: bad header ahub_secret' });
    };
    const r = await syncProjectDefaultBranch(
      project({
        remoteLink: {
          hubId: 'h',
          hubUrl,
          projectId: 'remote-p',
          projectName: 'remote-p',
          gitRemoteName: 'origin',
          linkedAt: '2026-12-01T00:00:00.000Z',
        },
      } as Partial<Project>),
      { runGit, hubKey: async () => 'ahub_secret' },
    );
    expect(r.status).toBe('error');
    expect(r.message).not.toContain('ahub_secret');
  });
});

describe('createDefaultBranchSyncer', () => {
  it('syncs only projects with the setting on, and only in local mode', async () => {
    const runGit = vi.fn<GitRunner>(async () => {
      throw new Error('no git');
    });
    const on = project();
    const off = project({ id: 'p2', syncDefaultBranch: false });
    const syncer = createDefaultBranchSyncer({ getProjects: () => [on, off], runGit });
    await syncer.tick();
    expect(syncer.last('p1')?.status).toBe('skipped');
    expect(syncer.last('p2')).toBeNull();

    delete process.env.AGENT_HUB_MODE;
    expect(syncsDefaultBranch(on)).toBe(false);
  });
});
