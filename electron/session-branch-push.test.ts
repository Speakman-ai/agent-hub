import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { GitChildLike, SpawnGit } from './hub-repo-clone.js';
import { pushSessionBranch } from './session-branch-push.js';

const KEY = `ahub_${'k'.repeat(43)}`;
const SHA = 'e'.repeat(40);
const CWD = '/Users/ana/.agent-hub/runner-worktrees/proj/session-1234';

function fakeGit(code: number, stderr = '') {
  const calls: Array<{ args: string[]; cwd: string; env: Record<string, string | undefined> }> = [];
  const spawnGit: SpawnGit = (args, opts) => {
    calls.push({ args, cwd: opts.cwd, env: opts.env });
    const child = new EventEmitter() as unknown as GitChildLike & EventEmitter;
    const err = new EventEmitter();
    Object.assign(child, { stderr: err, kill: () => true });
    setImmediate(() => {
      if (stderr) err.emit('data', Buffer.from(stderr));
      child.emit('close', code);
    });
    return child;
  };
  return { spawnGit, calls };
}

const req = {
  hubUrl: 'https://hub.example.com/',
  projectId: 'proj',
  target: 'hub' as const,
  cwd: CWD,
  branch: 'agent-hub/dev/session-1234',
  headSha: SHA,
  protectedBranches: ['main'],
};

describe('pushSessionBranch', () => {
  it('pushes the checked commit to the Hub with the key in env only', async () => {
    const git = fakeGit(0);
    const res = await pushSessionBranch({ spawnGit: git.spawnGit, getKey: () => KEY }, req);
    expect(res).toEqual({ ok: true });
    const [call] = git.calls;
    expect(call.cwd).toBe(CWD);
    expect(call.args).toEqual([
      'push',
      '--porcelain',
      'https://hub.example.com/git/proj.git',
      `${SHA}:refs/heads/agent-hub/dev/session-1234`,
    ]);
    expect(call.args.join(' ')).not.toContain(KEY);
    expect(call.env).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_KEY_0: 'http.https://hub.example.com/git/proj.git.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${KEY}`,
    });
  });

  it('pushes a GitHub-only project to origin with the user git setup, never the Hub key', async () => {
    const git = fakeGit(0);
    await pushSessionBranch(
      { spawnGit: git.spawnGit, getKey: () => KEY },
      { ...req, target: 'origin' },
    );
    expect(git.calls[0].args[2]).toBe('origin');
    expect(JSON.stringify(git.calls[0].env)).not.toContain(KEY);
  });

  it('says why a push failed without the key or the local path', async () => {
    const git = fakeGit(
      1,
      ` ! [rejected] ${SHA} -> feat (non-fast-forward)\nerror: failed to push some refs; Authorization: Bearer ${KEY}\nhint: in ${CWD}\n`,
    );
    const res = await pushSessionBranch({ spawnGit: git.spawnGit, getKey: () => KEY }, req);
    expect(res.ok).toBe(false);
    const error = (res as { error: string }).error;
    expect(error).toContain('Could not push agent-hub/dev/session-1234 to the Hub');
    expect(error).toContain('failed to push some refs');
    expect(error).not.toContain(KEY);
    expect(error).not.toContain('/Users/ana');
  });

  it('never pushes to a protected branch, or when none were named', async () => {
    const git = fakeGit(0);
    for (const over of [{ branch: 'main' }, { protectedBranches: [] as string[] }]) {
      const res = await pushSessionBranch(
        { spawnGit: git.spawnGit, getKey: () => KEY },
        { ...req, ...over },
      );
      expect(res).toMatchObject({ ok: false });
    }
    expect(git.calls).toEqual([]);
  });

  it('refuses a branch that would read as an option or a refspec, and a missing key', async () => {
    const git = fakeGit(0);
    for (const branch of ['--force', 'a:b', 'has space']) {
      expect(
        await pushSessionBranch({ spawnGit: git.spawnGit, getKey: () => KEY }, { ...req, branch }),
      ).toMatchObject({ ok: false });
    }
    expect(
      await pushSessionBranch(
        {
          spawnGit: git.spawnGit,
          getKey: () => {
            throw new Error('No key is stored for that Hub.');
          },
        },
        req,
      ),
    ).toEqual({ ok: false, error: 'No key is stored for that Hub.' });
    expect(git.calls).toEqual([]);
  });
});
