import { describe, expect, it } from 'vitest';
import { isLikelyPagePort, localPreviewPort } from './desktopRunnerProtocol';

describe('localPreviewPort', () => {
  it('prefers the lowest port that looks like a page over debugger and ephemeral ports', () => {
    expect(localPreviewPort([5678, 8000, 59899, 4200], null)).toBe(4200);
    expect(localPreviewPort([5678, 8000, 59899], null)).toBe(8000);
    expect(localPreviewPort([9229, 3000], null)).toBe(3000);
  });

  it('falls back to the lowest port when none looks like a page, and to null when there are none', () => {
    expect(localPreviewPort([5678, 59899], null)).toBe(5678);
    expect(localPreviewPort([], null)).toBeNull();
  });

  it('only accepts the configured port when one is set', () => {
    expect(localPreviewPort([4200, 8000], 8000)).toBe(8000);
    expect(localPreviewPort([4200], 8000)).toBeNull();
  });

  it('classifies ports', () => {
    expect(isLikelyPagePort(4200)).toBe(true);
    expect(isLikelyPagePort(5678)).toBe(false);
    expect(isLikelyPagePort(59899)).toBe(false);
  });
});
