import { describe, expect, it } from 'vitest';
import { evaluateBaseDrift } from './base-drift.js';
import { BASE_DRIFT_RULES_PATH, type BaseDriftRules } from './base-drift-rules.js';
import {
  approvalMayStand,
  decideBaseDriftAction,
  DEFAULT_BASE_DRIFT_HAZARD_PATHS,
  parseBaseDriftPatch,
  resolveBaseDriftPolicy,
} from './base-drift-policy.js';

function stale(basePaths: string[], branchPaths: string[]) {
  const outcome = evaluateBaseDrift({
    validatedBaseSha: 'b1',
    currentBaseSha: 'b2',
    basePaths,
    branchPaths,
  });
  if (outcome.kind !== 'stale') throw new Error(`expected stale, got ${outcome.reason}`);
  return outcome;
}

describe('resolveBaseDriftPolicy', () => {
  it('defaults to full with the default hazard globs', () => {
    expect(resolveBaseDriftPolicy(undefined)).toEqual({
      mode: 'full',
      reuseJobs: [],
      hazardPaths: [...DEFAULT_BASE_DRIFT_HAZARD_PATHS],
      mergeCheckJobs: [],
      autoUpdatePrs: false,
    });
  });

  it('carries merge-check jobs and auto-update through', () => {
    expect(
      resolveBaseDriftPolicy({ mergeCheckJobs: ['backend-checks', ' '], autoUpdatePrs: true }),
    ).toMatchObject({ mergeCheckJobs: ['backend-checks'], autoUpdatePrs: true });
  });

  it('reads an unknown mode as full so a bad value never relaxes the gate', () => {
    expect(resolveBaseDriftPolicy({ mode: 'nope' as never }).mode).toBe('full');
  });

  it('honors an explicitly empty hazard list', () => {
    expect(resolveBaseDriftPolicy({ mode: 'fast', hazardPaths: [] }).hazardPaths).toEqual([]);
  });
});

describe('decideBaseDriftAction', () => {
  const sameDir = stale(['app/views/a.py'], ['app/views/b.py']);

  it('full re-runs everything', () => {
    const action = decideBaseDriftAction(sameDir, resolveBaseDriftPolicy({ mode: 'full' }));
    expect(action).toMatchObject({ kind: 'rerun_full', reason: 'policy_full' });
  });

  it('off proceeds without re-validation', () => {
    const action = decideBaseDriftAction(sameDir, resolveBaseDriftPolicy({ mode: 'off' }));
    expect(action.kind).toBe('proceed');
  });

  it('fast reuses the listed jobs on a same-directory overlap', () => {
    const action = decideBaseDriftAction(
      sameDir,
      resolveBaseDriftPolicy({ mode: 'fast', reuseJobs: ['e2e'] }),
    );
    expect(action.kind === 'rerun_fast' && action.keeps('e2e', {})).toBe(true);
    expect(action.kind === 'rerun_fast' && action.keeps('unit', {})).toBe(false);
  });

  it('fast escalates to full when both sides changed the same file', () => {
    const action = decideBaseDriftAction(
      stale(['app/views/a.py'], ['app/views/a.py']),
      resolveBaseDriftPolicy({ mode: 'fast', reuseJobs: ['e2e'] }),
    );
    expect(action).toMatchObject({ kind: 'rerun_full', reason: 'same_file' });
  });

  it('explains a fast fallback so kept jobs re-running does not look inverted', () => {
    const sameFile = decideBaseDriftAction(
      stale(['app/views/a.py'], ['app/views/a.py']),
      resolveBaseDriftPolicy({ mode: 'fast', reuseJobs: ['e2e'] }),
    );
    expect(sameFile).toMatchObject({
      fastFallbackNote:
        'Fast mode re-ran every job: the base branch and this branch both changed app/views/a.py.',
    });

    const hazard = decideBaseDriftAction(
      stale(['jobs/migrations/0088_foo.py'], ['jobs/migrations/0088_bar.py']),
      resolveBaseDriftPolicy({ mode: 'fast', reuseJobs: ['e2e'] }),
    );
    expect(hazard.kind === 'rerun_full' && hazard.fastFallbackNote).toContain(
      'the overlapping changes touch jobs/migrations/0088_bar.py, jobs/migrations/0088_foo.py',
    );

    const full = decideBaseDriftAction(sameDir, resolveBaseDriftPolicy({ mode: 'full' }));
    expect(full.kind === 'rerun_full' && full.fastFallbackNote).toBeFalsy();
  });

  it('fast escalates to full on the sibling-migration collision', () => {
    const action = decideBaseDriftAction(
      stale(['jobs/migrations/0088_foo.py'], ['jobs/migrations/0088_bar.py']),
      resolveBaseDriftPolicy({ mode: 'fast', reuseJobs: ['e2e'] }),
    );
    expect(action).toMatchObject({ kind: 'rerun_full', reason: 'hazard_path' });
  });

  it('ignores hazard paths that are not on the overlapping ground', () => {
    const action = decideBaseDriftAction(
      stale(['app/views/a.py', 'billing/migrations/0001.py'], ['app/views/b.py']),
      resolveBaseDriftPolicy({ mode: 'fast', reuseJobs: ['e2e'] }),
    );
    expect(action.kind).toBe('rerun_fast');
  });

  it('fast with no reuse jobs behaves like full', () => {
    const action = decideBaseDriftAction(sameDir, resolveBaseDriftPolicy({ mode: 'fast' }));
    expect(action).toMatchObject({ kind: 'rerun_full', reason: 'no_reuse_jobs' });
  });
});

describe('decideBaseDriftAction with repo rules', () => {
  const fast = resolveBaseDriftPolicy({ mode: 'fast' });
  const rules: BaseDriftRules = {
    version: 1,
    registries: [{ path: 'docs/list.yaml', jobs: ['list-check'] }],
    jobs: [{ job: 'test', matrix: { suite: 'web' }, inputs: ['web/**'] }],
  };

  it('re-runs only the registry jobs when nothing else overlaps', () => {
    const action = decideBaseDriftAction(
      stale(['docs/list.yaml', 'api/a.ts'], ['docs/list.yaml', 'web/b.ts']),
      fast,
      rules,
    );
    if (action.kind !== 'rerun_fast') throw new Error(action.kind);
    expect(action.keeps('list-check', {})).toBe(false);
    expect(action.keeps('test', { suite: 'api' })).toBe(true);
    expect(approvalMayStand(action)).toBe(true);
  });

  it('re-runs everything when a source file changed on both sides next to a registry', () => {
    const both = ['docs/list.yaml', 'api/a.ts'];
    const action = decideBaseDriftAction(stale(both, both), fast, rules);
    expect(action).toMatchObject({ kind: 'rerun_full', reason: 'same_file' });
    expect(approvalMayStand(action)).toBe(false);
  });

  it('keeps a job whose inputs main left alone, matching its matrix', () => {
    const action = decideBaseDriftAction(stale(['api/a.ts'], ['api/b.ts']), fast, rules);
    if (action.kind !== 'rerun_fast') throw new Error(action.kind);
    expect(action.keeps('test', { suite: 'web' })).toBe(true);
    expect(action.keeps('test', { suite: 'api' })).toBe(false);
    expect(decideBaseDriftAction(stale(['web/a.ts'], ['web/b.ts']), fast, rules)).toMatchObject({
      reason: 'no_reuse_jobs',
    });
  });

  it('trusts no rule after main changed the rules', () => {
    const paths = [BASE_DRIFT_RULES_PATH, 'docs/list.yaml'];
    expect(decideBaseDriftAction(stale(paths, ['docs/list.yaml']), fast, rules)).toMatchObject({
      reason: 'rules_changed',
    });
  });
});

describe('parseBaseDriftPatch', () => {
  it('accepts null as a clear', () => {
    expect(parseBaseDriftPatch(null)).toEqual({ ok: true, value: null });
  });

  it('trims and dedupes lists', () => {
    expect(parseBaseDriftPatch({ mode: 'fast', reuseJobs: [' e2e ', 'e2e', ''] })).toEqual({
      ok: true,
      value: { mode: 'fast', reuseJobs: ['e2e'] },
    });
  });

  it('accepts merge-check jobs and the auto-update flag', () => {
    expect(
      parseBaseDriftPatch({ mergeCheckJobs: ['backend-checks', 'frontend'], autoUpdatePrs: true }),
    ).toEqual({
      ok: true,
      value: { mergeCheckJobs: ['backend-checks', 'frontend'], autoUpdatePrs: true },
    });
    expect(parseBaseDriftPatch({ autoUpdatePrs: 'yes' }).ok).toBe(false);
    expect(parseBaseDriftPatch({ mergeCheckJobs: 'backend-checks' }).ok).toBe(false);
  });

  it('rejects an unknown mode and non-string lists', () => {
    expect(parseBaseDriftPatch({ mode: 'sometimes' }).ok).toBe(false);
    expect(parseBaseDriftPatch({ reuseJobs: [1] }).ok).toBe(false);
    expect(parseBaseDriftPatch([]).ok).toBe(false);
  });
});
