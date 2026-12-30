import { describe, expect, it } from 'vitest';
import type { CollisionCause } from './base-drift.js';
import { BASE_DRIFT_RULES_PATH, type BaseDriftRules } from './base-drift-rules.js';
import {
  decideBaseDriftAction,
  DEFAULT_BASE_DRIFT_HAZARD_PATHS,
  parseBaseDriftPatch,
  resolveBaseDriftPolicy,
} from './base-drift-policy.js';

function stale(cause: CollisionCause, overlap: string[], basePaths = overlap) {
  return {
    kind: 'stale' as const,
    cause,
    overlap,
    basePaths,
    branchPaths: overlap,
    detail: 'moved',
  };
}

describe('resolveBaseDriftPolicy', () => {
  it('defaults to full with the default hazard globs', () => {
    expect(resolveBaseDriftPolicy(undefined)).toEqual({
      mode: 'full',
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
  const fast = resolveBaseDriftPolicy({ mode: 'fast' });
  const rules: BaseDriftRules = {
    version: 1,
    registries: [
      { path: 'docs/list.yaml', jobs: ['list-check'], merge: 'additive' },
      { path: 'docs/other.yaml', jobs: ['other-check'], merge: 'additive' },
    ],
    cleanMergeJobs: [],
  };
  const registry = stale('registry', ['docs/list.yaml']);

  it('full re-runs everything, off proceeds', () => {
    expect(decideBaseDriftAction(registry, resolveBaseDriftPolicy(null), rules)).toMatchObject({
      kind: 'rerun_full',
      reason: 'policy_full',
    });
    const off = resolveBaseDriftPolicy({ mode: 'off' });
    expect(decideBaseDriftAction(registry, off).kind).toBe('proceed');
  });

  it('fast re-runs only the jobs of the registries that conflicted', () => {
    const action = decideBaseDriftAction(registry, fast, rules);
    if (action.kind !== 'rerun_fast') throw new Error(action.kind);
    expect(['list-check', 'other-check', 'test'].filter((job) => !action.keeps(job))).toEqual([
      'list-check',
    ]);
  });

  it.each(['conflict', 'mechanical', 'same_file'] as const)(
    'fast re-runs everything on a %s',
    (cause) => {
      expect(decideBaseDriftAction(stale(cause, ['app/a.py']), fast, rules)).toMatchObject({
        kind: 'rerun_full',
        reason: 'conflict',
        fastFallbackNote:
          'Fast mode re-ran every job: the base branch and this branch conflict in app/a.py.',
      });
    },
  );

  it('fast re-runs everything on a shared migrations folder', () => {
    expect(decideBaseDriftAction(stale('hazard_path', ['jobs/migrations/']), fast)).toMatchObject({
      kind: 'rerun_full',
      reason: 'hazard_path',
      fastFallbackNote:
        'Fast mode re-ran every job: the base branch and this branch both changed jobs/migrations/.',
    });
  });

  it('trusts no rule after main changed the rules', () => {
    const outcome = stale('registry', ['docs/list.yaml'], [BASE_DRIFT_RULES_PATH]);
    expect(decideBaseDriftAction(outcome, fast, rules)).toMatchObject({ reason: 'rules_changed' });
  });
});

describe('parseBaseDriftPatch', () => {
  it('accepts null as a clear', () => {
    expect(parseBaseDriftPatch(null)).toEqual({ ok: true, value: null });
  });

  it('trims and dedupes lists', () => {
    expect(parseBaseDriftPatch({ mode: 'fast', hazardPaths: [' e2e ', 'e2e', ''] })).toEqual({
      ok: true,
      value: { mode: 'fast', hazardPaths: ['e2e'] },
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

  it('ignores a field older clients still send', () => {
    expect(parseBaseDriftPatch({ mode: 'fast', reuseJobs: ['e2e'] })).toEqual({
      ok: true,
      value: { mode: 'fast' },
    });
  });

  it('rejects an unknown mode and non-string lists', () => {
    expect(parseBaseDriftPatch({ mode: 'sometimes' }).ok).toBe(false);
    expect(parseBaseDriftPatch({ hazardPaths: [1] }).ok).toBe(false);
    expect(parseBaseDriftPatch([]).ok).toBe(false);
  });
});
