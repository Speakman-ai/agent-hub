import { describe, it, expect } from 'vitest';
import { buildEvidenceView, type VerificationGateRecord } from './verificationEvidenceView';

const ev = (
  featureId: string,
  result: 'pass' | 'fail' | 'unverifiable',
  id = `ev-${featureId}`,
) => ({
  id,
  featureId,
  featureName: featureId.toUpperCase(),
  proof: ['recorded proof'],
  result,
  commitSha: 'abc',
  note: null,
  artifactId: 'a',
  artifactUrl: '/api/x',
  createdAt: '2026-11-30',
});

describe('buildEvidenceView', () => {
  it('returns null without a gate', () => {
    expect(buildEvidenceView(null)).toBeNull();
  });

  it('maps feature states and labels unverified changes', () => {
    const gate: VerificationGateRecord = {
      status: 'needs_verification',
      skipReason: null,
      message: '',
      evidence: [],
      features: [
        {
          featureId: 'a',
          featureName: 'A',
          proof: ['map proof'],
          changedPaths: [],
          state: 'passed',
          latest: ev('a', 'pass'),
        },
        {
          featureId: 'b',
          featureName: 'B',
          proof: [],
          changedPaths: [],
          state: 'missing',
          latest: null,
        },
        {
          featureId: 'c',
          featureName: 'C',
          proof: [],
          changedPaths: [],
          state: 'stale',
          latest: ev('c', 'pass'),
        },
      ],
    };
    const view = buildEvidenceView(gate)!;
    expect(view.items.map((i) => i.state)).toEqual(['passed', 'unverified', 'stale']);
    expect(view.items[0].proof).toEqual(['map proof']);
    expect(view.items[2].proof).toEqual(['recorded proof']);
    expect(view.headline).toBe('1 changed feature unverified');
    expect(view.skipLine).toBeNull();
  });

  it('shows recorded evidence and one skip line when skipped', () => {
    const view = buildEvidenceView({
      status: 'skipped',
      skipReason: 'no_worktree',
      message: 'Verification skipped: this session has no worktree.',
      features: [],
      evidence: [ev('a', 'fail', 'new'), ev('a', 'pass', 'old')],
    })!;
    expect(view.skipLine).toMatch(/no worktree/);
    expect(view.items).toHaveLength(1);
    expect(view.items[0].state).toBe('failed');
    expect(view.unverifiedCount).toBe(0);
  });

  it('hides the panel when verification does not apply and nothing was recorded', () => {
    for (const skipReason of [
      'no_preview',
      'no_feature_map',
      'no_worktree',
      'no_mapped_changes',
      'shipped',
    ]) {
      expect(
        buildEvidenceView({
          status: 'skipped',
          skipReason,
          message: 'Verification skipped.',
          features: [],
          evidence: [],
        }),
      ).toBeNull();
    }
  });

  it('keeps the skip line for a setup problem someone should fix', () => {
    for (const skipReason of ['feature_map_invalid', 'base_unresolved']) {
      const view = buildEvidenceView({
        status: 'skipped',
        skipReason,
        message: 'Verification skipped: broken.',
        features: [],
        evidence: [],
      })!;
      expect(view.skipLine).toBe('Verification skipped: broken.');
      expect(view.items).toHaveLength(0);
    }
  });

  it('shows unverifiable features as not verifiable, never failed', () => {
    const feature = (featureId: string, state: 'passed' | 'unverifiable') => ({
      featureId,
      featureName: featureId.toUpperCase(),
      proof: [],
      changedPaths: [],
      state,
      latest: ev(featureId, state === 'passed' ? 'pass' : 'unverifiable'),
    });
    const mixed = buildEvidenceView({
      status: 'passed',
      skipReason: null,
      message: '',
      evidence: [],
      features: [feature('a', 'passed'), feature('b', 'unverifiable')],
    })!;
    expect(mixed.items.map((i) => i.stateLabel)).toEqual(['Passed', 'Not verifiable here']);
    expect(mixed.headline).toBe('1 passed, 1 not verifiable here');
    expect(mixed.tone).toBe('ok');
    const only = buildEvidenceView({
      status: 'skipped',
      skipReason: 'shipped',
      message: 'Verification skipped: this commit already shipped through Finalize.',
      evidence: [ev('b', 'unverifiable')],
      features: [],
    })!;
    expect(only.items[0].state).toBe('unverifiable');
    expect(only.headline).toBe('1 not verifiable here');
    expect(only.tone).toBe('muted');
  });
});
