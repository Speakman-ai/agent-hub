import { describe, expect, it } from 'vitest';
import { formatLocalShipRef, localShipUrl, parseLocalShipUrl } from './localShipRef';

describe('local ship reference', () => {
  it('round-trips base and head', () => {
    const url = localShipUrl('epic/target', 'agent-hub/dev/session-1');
    expect(parseLocalShipUrl(url)).toEqual({
      baseBranch: 'epic/target',
      headBranch: 'agent-hub/dev/session-1',
    });
  });

  it('rejects other URLs and malformed references', () => {
    expect(parseLocalShipUrl('https://github.com/o/r/pull/1')).toBeNull();
    expect(parseLocalShipUrl('local-branch:...head')).toBeNull();
    expect(parseLocalShipUrl('local-branch:main...')).toBeNull();
    expect(parseLocalShipUrl(null)).toBeNull();
  });

  it('formats as base <- head', () => {
    expect(formatLocalShipRef('local-branch:main...feature')).toBe('main <- feature');
    expect(formatLocalShipRef('https://github.com/o/r/pull/1')).toBeNull();
  });
});
