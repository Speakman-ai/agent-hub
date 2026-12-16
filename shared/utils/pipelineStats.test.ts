import { describe, expect, it } from 'vitest';
import { formatShare, shareOf } from './pipelineStats';

describe('pipeline share formatting', () => {
  it('returns null for an empty whole', () => {
    expect(shareOf(3, 0)).toBeNull();
    expect(shareOf(1, 4)).toBe(0.25);
  });

  it('rounds large shares and keeps a decimal on small ones', () => {
    expect(formatShare(null)).toBe('n/a');
    expect(formatShare(0)).toBe('0%');
    expect(formatShare(1)).toBe('100%');
    expect(formatShare(163 / 448)).toBe('36%');
    expect(formatShare(0.042)).toBe('4.2%');
  });
});
