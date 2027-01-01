import { describe, expect, it } from 'vitest';
import { findingState, statusOfState, type ScanStatus } from './security-finding-state.js';

const SCANS: ScanStatus[] = ['open', 'fixed', 'dismissed'];

describe('findingState', () => {
  it('is what the scans say where no fix is tracked', () => {
    for (const scans of SCANS) {
      expect(findingState(scans, null)).toBe(scans);
      expect(statusOfState(findingState(scans, null))).toBe(scans);
    }
  });

  it.each([
    ['open', null, false, 'open'],
    ['open', null, true, 'fix_in_progress'],
    ['open', 'code', false, 'fix_unverified'],
    ['open', 'live_site', true, 'fix_unverified'],
    ['fixed', 'live_site', false, 'fix_unverified'],
    ['fixed', 'code', false, 'fixed'],
    ['fixed', null, true, 'fixed'],
    ['dismissed', 'live_site', true, 'dismissed'],
  ] as const)('scans say %s, merged fix %s, in work %s: %s', (scans, merged, inWork, state) => {
    expect(findingState(scans, { merged, inWork })).toBe(state);
  });

  it('is listed under Open until the fix is confirmed', () => {
    expect(statusOfState('fix_in_progress')).toBe('open');
    expect(statusOfState('fix_unverified')).toBe('open');
  });
});
