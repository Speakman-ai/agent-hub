import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { GitChildLike, SpawnGit } from './hub-repo-clone.js';
import { fetchSessionBranch } from './session-branch-fetch.js';

const KEY = `ahub_${'k'.repeat(43)}`;
const SHA = 'e'.repeat(40);
const CWD = '/Users/ana/code/app';

/** Answers each git call in order: exit code, stdout, stderr. */
function fakeGit(answers: Array<{ code: number; stdout?: string; stderr?: string }>) {
  const calls: Array<{ args: string[]; cwd: string; env: Record<string, string | undefined> }> = [];
  const spawnGit: SpawnGit = (args, opts) => {
    const answer = answers[calls.length] ?? { code: 0 };
    calls.push({ args, cwd: opts.cwd, env: opts.env });
    const child = new EventEmitter() as unknown as GitChildLike & EventEmitter;
    const out = new EventEmitter();
    const err = new EventEmitter();
    Object.assign(child, { stdout: out, stderr: err, kill: () => true });
    setImmediate(() => {
      if (answer.stdout) out.emit('data', Buffer.from(answer.stdout));
      if (answer.stderr) err.emit('data', Buffer.from(answer.stderr));
      child.emit('close', answer.code);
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
};

describe('fetchSessionBranch', () => {
  it('fetches the branch from the Hub into a local branch, key in env only, then checks the commit', async () => {
    const git = fakeGit([{ code: 0 }, { code: 0, stdout: `${SHA}\n` }]);
    const res = await fetchSessionBranch({ spawnGit: git.spawnGit, getKey: () => KEY }, req);
    expect(res).toEqual({ ok: true });
    expect(git.calls[0].cwd).toBe(CWD);
    expect(git.calls[0].args).toEqual([
      'fetch',
      '--no-tags',
      'https://hub.example.com/git/proj.git',
      'refs/heads/agent-hub/dev/session-1234:refs/heads/agent-hub/dev/session-1234',
    ]);
    expect(git.calls[0].args.join(' ')).not.toContain(KEY);
    expect(git.calls[0].env).toMatchObject({
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${KEY}`,
    });
    expect(git.calls[1].args).toEqual([
      'rev-parse',
      '--verify',
      'refs/heads/agent-hub/dev/session-1234',
    ]);
  });

  it('fetches from origin without the Hub key for a project the Hub does not host', async () => {
    const git = fakeGit([{ code: 0 }, { code: 0, stdout: SHA }]);
    await fetchSessionBranch(
      { spawnGit: git.spawnGit, getKey: () => KEY },
      { ...req, target: 'origin' },
    );
    expect(git.calls[0].args[2]).toBe('origin');
    expect(JSON.stringify(git.calls[0].env)).not.toContain(KEY);
  });

  it('fails without naming the local path or the key when the fetch is refused', async () => {
    const git = fakeGit([
      {
        code: 1,
        stderr: `! [rejected] (non-fast-forward) in ${CWD} using ${KEY}\n`,
      },
    ]);
    const res = await fetchSessionBranch({ spawnGit: git.spawnGit, getKey: () => KEY }, req);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('Could not fetch agent-hub/dev/session-1234 from the Hub');
    expect(res.error).not.toContain(CWD);
    expect(res.error).not.toContain(KEY);
  });

  it('fails when the local branch is not at the commit the Hub pushed', async () => {
    const git = fakeGit([{ code: 0 }, { code: 0, stdout: 'f'.repeat(40) }]);
    const res = await fetchSessionBranch({ spawnGit: git.spawnGit, getKey: () => KEY }, req);
    expect(res).toMatchObject({ ok: false });
  });

  it('refuses a branch that would read as an option', async () => {
    const git = fakeGit([]);
    const res = await fetchSessionBranch(
      { spawnGit: git.spawnGit, getKey: () => KEY },
      { ...req, branch: '--upload-pack=evil' },
    );
    expect(res.ok).toBe(false);
    expect(git.calls).toEqual([]);
  });
});
