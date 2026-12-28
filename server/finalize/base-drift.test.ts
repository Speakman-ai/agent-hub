import { describe, it, expect, vi } from 'vitest';
import {
  collectBaseDriftFacts,
  evaluateBaseDrift,
  resolveBaseSha,
  type BaseDriftFacts,
  type CollisionInputs,
  type GitRunner,
} from './base-drift.js';

const HAZARDS = ['**/migrations/**'];
/** Evaluated with a trial merge that came out as `merge`. */
function evaluate(
  f: BaseDriftFacts,
  merge: CollisionInputs['merge'] = { kind: 'clean', tree: 't' },
) {
  return evaluateBaseDrift(f, { hazardPaths: HAZARDS, merge });
}

function facts(over: Partial<BaseDriftFacts> = {}): BaseDriftFacts {
  return {
    validatedBaseSha: 'base1',
    currentBaseSha: 'base2',
    basePaths: [],
    branchPaths: [],
    ...over,
  };
}

describe('evaluateBaseDrift', () => {
  it('clears when the run has no recorded base sha', () => {
    const out = evaluate(facts({ validatedBaseSha: null }));
    expect(out).toMatchObject({ kind: 'clear', reason: 'unknown_base' });
  });

  it('clears when the current base sha could not be resolved', () => {
    const out = evaluate(facts({ currentBaseSha: null }));
    expect(out).toMatchObject({ kind: 'clear', reason: 'unknown_base' });
  });

  it('clears when the base has not moved', () => {
    const out = evaluate(facts({ currentBaseSha: 'base1' }));
    expect(out).toMatchObject({ kind: 'clear', reason: 'no_drift' });
  });

  it('clears when the branch still merges cleanly, whatever folders and files it shares', () => {
    const paths = ['server/db.ts', 'server/a.ts'];
    const out = evaluate(facts({ basePaths: paths, branchPaths: ['server/db.ts', 'server/b.ts'] }));
    expect(out).toMatchObject({ kind: 'clear', reason: 'no_collision' });
  });

  // The failure this module exists for: two sequence-numbered files that
  // never share a filename, merge cleanly, and cannot coexist.
  it('goes stale when both sides add different migrations to one folder', () => {
    const out = evaluate(
      facts({
        basePaths: ['backend/jobs/migrations/0088_bar.py', 'backend/jobs/views.py'],
        branchPaths: ['backend/jobs/migrations/0088_foo.py', 'backend/jobs/urls.py'],
      }),
    );
    expect(out).toMatchObject({
      kind: 'stale',
      cause: 'hazard_path',
      overlap: ['backend/jobs/migrations/'],
    });
    expect(out.detail).toContain('base moved base1 → base2');
  });

  it('clears when the sides add migrations to different folders', () => {
    const out = evaluate(
      facts({ basePaths: ['jobs/migrations/1.py'], branchPaths: ['billing/migrations/1.py'] }),
    );
    expect(out.kind).toBe('clear');
  });

  it('goes stale on a conflict, and names a registry-only one as such', () => {
    const both = facts({ basePaths: ['server/db.ts'], branchPaths: ['server/db.ts'] });
    expect(evaluate(both, { kind: 'conflict', files: ['server/db.ts'] })).toMatchObject({
      kind: 'stale',
      cause: 'conflict',
      overlap: ['server/db.ts'],
    });
    expect(evaluate(both, { kind: 'additive', tree: 't', files: ['list.yaml'] })).toMatchObject({
      kind: 'stale',
      cause: 'registry',
      overlap: ['list.yaml'],
    });
  });

  it('falls back to files changed on both sides when the trial merge has no answer', () => {
    const unknown = { kind: 'unknown', detail: 'bad object' } as const;
    const same = facts({ basePaths: ['a/x.ts', 'a/y.ts'], branchPaths: ['a/x.ts'] });
    expect(evaluate(same, unknown)).toMatchObject({
      kind: 'stale',
      cause: 'same_file',
      overlap: ['a/x.ts'],
    });
    const folder = facts({ basePaths: ['a/y.ts'], branchPaths: ['a/x.ts'] });
    expect(evaluate(folder, unknown).kind).toBe('clear');
  });

  it('truncates the overlap list in the detail string', () => {
    const files = Array.from({ length: 7 }, (_, i) => `pkg/mod${i}/file.ts`);
    const out = evaluate(facts({ basePaths: files, branchPaths: files }), {
      kind: 'conflict',
      files,
    });
    expect(out.detail).toContain('+2 more');
  });
});

describe('collectBaseDriftFacts', () => {
  it('does no git work when there is no recorded base sha, but says so', async () => {
    const git = vi.fn<GitRunner>();
    const onWarn = vi.fn();
    const got = await collectBaseDriftFacts({
      baseBranch: 'main',
      validatedBaseSha: null,
      headSha: 'head1',
      git,
      onWarn,
    });
    expect(git).not.toHaveBeenCalled();
    expect(got.currentBaseSha).toBeNull();
    expect(onWarn).toHaveBeenCalledOnce();
    expect(onWarn.mock.calls[0][0]).toContain('base drift was NOT evaluated');
  });

  it('fetches and skips the diffs when the base has not moved', async () => {
    const git = vi.fn(async (args: string[]) =>
      args[0] === 'rev-parse' ? 'base1\n' : '',
    ) as unknown as GitRunner;
    const got = await collectBaseDriftFacts({
      baseBranch: 'main',
      validatedBaseSha: 'base1',
      headSha: 'head1',
      git,
    });
    expect(got.currentBaseSha).toBe('base1');
    expect(got.basePaths).toEqual([]);
    expect(evaluate(got)).toMatchObject({ reason: 'no_drift' });
  });

  it('diffs both sides against the recorded base when it moved', async () => {
    const calls: string[][] = [];
    const git: GitRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'rev-parse') return 'base2\n';
      if (args[0] === 'diff' && args[3] === 'base2') return 'a/one.py\na/two.py\n';
      if (args[0] === 'diff' && args[3] === 'head1') return 'a/three.py\n';
      return '';
    };
    const got = await collectBaseDriftFacts({
      baseBranch: 'main',
      validatedBaseSha: 'base1',
      headSha: 'head1',
      git,
    });
    expect(calls[0]).toEqual(['fetch', '--no-tags', 'origin', 'main']);
    expect(got.basePaths).toEqual(['a/one.py', 'a/two.py']);
    expect(got.branchPaths).toEqual(['a/three.py']);
    expect(evaluate(got).kind).toBe('clear');
  });

  it('fails open and warns when git throws', async () => {
    const onWarn = vi.fn();
    const git: GitRunner = async () => {
      throw new Error('fatal: could not read from remote');
    };
    const got = await collectBaseDriftFacts({
      baseBranch: 'main',
      validatedBaseSha: 'base1',
      headSha: 'head1',
      git,
      onWarn,
    });
    expect(onWarn).toHaveBeenCalledOnce();
    expect(evaluate(got)).toMatchObject({ kind: 'clear', reason: 'unknown_base' });
  });

  it('fails open when a diff throws after a successful fetch', async () => {
    const onWarn = vi.fn();
    const git: GitRunner = async (a) => {
      if (a[0] === 'rev-parse') return 'base2\n';
      if (a[0] === 'diff') throw new Error('bad object');
      return '';
    };
    const got = await collectBaseDriftFacts({
      baseBranch: 'main',
      validatedBaseSha: 'base1',
      headSha: 'head1',
      git,
      onWarn,
    });
    expect(onWarn).toHaveBeenCalledOnce();
    expect(evaluate(got)).toMatchObject({ kind: 'clear', reason: 'unknown_base' });
  });
});

describe('resolveBaseSha', () => {
  // Regression: reading `origin/<base>` after the rebase records whatever the
  // tip is NOW. If the base advanced between the rebase and that read, the run
  // records the newer sha, a later drift check reports `no_drift`, and stale
  // validation lands. The merge base of the validated HEAD and the base ref
  // cannot be raced that way.
  it('prefers the merge base of the validated head and the base ref', async () => {
    const calls: string[][] = [];
    const git: GitRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'merge-base') return 'base1\n';
      if (args[0] === 'rev-parse') return 'base2-advanced\n';
      return '';
    };

    const sha = await resolveBaseSha({
      worktreePath: '/tmp/wt',
      baseBranch: 'main',
      headSha: 'head1',
      git,
    });

    expect(sha).toBe('base1');
    expect(calls[0]).toEqual(['merge-base', 'head1', 'origin/main']);
  });

  it('falls back to the base tip when there is no remote-tracking ref', async () => {
    const git: GitRunner = async (args) => {
      if (args[0] === 'merge-base') throw new Error('not a valid object name');
      if (args[1] === 'origin/main') return 'base2\n';
      return '';
    };

    const sha = await resolveBaseSha({
      worktreePath: '/tmp/wt',
      baseBranch: 'main',
      headSha: 'head1',
      git,
    });

    expect(sha).toBe('base2');
  });

  it('warns when it falls back to the base tip, which can be raced', async () => {
    const onWarn = vi.fn();
    const git: GitRunner = async (args) => {
      if (args[0] === 'merge-base') throw new Error('not a valid object name');
      if (args[1] === 'origin/main') return 'base2\n';
      return '';
    };

    await resolveBaseSha({ worktreePath: '/tmp/wt', baseBranch: 'main', git, onWarn });

    expect(onWarn).toHaveBeenCalledOnce();
    expect(onWarn.mock.calls[0][0]).toContain('fell back to the origin/main tip');
  });

  // A gate that silently cannot read its baseline looks exactly like a clean
  // pass. The log line is the only evidence it was inert for that run.
  it('warns loudly when nothing resolves', async () => {
    const onWarn = vi.fn();
    const git: GitRunner = async () => {
      throw new Error('fatal: not a git repository');
    };

    const sha = await resolveBaseSha({ worktreePath: '/tmp/wt', baseBranch: 'main', git, onWarn });

    expect(sha).toBeNull();
    expect(onWarn).toHaveBeenCalledOnce();
    const message = onWarn.mock.calls[0][0] as string;
    expect(message).toContain('base drift will NOT be evaluated');
    expect(message).toContain('merge-base failed: fatal: not a git repository');
  });

  it('returns null when nothing resolves, so the drift check fails open', async () => {
    const git: GitRunner = async () => {
      throw new Error('fatal: not a git repository');
    };

    const sha = await resolveBaseSha({ worktreePath: '/tmp/wt', baseBranch: 'main', git });
    expect(sha).toBeNull();
    expect(evaluate({ ...facts(), validatedBaseSha: sha })).toMatchObject({
      kind: 'clear',
      reason: 'unknown_base',
    });
  });
});
