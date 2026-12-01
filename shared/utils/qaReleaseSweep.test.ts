import { describe, expect, it } from 'vitest';
import {
  parseReleaseSweepSettingsForm,
  releaseSweepCountsText,
  releaseSweepFailures,
  releaseSweepHeading,
  releaseSweepSkipText,
  releaseSweepTargetRows,
} from './qaReleaseSweep';

describe('release sweep display helpers', () => {
  it('formats counts, headings, and skip lines', () => {
    expect(
      releaseSweepCountsText({ counts: { checked: 3, passed: 2, failed: 1, skipped: 4 } }),
    ).toBe('3 checked · 2 passed · 1 failed · 4 skipped');
    expect(releaseSweepHeading({ environment: 'staging', deploymentRef: 'a'.repeat(40) })).toBe(
      'staging · aaaaaaa',
    );
    expect(releaseSweepHeading({ environment: 'dev', deploymentRef: null })).toBe('dev');
    expect(releaseSweepSkipText({ featureId: 'w', name: 'Wiki', reason: 'token_budget' })).toBe(
      'Wiki: token budget ran out',
    );
    expect(
      releaseSweepSkipText({
        featureId: 'w',
        name: 'Wiki',
        reason: 'blocked',
        detail: 'login wall',
      }),
    ).toBe('Wiki: blocked (login wall)');
  });

  it('picks fail and needs-change features as failures', () => {
    const f = (featureId: string, verdict: 'pass' | 'fail' | 'needs_change' | null) => ({
      featureId,
      name: featureId,
      caseId: featureId,
      verdict,
      actual: '',
      screenshotArtifactIds: [],
      findingCardId: null,
    });
    expect(
      releaseSweepFailures({
        features: [f('a', 'pass'), f('b', 'fail'), f('c', 'needs_change'), f('d', null)],
      }).map((x) => x.featureId),
    ).toEqual(['b', 'c']);
  });
});

describe('parseReleaseSweepSettingsForm', () => {
  const base = { autoFix: false, featureCap: '20', tokenBudget: '3,000,000', targets: [] };

  it('parses numbers with separators', () => {
    expect(parseReleaseSweepSettingsForm(base)).toEqual({
      ok: true,
      input: { autoFix: false, featureCap: 20, tokenBudget: 3_000_000, targets: [] },
    });
  });

  it('rejects bad caps, budgets, and enabled targets without a URL', () => {
    expect(parseReleaseSweepSettingsForm({ ...base, featureCap: '0' }).ok).toBe(false);
    expect(parseReleaseSweepSettingsForm({ ...base, tokenBudget: '10' }).ok).toBe(false);
    expect(
      parseReleaseSweepSettingsForm({
        ...base,
        targets: [{ environment: 'staging', enabled: true, targetUrl: ' ' }],
      }),
    ).toEqual({ ok: false, error: 'Set a target URL for staging before turning it on.' });
    expect(
      parseReleaseSweepSettingsForm({
        ...base,
        targets: [{ environment: 'staging', enabled: false, targetUrl: 'ftp://x' }],
      }).ok,
    ).toBe(false);
  });
});

describe('releaseSweepTargetRows', () => {
  it('merges saved targets with known deploy environments', () => {
    expect(
      releaseSweepTargetRows({
        environments: ['production', 'staging'],
        targets: [{ environment: 'staging', enabled: true, targetUrl: 'https://s' }],
      }),
    ).toEqual([
      { environment: 'production', enabled: false, targetUrl: '' },
      { environment: 'staging', enabled: true, targetUrl: 'https://s' },
    ]);
  });
});
