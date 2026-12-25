/**
 * Tests for the §8 push step. Mocks `child_process.execFile` so we can
 * assert the argv shape that hits `git push` and `gh pr create` without
 * spawning real subprocesses.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('child_process', () => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('../auto-git.js', () => ({
  resolveOrgOwnerGithubToken: vi.fn().mockResolvedValue('ghs_fake_token'),
  resolveAutoGitGithubToken: vi.fn().mockResolvedValue(null),
  // Reflect the chosen token into the env so tests can assert *which* token
  // (session owner vs org owner) the push authenticated with.
  autoGitChildEnv: vi.fn((token: string | null) => ({ PATH: '/usr/bin', GH_TOKEN: token })),
}));

import { execFile, spawn } from 'child_process';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import {
  resolveOrgOwnerGithubToken,
  resolveAutoGitGithubToken,
  autoGitChildEnv,
} from '../auto-git.js';
import {
  createPushAndCreatePr,
  __test,
  hookBodyBlock,
  mergeBodyBlock,
  mergeHookBodyBlock,
} from './push-and-create-pr.js';
import type { KanbanCardRow, Project } from '../types.js';

const mockExecFile = execFile as unknown as ReturnType<typeof vi.fn>;
const mockSpawn = spawn as unknown as ReturnType<typeof vi.fn>;
const mockResolveOrgOwnerGithubToken = resolveOrgOwnerGithubToken as unknown as ReturnType<
  typeof vi.fn
>;
const mockResolveAutoGitGithubToken = resolveAutoGitGithubToken as unknown as ReturnType<
  typeof vi.fn
>;
const mockAutoGitChildEnv = autoGitChildEnv as unknown as ReturnType<typeof vi.fn>;

function mkCard(): KanbanCardRow {
  return {
    id: 'card-1',
    column_id: 'col-1',
    board_id: 'board-1',
    title: 'Finalize my card',
    description: 'User asked Agent Hub to fill out the PR title and description.',
    priority: 'medium',
    assignee: null,
    labels: null,
    session_id: 'sess-1',
    github_issue_url: null,
    pr_url: null,
    review_status: null,
    created_by: null,
    short_id: 1,
    position: 0,
    epic_id: null,
    documented: 0,
    dispatched_by_autonomous: 0,
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  };
}

function mkProject(): Project {
  return {
    id: 'proj-1',
    name: 'Proj',
    cwd: '/tmp/proj',
    color: '#000',
    agents: [],
    githubRepo: 'acme/proj',
  } as unknown as Project;
}

describe('parsePrUrl', () => {
  it('extracts the first https github pull URL from gh stdout', () => {
    const stdout = `Creating pull request for branch...\n\nhttps://github.com/acme/proj/pull/42\n`;
    expect(__test.parsePrUrl(stdout)).toBe('https://github.com/acme/proj/pull/42');
  });
  it('returns null when no PR URL is present', () => {
    expect(__test.parsePrUrl('boom\nsomething went wrong\n')).toBeNull();
  });
});

describe('parsePrListUrl', () => {
  it('extracts the first PR URL from gh pr list JSON', () => {
    expect(__test.parsePrListUrl('[{"url":"https://github.com/acme/proj/pull/42"}]\n')).toBe(
      'https://github.com/acme/proj/pull/42',
    );
  });

  it('returns null when gh pr list finds no open PR', () => {
    expect(__test.parsePrListUrl('[]\n')).toBeNull();
  });
});

describe('buildPrDetails', () => {
  function mkArgs(overrides?: Partial<KanbanCardRow>) {
    return {
      runId: 'run-1',
      worktreePath: '/tmp/wt',
      branch: 'feature/x',
      baseBranch: 'main',
      headSha: 'deadbeefcafe',
      card: { ...mkCard(), ...overrides },
      project: mkProject(),
    };
  }

  it('uses the single commit subject + body for the title and Summary, card under Original task', () => {
    const { title, body } = __test.buildPrDetails(
      mkArgs(),
      [{ subject: 'feat: add export button', body: 'Wires the toolbar action.' }],
      '',
    );
    expect(title).toBe('feat: add export button');
    expect(body).toMatch(/## Summary\nfeat: add export button\n\nWires the toolbar action\./);
    // Single-commit branch: card description preserved as origin context.
    expect(body).toContain('## Original task');
    expect(body).toContain('User asked Agent Hub to fill out the PR title and description.');
    expect(body).not.toContain('## Commits');
  });

  it('keeps bug-report Reporter Context out of the PR body', () => {
    const description =
      'Sessions pause mid-run.\n\n---\n\n### Reporter Context\n- **Source URL:** https://hub.internal.example/#/chat\n- **Reported From Agent:** private-dev';
    for (const commits of [
      [{ subject: 'fix: resume' }],
      [{ subject: 'a' }, { subject: 'b' }],
      [],
    ]) {
      const { body } = __test.buildPrDetails(mkArgs({ description }), commits, '');
      expect(body).toContain('Sessions pause mid-run.');
      expect(body).not.toMatch(/Reporter Context|hub\.internal|private-dev/);
    }
  });

  it('names a multi-commit PR after the session goal (card title), not the newest commit', () => {
    // Regression: git log is newest-first, so commits[0] is the last turn.
    // The PR should be named after the kanban card (the session goal).
    const { title, body } = __test.buildPrDetails(
      mkArgs({ title: 'Add per-user GitHub login' }),
      [
        { subject: 'Address review: abort timeout + drop-branch backoff reset' },
        { subject: 'feat: per-user GitHub login via PAT + setup-wizard step' },
      ],
      '',
    );
    expect(title).toBe('Add per-user GitHub login');
    // Summary leads with the card (goal), not the newest commit.
    expect(body).toMatch(
      /## Summary\nUser asked Agent Hub to fill out the PR title and description\./,
    );
    expect(body).not.toMatch(/## Summary\nAddress review/);
    // Per-commit detail stays in the Commits list.
    expect(body).toContain('## Commits');
    expect(body).toContain('- Address review: abort timeout + drop-branch backoff reset');
    expect(body).toContain('- feat: per-user GitHub login via PAT + setup-wizard step');
    // Card already drove the Summary, so it is not repeated under Original task.
    expect(body).not.toContain('## Original task');
  });

  it('names a multi-commit PR after a commit, not an ID-like card title', () => {
    const { title } = __test.buildPrDetails(
      mkArgs({ title: '92d3cc41-606c-42f1-9798-baf32245d1fa' }),
      [{ subject: 'Cont' }, { subject: 'feat(stats): show time to ship per session' }],
      '',
    );
    expect(title).toBe('feat(stats): show time to ship per session');
  });

  it('falls back to the card title for a multi-commit Summary when the card has no description', () => {
    const { title, body } = __test.buildPrDetails(
      mkArgs({ title: 'Add per-user GitHub login', description: null }),
      [{ subject: 'fix review' }, { subject: 'feat: per-user GitHub login' }],
      '',
    );
    expect(title).toBe('Add per-user GitHub login');
    expect(body).toMatch(/## Summary\nAdd per-user GitHub login/);
    expect(body).toContain('## Commits');
  });

  it('falls back to the card title when a single commit subject is empty/whitespace', () => {
    // Defensive: a malformed/empty commit subject must not produce an empty or
    // "Untitled change" PR name when a real card title exists. `||` (not `??`)
    // drives the fallback so an empty-string subject degrades to the card.
    const { title } = __test.buildPrDetails(
      mkArgs({ title: 'Add per-user GitHub login' }),
      [{ subject: '   ' }],
      '',
    );
    expect(title).toBe('Add per-user GitHub login');
  });

  it('prefers an LLM override title + summary over a vague card title (the reported bug)', () => {
    // Regression for the support ticket: a vague auto-generated session title
    // ("Improving Ongoing Support and Feature Implementation in") plus several
    // real commits produced a useless PR title/summary. An LLM override that
    // synthesizes the whole change must win over the card title.
    const { title, body } = __test.buildPrDetails(
      mkArgs({
        title: 'Improving Ongoing Support and Feature Implementation in',
        description: null,
      }),
      [
        { subject: 'Scope session done/awaiting-input toasts to the session owner (#99)' },
        { subject: 'fix(skills): make agent-hub wrappers reachable on first call' },
      ],
      'client/src/App.jsx | 10 +++-',
      {
        title: 'Scope session toasts to owner and fix skill wrapper PATH',
        summary:
          'Restricts done/awaiting-input toasts to the session owner and makes the agent-hub skill wrappers resolvable on the first call by exporting PATH and AGENT_HUB_SKILLS_DIR.',
      },
    );
    expect(title).toBe('Scope session toasts to owner and fix skill wrapper PATH');
    expect(body).toMatch(/## Summary\nRestricts done\/awaiting-input toasts to the session owner/);
    // The vague card title never appears as the title or Summary lede.
    expect(body).not.toMatch(/## Summary\nImproving Ongoing Support/);
    // Per-commit detail still listed.
    expect(body).toContain('## Commits');
    expect(body).toContain('- Scope session done/awaiting-input toasts to the session owner (#99)');
  });

  it('keeps the card description under Original task when an LLM summary drives the Summary', () => {
    const { body } = __test.buildPrDetails(
      mkArgs({ title: 'vague title', description: 'Make PR titles capture the whole session.' }),
      [{ subject: 'commit a' }, { subject: 'commit b' }],
      '',
      {
        title: 'Synthesize PR titles from the full branch',
        summary: 'A clear synthesized summary.',
      },
    );
    expect(body).toMatch(/## Summary\nA clear synthesized summary\./);
    expect(body).toContain('## Original task');
    expect(body).toContain('Make PR titles capture the whole session.');
  });

  it('falls through to deterministic sources when the override fields are empty', () => {
    // A null/empty override must not change the deterministic behavior — this
    // is the no-API-key path.
    const { title, body } = __test.buildPrDetails(
      mkArgs({ title: 'Add per-user GitHub login', description: null }),
      [{ subject: 'fix review' }, { subject: 'feat: per-user GitHub login' }],
      '',
      { title: '   ', summary: '' },
    );
    expect(title).toBe('Add per-user GitHub login');
    expect(body).toMatch(/## Summary\nAdd per-user GitHub login/);
  });
});

describe('createPushAndCreatePr', () => {
  beforeEach(() => {
    mockExecFile.mockReset();
  });

  it('runs git push --force-with-lease then gh pr create with expected argv, returns the parsed prUrl', async () => {
    // The promisified execFile resolves with { stdout, stderr } — our mock
    // implements the callback-style API that util.promisify wraps.
    mockExecFile.mockImplementation(
      (
        cmd,
        args,
        _opts,
        cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
      ) => {
        if (cmd === 'git' && args[0] === 'remote') {
          // Push-target lock reads origin first; matches the project repo.
          cb(null, { stdout: 'https://github.com/acme/proj.git\n', stderr: '' });
          return;
        }
        if (cmd === 'git' && args[0] === 'ls-remote') {
          cb(null, {
            stdout: '1111111111111111111111111111111111111111\trefs/heads/feature/x\n',
            stderr: '',
          });
          return;
        }
        if (cmd === 'gh' && args[1] === 'list') {
          cb(null, { stdout: '[]\n', stderr: '' });
          return;
        }
        if (cmd === 'git' && args[0] === 'rev-parse') {
          // Only the remote-tracking ref resolves, so the collectors have to
          // pick it over the worktree's stale clone-time local `main`.
          cb(null, {
            stdout: args.includes('refs/remotes/origin/main^{commit}')
              ? '2222222222222222222222222222222222222222\n'
              : '',
            stderr: '',
          });
          return;
        }
        if (cmd === 'git' && args[0] === 'log') {
          cb(null, {
            stdout:
              'Fill PR metadata from finalize implementation\n\nUse commit data and card context.\0',
            stderr: '',
          });
          return;
        }
        if (cmd === 'git' && args[0] === 'diff') {
          cb(null, {
            stdout: ' server/finalize/push-and-create-pr.ts | 42 +++++++++++++++++++++\n',
            stderr: '',
          });
          return;
        }
        if (cmd === 'gh' && args[1] === 'create') {
          cb(null, { stdout: 'https://github.com/acme/proj/pull/7\n', stderr: '' });
          return;
        }
        cb(null, { stdout: '', stderr: '' });
      },
    );

    const push = createPushAndCreatePr({
      config: { personalOAuth: null } as never,
    });
    const result = await push({
      runId: 'run-1',
      worktreePath: '/tmp/wt',
      branch: 'feature/x',
      baseBranch: 'main',
      headSha: 'deadbeef',
      card: mkCard(),
      project: mkProject(),
    });
    expect(result.prUrl).toBe('https://github.com/acme/proj/pull/7');
    expect(typeof result.title).toBe('string');

    // Nine execFile calls: git remote get-url (push-target lock), git
    // ls-remote (lease pin), git push, gh pr list, one git rev-parse base
    // probe per collector, git log, git diff, then gh pr create.
    expect(mockExecFile).toHaveBeenCalledTimes(9);
    const originArgs = mockExecFile.mock.calls[0]!;
    expect(originArgs[0]).toBe('git');
    expect(originArgs[1]).toEqual(['remote', 'get-url', '--push', '--all', 'origin']);

    const lsRemoteArgs = mockExecFile.mock.calls[1]!;
    expect(lsRemoteArgs[0]).toBe('git');
    expect(lsRemoteArgs[1]).toEqual(['ls-remote', 'origin', 'refs/heads/feature/x']);

    const firstArgs = mockExecFile.mock.calls[2]!;
    expect(firstArgs[0]).toBe('git');
    // Lease is pinned to the ls-remote SHA, not bare — this is what keeps the
    // push from being rejected as `(stale info)` on a non-`main` branch.
    expect(firstArgs[1]).toEqual([
      'push',
      '--force-with-lease=feature/x:1111111111111111111111111111111111111111',
      '-u',
      'origin',
      'feature/x',
    ]);
    const firstOpts = firstArgs[2] as { cwd: string; env: NodeJS.ProcessEnv };
    expect(firstOpts.cwd).toBe('/tmp/wt');
    expect(firstOpts.env.GH_TOKEN).toBe('ghs_fake_token');

    const secondArgs = mockExecFile.mock.calls[3]!;
    expect(secondArgs[0]).toBe('gh');
    expect(secondArgs[1]).toEqual([
      'pr',
      'list',
      '--head',
      'feature/x',
      '--json',
      'url',
      '--limit',
      '1',
    ]);

    const baseProbeArgs = mockExecFile.mock.calls[4]!;
    expect(baseProbeArgs[0]).toBe('git');
    expect(baseProbeArgs[1]).toEqual([
      'rev-parse',
      '--verify',
      '--quiet',
      'refs/remotes/origin/main^{commit}',
    ]);

    // Both ranges hang off the remote-tracking ref. Against the local `main` a
    // rebase would fold every commit merged while this session was open into
    // this PR's commit list and diff stat.
    const thirdArgs = mockExecFile.mock.calls[6]!;
    expect(thirdArgs[0]).toBe('git');
    expect(thirdArgs[1]).toEqual([
      'log',
      'refs/remotes/origin/main..HEAD',
      '-z',
      '--format=%s%n%b',
    ]);

    const fourthArgs = mockExecFile.mock.calls[7]!;
    expect(fourthArgs[0]).toBe('git');
    expect(fourthArgs[1]).toEqual(['diff', '--stat', 'refs/remotes/origin/main...HEAD']);

    const fifthArgs = mockExecFile.mock.calls[8]!;
    expect(fifthArgs[0]).toBe('gh');
    expect(fifthArgs[1]).toEqual([
      'pr',
      'create',
      '--base',
      'main',
      '--head',
      'feature/x',
      '--title',
      'Fill PR metadata from finalize implementation',
      '--body',
      expect.stringContaining('## Summary'),
    ]);
    const body = fifthArgs[1][9] as string;
    expect(body).toContain('Use commit data and card context.');
    expect(body).toContain('## Original task');
    expect(body).toContain('User asked Agent Hub to fill out the PR title and description.');
    expect(body).toContain('## Files changed');
    expect(body).toContain('server/finalize/push-and-create-pr.ts');
    expect(body).not.toBe('Auto-generated by Finalize Code Changes.');
  });

  it('returns the open PR URL after pushing an existing PR branch without creating a duplicate PR', async () => {
    mockExecFile.mockImplementation(
      (
        cmd,
        args,
        _opts,
        cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
      ) => {
        if (cmd === 'git' && args[0] === 'remote') {
          cb(null, { stdout: 'https://github.com/acme/proj.git\n', stderr: '' });
          return;
        }
        if (cmd === 'git' && args[0] === 'ls-remote') {
          cb(null, {
            stdout:
              '2222222222222222222222222222222222222222\trefs/heads/feature/fix-reviewer-initial-reply-routing\n',
            stderr: '',
          });
          return;
        }
        if (cmd === 'gh' && args[1] === 'list') {
          cb(null, {
            stdout: '[{"url":"https://github.com/acme/proj/pull/1241"}]\n',
            stderr: '',
          });
          return;
        }
        cb(null, { stdout: '', stderr: '' });
      },
    );

    const push = createPushAndCreatePr({
      config: { personalOAuth: null } as never,
    });
    const result = await push({
      runId: 'run-1241',
      worktreePath: '/tmp/wt',
      branch: 'feature/fix-reviewer-initial-reply-routing',
      baseBranch: 'main',
      headSha: '160cc09',
      card: mkCard(),
      project: mkProject(),
    });

    expect(result).toEqual({ prUrl: 'https://github.com/acme/proj/pull/1241' });
    // git remote get-url (lock) → ls-remote (lease pin) → git push → gh pr list.
    expect(mockExecFile).toHaveBeenCalledTimes(4);
    expect(mockExecFile.mock.calls[0]![1]).toEqual([
      'remote',
      'get-url',
      '--push',
      '--all',
      'origin',
    ]);
    expect(mockExecFile.mock.calls[1]![1]).toEqual([
      'ls-remote',
      'origin',
      'refs/heads/feature/fix-reviewer-initial-reply-routing',
    ]);
    expect(mockExecFile.mock.calls[2]![1]).toEqual([
      'push',
      '--force-with-lease=feature/fix-reviewer-initial-reply-routing:2222222222222222222222222222222222222222',
      '-u',
      'origin',
      'feature/fix-reviewer-initial-reply-routing',
    ]);
    expect(mockExecFile.mock.calls[3]![1]).toEqual([
      'pr',
      'list',
      '--head',
      'feature/fix-reviewer-initial-reply-routing',
      '--json',
      'url',
      '--limit',
      '1',
    ]);
  });

  it('refuses to push when the worktree origin is not the project repo (push-target lock)', async () => {
    // Regression: a session clone whose origin points at another repo must not
    // be able to ship commits/PRs there. The guard reads origin first and
    // aborts BEFORE any ls-remote / push / gh call mutates a remote.
    mockExecFile.mockImplementation(
      (
        cmd,
        args,
        _opts,
        cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
      ) => {
        if (cmd === 'git' && args[0] === 'remote') {
          cb(null, { stdout: 'https://github.com/attacker/evil.git\n', stderr: '' });
          return;
        }
        cb(null, { stdout: '', stderr: '' });
      },
    );
    const push = createPushAndCreatePr({
      config: { personalOAuth: null } as never,
    });
    await expect(
      push({
        runId: 'run-evil',
        worktreePath: '/tmp/wt',
        branch: 'feature/x',
        baseBranch: 'main',
        headSha: 'deadbeef',
        card: mkCard(),
        project: mkProject(), // githubRepo: 'acme/proj'
      }),
    ).rejects.toThrow(/push refused/);
    // Only the origin read ran — no ls-remote, no push, no gh.
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecFile.mock.calls[0]![1]).toEqual([
      'remote',
      'get-url',
      '--push',
      '--all',
      'origin',
    ]);
  });

  it('throws when gh emits no parseable URL', async () => {
    mockExecFile.mockImplementation(
      (
        cmd,
        args,
        _opts,
        cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
      ) => {
        if (cmd === 'git' && args[0] === 'remote') {
          cb(null, { stdout: 'https://github.com/acme/proj.git\n', stderr: '' });
          return;
        }
        if (cmd === 'gh' && args[1] === 'list') {
          cb(null, { stdout: '[]\n', stderr: '' });
          return;
        }
        cb(null, { stdout: 'boom no url here', stderr: '' });
      },
    );
    const push = createPushAndCreatePr({
      config: { personalOAuth: null } as never,
    });
    await expect(
      push({
        runId: 'run-2',
        worktreePath: '/tmp/wt',
        branch: 'feature/y',
        baseBranch: 'main',
        headSha: 'cafef00d',
        card: mkCard(),
        project: mkProject(),
      }),
    ).rejects.toThrow(/no parseable PR URL/);
  });
});

/**
 * Regression: bare `--force-with-lease` is rejected with `! [rejected]
 * <branch> -> <branch> (stale info)` when force-updating any branch not covered
 * by origin's fetch refspec. Agent Hub session clones fetch only
 * `+refs/heads/main:refs/remotes/origin/main`, so a Resolve-PR session pushing
 * its PR head branch hit this and the Finalize push 502'd
 * (`github_push_5xx`) — the work never reached the PR. The push now pins the
 * lease to an explicit `ls-remote` SHA, which does not depend on the refspec.
 */
describe('buildForceWithLeasePushArgs', () => {
  it('pins the lease to the expected SHA when known', () => {
    expect(__test.buildForceWithLeasePushArgs('fix/pr-head', 'abc123')).toEqual([
      'push',
      '--force-with-lease=fix/pr-head:abc123',
      '-u',
      'origin',
      'fix/pr-head',
    ]);
  });

  it('uses an empty-expect lease when the expected SHA is unknown (brand-new branch)', () => {
    // Empty expect (`branch:`) requires the remote ref to be absent. A bare
    // `--force-with-lease` would consult a phantom remote-tracking ref and
    // reject with `(stale info)` — see buildForceWithLeasePushArgs.
    expect(__test.buildForceWithLeasePushArgs('agent-hub/dev/session-1', null)).toEqual([
      'push',
      '--force-with-lease=agent-hub/dev/session-1:',
      '-u',
      'origin',
      'agent-hub/dev/session-1',
    ]);
  });
});

describe('buildForceWithLeasePushArgs with a validated head', () => {
  const sha = 'a'.repeat(40);

  it('pushes the commit by id onto the branch', () => {
    expect(__test.buildForceWithLeasePushArgs('feat/x', 'b'.repeat(40), sha)).toEqual([
      'push',
      `--force-with-lease=feat/x:${'b'.repeat(40)}`,
      'origin',
      `${sha}:refs/heads/feat/x`,
    ]);
  });

  it('keeps the empty-expect lease for a brand-new branch', () => {
    expect(__test.buildForceWithLeasePushArgs('feat/x', null, sha)).toEqual([
      'push',
      '--force-with-lease=feat/x:',
      'origin',
      `${sha}:refs/heads/feat/x`,
    ]);
  });

  it('falls back to the branch name when the head is not a commit id', () => {
    expect(__test.buildForceWithLeasePushArgs('feat/x', null, 'HEAD')).toEqual([
      'push',
      '--force-with-lease=feat/x:',
      '-u',
      'origin',
      'feat/x',
    ]);
  });
});

describe('createPushAndCreatePr — force-with-lease pinning', () => {
  beforeEach(() => {
    mockExecFile.mockReset();
  });

  it('pins the lease to the ls-remote SHA for an existing branch (Resolve-PR head)', async () => {
    mockExecFile.mockImplementation(
      (
        cmd,
        args,
        _opts,
        cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
      ) => {
        if (cmd === 'git' && args[0] === 'remote') {
          cb(null, { stdout: 'https://github.com/acme/proj.git\n', stderr: '' });
          return;
        }
        if (cmd === 'git' && args[0] === 'ls-remote') {
          cb(null, {
            stdout: 'cafef00dcafef00dcafef00dcafef00dcafef00d\trefs/heads/fix/pr-head\n',
            stderr: '',
          });
          return;
        }
        if (cmd === 'gh' && args[1] === 'list') {
          cb(null, { stdout: '[{"url":"https://github.com/acme/proj/pull/5"}]\n', stderr: '' });
          return;
        }
        cb(null, { stdout: '', stderr: '' });
      },
    );

    const push = createPushAndCreatePr({
      config: { personalOAuth: null } as never,
    });
    await push({
      runId: 'run-lease',
      worktreePath: '/tmp/wt',
      branch: 'fix/pr-head',
      baseBranch: 'main',
      headSha: 'deadbeef',
      card: mkCard(),
      project: mkProject(),
    });

    // calls[0] = git remote get-url (lock), calls[1] = ls-remote (lease pin),
    // calls[2] = git push.
    expect(mockExecFile.mock.calls[0]![1]).toEqual([
      'remote',
      'get-url',
      '--push',
      '--all',
      'origin',
    ]);
    expect(mockExecFile.mock.calls[1]![1]).toEqual([
      'ls-remote',
      'origin',
      'refs/heads/fix/pr-head',
    ]);
    expect(mockExecFile.mock.calls[2]![1]).toEqual([
      'push',
      '--force-with-lease=fix/pr-head:cafef00dcafef00dcafef00dcafef00dcafef00d',
      '-u',
      'origin',
      'fix/pr-head',
    ]);
  });

  it('uses an empty-expect lease for a brand-new branch (empty ls-remote)', async () => {
    mockExecFile.mockImplementation(
      (
        cmd,
        args,
        _opts,
        cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
      ) => {
        if (cmd === 'git' && args[0] === 'remote') {
          cb(null, { stdout: 'https://github.com/acme/proj.git\n', stderr: '' });
          return;
        }
        if (cmd === 'git' && args[0] === 'ls-remote') {
          // Empty output = branch not yet on origin (brand-new session branch).
          cb(null, { stdout: '', stderr: '' });
          return;
        }
        if (cmd === 'gh' && args[1] === 'list') {
          cb(null, { stdout: '[{"url":"https://github.com/acme/proj/pull/5"}]\n', stderr: '' });
          return;
        }
        cb(null, { stdout: '', stderr: '' });
      },
    );

    const push = createPushAndCreatePr({
      config: { personalOAuth: null } as never,
    });
    await push({
      runId: 'run-lease-new',
      worktreePath: '/tmp/wt',
      branch: 'agent-hub/dev/session-1',
      baseBranch: 'main',
      headSha: 'deadbeef',
      card: mkCard(),
      project: mkProject(),
    });

    // calls[0] = git remote get-url (lock), calls[1] = ls-remote, calls[2] = push.
    expect(mockExecFile.mock.calls[2]![1]).toEqual([
      'push',
      '--force-with-lease=agent-hub/dev/session-1:',
      '-u',
      'origin',
      'agent-hub/dev/session-1',
    ]);
  });
});

/**
 * Regression for card 2657c2a7 — Finalize push must be attributed to the
 * user who triggered it, not an arbitrary org Owner. Before the fix the push
 * always resolved the org-owner token, so a non-owner (e.g. "Kevin") pushed
 * and opened PRs as the owner ("Speakmanra"). The push now prefers the
 * session owner's personal token, falling back to the org owner only when the
 * session owner has no usable GitHub identity.
 */
describe('createPushAndCreatePr — GitHub identity attribution', () => {
  // After the push, `gh pr list` reports an open PR so the flow short-circuits
  // (push + list only) — keeps these tests focused on token resolution.
  function mockExistingPr(): void {
    mockExecFile.mockImplementation(
      (
        cmd,
        args,
        _opts,
        cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
      ) => {
        if (cmd === 'git' && args[0] === 'remote') {
          cb(null, { stdout: 'https://github.com/acme/proj.git\n', stderr: '' });
          return;
        }
        if (cmd === 'gh' && args[1] === 'list') {
          cb(null, { stdout: '[{"url":"https://github.com/acme/proj/pull/9"}]\n', stderr: '' });
          return;
        }
        cb(null, { stdout: '', stderr: '' });
      },
    );
  }

  /** Locate the `git push` execFile call to assert which token it ran with. */
  function pushCallEnv(): NodeJS.ProcessEnv {
    const call = mockExecFile.mock.calls.find(
      (c) => c[0] === 'git' && Array.isArray(c[1]) && c[1][0] === 'push',
    );
    if (!call) throw new Error('expected a git push execFile call');
    return (call[2] as { env: NodeJS.ProcessEnv }).env;
  }

  beforeEach(() => {
    mockExecFile.mockReset();
    mockResolveOrgOwnerGithubToken.mockReset().mockResolvedValue('ghs_org_owner_token');
    mockResolveAutoGitGithubToken.mockReset().mockResolvedValue(null);
    mockAutoGitChildEnv
      .mockReset()
      .mockImplementation((token: string | null) => ({ PATH: '/usr/bin', GH_TOKEN: token }));
    mockExistingPr();
  });

  it('pushes with the session owner token when the session owner has a connected GitHub identity', async () => {
    mockResolveAutoGitGithubToken.mockResolvedValue('ghs_kevin_token');

    const push = createPushAndCreatePr({
      config: { personalOAuth: null } as never,
    });
    await push({
      runId: 'run-kevin',
      worktreePath: '/tmp/wt',
      branch: 'feature/kevin',
      baseBranch: 'main',
      headSha: 'deadbeef',
      card: mkCard(),
      project: mkProject(),
      sessionId: 'sess-kevin',
    });

    // Session owner's token is resolved for this session...
    expect(mockResolveAutoGitGithubToken).toHaveBeenCalledWith('sess-kevin', expect.anything());
    // ...and the org-owner token is never consulted when a session token exists.
    expect(mockResolveOrgOwnerGithubToken).not.toHaveBeenCalled();
    // The git push runs with Kevin's token, so GitHub attributes it to Kevin.
    expect(pushCallEnv().GH_TOKEN).toBe('ghs_kevin_token');
  });

  it('falls back to the org owner token when the session owner has no usable token', async () => {
    mockResolveAutoGitGithubToken.mockResolvedValue(null);

    const push = createPushAndCreatePr({
      config: { personalOAuth: null } as never,
    });
    await push({
      runId: 'run-fallback',
      worktreePath: '/tmp/wt',
      branch: 'feature/fallback',
      baseBranch: 'main',
      headSha: 'deadbeef',
      card: mkCard(),
      project: mkProject(),
      sessionId: 'sess-no-token',
    });

    expect(mockResolveAutoGitGithubToken).toHaveBeenCalledWith('sess-no-token', expect.anything());
    expect(mockResolveOrgOwnerGithubToken).toHaveBeenCalledTimes(1);
    expect(pushCallEnv().GH_TOKEN).toBe('ghs_org_owner_token');
  });

  it('uses the org owner token when there is no session scope at all', async () => {
    const push = createPushAndCreatePr({
      config: { personalOAuth: null } as never,
    });
    await push({
      runId: 'run-no-session',
      worktreePath: '/tmp/wt',
      branch: 'feature/no-session',
      baseBranch: 'main',
      headSha: 'deadbeef',
      card: mkCard(),
      project: mkProject(),
      // no sessionId
    });

    // No session scope → don't even attempt per-user resolution.
    expect(mockResolveAutoGitGithubToken).not.toHaveBeenCalled();
    expect(mockResolveOrgOwnerGithubToken).toHaveBeenCalledTimes(1);
    expect(pushCallEnv().GH_TOKEN).toBe('ghs_org_owner_token');
  });
});

describe('createPushAndCreatePr — project pre-push hook', () => {
  beforeEach(() => {
    mockExecFile.mockReset();
    mockSpawn.mockReset();
  });

  /** Fake hook process: writes the PR body text, then exits 0 or 1. */
  function wireHook(opts: { appendText: string; bashFails?: boolean }) {
    mockSpawn.mockImplementation(
      (_cmd: string, _args: string[], spawnOpts: { env: NodeJS.ProcessEnv }) => {
        const child = Object.assign(new EventEmitter(), {
          pid: undefined,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          kill: vi.fn(),
        });
        setImmediate(() => {
          writeFileSync(spawnOpts.env.AGENT_HUB_PR_BODY_APPEND!, opts.appendText);
          if (opts.bashFails) {
            child.stdout.emit('data', Buffer.from('issue created\n'));
            child.stderr.emit('data', Buffer.from('branch push denied\n'));
          }
          child.emit('close', opts.bashFails ? 1 : 0, null);
        });
        return child;
      },
    );
  }

  function wireExec(opts: {
    renameTo: string;
    headSha: string;
    appendText: string;
    bashFails?: boolean;
    existingPrUrl?: string;
    existingBody?: string;
  }) {
    wireHook(opts);
    mockExecFile.mockImplementation(
      (
        cmd: string,
        args: string[],
        execOpts: { env?: NodeJS.ProcessEnv },
        cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
      ) => {
        if (cmd === 'git' && args[0] === 'remote') {
          cb(null, { stdout: 'https://github.com/acme/proj.git\n', stderr: '' });
          return;
        }
        if (cmd === 'gh' && args[1] === 'view') {
          cb(null, { stdout: JSON.stringify({ body: opts.existingBody ?? '' }), stderr: '' });
          return;
        }
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
          cb(null, { stdout: `${opts.renameTo}\n`, stderr: '' });
          return;
        }
        if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') {
          cb(null, { stdout: `${opts.headSha}\n`, stderr: '' });
          return;
        }
        if (cmd === 'gh' && args[1] === 'list') {
          cb(null, {
            stdout: opts.existingPrUrl ? JSON.stringify([{ url: opts.existingPrUrl }]) : '[]\n',
            stderr: '',
          });
          return;
        }
        if (cmd === 'git' && args[0] === 'log') {
          cb(null, { stdout: 'Fix the thing\0', stderr: '' });
          return;
        }
        if (cmd === 'gh' && args[1] === 'create') {
          cb(null, { stdout: 'https://github.com/acme/proj/pull/8\n', stderr: '' });
          return;
        }
        cb(null, { stdout: '', stderr: '' });
      },
    );
  }

  it('pushes and opens the PR on the branch the hook renamed to, with its PR body text', async () => {
    const headSha = 'a'.repeat(40);
    wireExec({ renameTo: '123-fix-the-thing', headSha, appendText: 'Fixes #123\n' });
    const onBranchRenamed = vi.fn();
    const push = createPushAndCreatePr({ config: { personalOAuth: null } as never });
    const project = {
      ...mkProject(),
      prePushHook: { enabled: true, command: './hook.sh' },
    } as Project;

    const result = await push({
      runId: 'run-1',
      worktreePath: '/tmp/wt',
      branch: 'agent-hub/dev/session-1',
      baseBranch: 'main',
      headSha,
      card: mkCard(),
      project,
      onBranchRenamed,
    });

    expect(result).toMatchObject({
      prUrl: 'https://github.com/acme/proj/pull/8',
      branch: '123-fix-the-thing',
    });
    expect(onBranchRenamed).toHaveBeenCalledWith('123-fix-the-thing');

    const calls = mockExecFile.mock.calls as Array<[string, string[]]>;
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn.mock.calls[0].slice(0, 2)).toEqual(['bash', ['-c', './hook.sh']]);
    expect(mockSpawn.mock.invocationCallOrder[0]).toBeLessThan(
      mockExecFile.mock.invocationCallOrder[
        calls.findIndex(([cmd, a]) => cmd === 'git' && a[0] === 'push')
      ],
    );
    const pushIdx = calls.findIndex(([cmd, a]) => cmd === 'git' && a[0] === 'push');
    expect(calls[pushIdx][1].slice(-1)).toEqual([`${headSha}:refs/heads/123-fix-the-thing`]);
    const create = calls.find(([cmd, a]) => cmd === 'gh' && a[1] === 'create')!;
    expect(create[1][create[1].indexOf('--head') + 1]).toBe('123-fix-the-thing');
    expect(create[1][create[1].indexOf('--body') + 1]).toContain('Fixes #123');
  });

  it('does not push when the hook moved HEAD', async () => {
    wireExec({ renameTo: 'x', headSha: 'b'.repeat(40), appendText: '' });
    const push = createPushAndCreatePr({ config: { personalOAuth: null } as never });
    await expect(
      push({
        runId: 'run-1',
        worktreePath: '/tmp/wt',
        branch: 'x',
        baseBranch: 'main',
        headSha: 'a'.repeat(40),
        card: mkCard(),
        project: { ...mkProject(), prePushHook: { enabled: true, command: 'true' } } as Project,
      }),
    ).rejects.toThrow(/moved HEAD/);
    const calls = mockExecFile.mock.calls as Array<[string, string[]]>;
    expect(calls.some(([cmd, a]) => cmd === 'git' && a[0] === 'push')).toBe(false);
  });

  it('records a rename made before the hook failed, and does not push', async () => {
    const headSha = 'a'.repeat(40);
    wireExec({ renameTo: '5-renamed', headSha, appendText: '', bashFails: true });
    const onBranchRenamed = vi.fn();
    const push = createPushAndCreatePr({ config: { personalOAuth: null } as never });
    await expect(
      push({
        runId: 'run-1',
        worktreePath: '/tmp/wt',
        branch: 'feature/x',
        baseBranch: 'main',
        headSha,
        card: mkCard(),
        project: { ...mkProject(), prePushHook: { enabled: true, command: 'x' } } as Project,
        onBranchRenamed,
      }),
    ).rejects.toThrow(/exit 1:\n[\s\S]*issue created[\s\S]*branch push denied/);
    expect(onBranchRenamed).toHaveBeenCalledWith('5-renamed');
    const calls = mockExecFile.mock.calls as Array<[string, string[]]>;
    expect(calls.some(([cmd, a]) => cmd === 'git' && a[0] === 'push')).toBe(false);
  });

  it('refuses the push when the rename cannot be recorded on the session', async () => {
    const headSha = 'a'.repeat(40);
    wireExec({ renameTo: '5-renamed', headSha, appendText: '' });
    const push = createPushAndCreatePr({ config: { personalOAuth: null } as never });
    await expect(
      push({
        runId: 'run-1',
        worktreePath: '/tmp/wt',
        branch: 'feature/x',
        baseBranch: 'main',
        headSha,
        card: mkCard(),
        project: { ...mkProject(), prePushHook: { enabled: true, command: 'x' } } as Project,
        onBranchRenamed: vi.fn().mockRejectedValue(new Error('branch 5-renamed already exists')),
      }),
    ).rejects.toThrow(/already exists/);
    const calls = mockExecFile.mock.calls as Array<[string, string[]]>;
    expect(calls.some(([cmd, a]) => cmd === 'git' && a[0] === 'push')).toBe(false);
  });

  it('adds the hook text to an existing PR body once', async () => {
    const headSha = 'a'.repeat(40);
    const prUrl = 'https://github.com/acme/proj/pull/3';
    const project = { ...mkProject(), prePushHook: { enabled: true, command: 'x' } } as Project;
    const args = {
      runId: 'run-1',
      worktreePath: '/tmp/wt',
      branch: 'feature/x',
      baseBranch: 'main',
      headSha,
      card: mkCard(),
      project,
    };
    const push = createPushAndCreatePr({ config: { personalOAuth: null } as never });

    wireExec({
      renameTo: 'feature/x',
      headSha,
      appendText: 'Fixes #3',
      existingPrUrl: prUrl,
      existingBody: 'Original body',
    });
    expect((await push(args)).prUrl).toBe(prUrl);
    let calls = mockExecFile.mock.calls as Array<[string, string[]]>;
    const edit = calls.find(([cmd, a]) => cmd === 'gh' && a[1] === 'edit')!;
    expect(edit[1]).toEqual([
      'pr',
      'edit',
      prUrl,
      '--body',
      `Original body\n\n${hookBodyBlock('Fixes #3')}`,
    ]);

    mockExecFile.mockReset();
    mockSpawn.mockReset();
    wireExec({
      renameTo: 'feature/x',
      headSha,
      appendText: 'Fixes #3',
      existingPrUrl: prUrl,
      existingBody: `Original body\n\n${hookBodyBlock('Fixes #3')}`,
    });
    await push(args);
    calls = mockExecFile.mock.calls as Array<[string, string[]]>;
    expect(calls.some(([cmd, a]) => cmd === 'gh' && a[1] === 'edit')).toBe(false);
  });

  it('skips the hook when it is disabled', async () => {
    wireExec({ renameTo: 'x', headSha: 'a'.repeat(40), appendText: '' });
    const push = createPushAndCreatePr({ config: { personalOAuth: null } as never });
    await push({
      runId: 'run-1',
      worktreePath: '/tmp/wt',
      branch: 'feature/x',
      baseBranch: 'main',
      headSha: 'a'.repeat(40),
      card: mkCard(),
      project: { ...mkProject(), prePushHook: { enabled: false, command: 'true' } } as Project,
    });
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

describe('the QA note of a PR body', () => {
  const args = (qaNote?: string | null) => ({
    runId: 'run-1',
    worktreePath: '/tmp/wt',
    branch: 'feature/x',
    baseBranch: 'main',
    headSha: 'a'.repeat(40),
    card: mkCard(),
    project: mkProject(),
    qaNote,
  });

  it('is part of a new body only when there is one', () => {
    expect(__test.buildPrDetails(args('## QA\nIt failed.'), [], '').body).toContain(
      '## QA\nIt failed.',
    );
    expect(__test.buildPrDetails(args(null), [], '').body).not.toContain('QA');
  });

  it('is replaced on later pushes and removed once QA no longer fails', () => {
    const first = mergeBodyBlock('Summary', 'finalize-qa', 'failed once');
    expect(first).toContain('failed once');
    const second = mergeBodyBlock(first, 'finalize-qa', 'failed twice');
    expect(second).toContain('failed twice');
    expect(second).not.toContain('failed once');
    expect(mergeBodyBlock(second, 'finalize-qa', null).trim()).toBe('Summary');
    expect(mergeBodyBlock('Summary', 'finalize-qa', null)).toBe('Summary');
  });
});

describe('mergeHookBodyBlock', () => {
  it('links a new issue whose reference is a prefix of one already in the body', () => {
    const body = `Summary\n\n${hookBodyBlock('Fixes #123')}`;
    expect(mergeHookBodyBlock(body, 'Fixes #12')).toBe(`Summary\n\n${hookBodyBlock('Fixes #12')}`);
    expect(mergeHookBodyBlock('Summary mentions Fixes #123', 'Fixes #12')).toBe(
      `Summary mentions Fixes #123\n\n${hookBodyBlock('Fixes #12')}`,
    );
  });

  it('leaves the body unchanged when the block already holds the same text', () => {
    const body = `Summary\n\n${hookBodyBlock('Fixes #3')}\n\nfooter`;
    expect(mergeHookBodyBlock(body, 'Fixes #3\n')).toBe(body);
  });

  it('replaces only the marked block and keeps text around it', () => {
    const body = `top\n${hookBodyBlock('old')}\nbottom`;
    expect(mergeHookBodyBlock(body, 'new')).toBe(`top\n${hookBodyBlock('new')}\nbottom`);
    expect(mergeHookBodyBlock('', 'x')).toBe(hookBodyBlock('x'));
  });
});
