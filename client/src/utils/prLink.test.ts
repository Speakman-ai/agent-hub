import { describe, expect, it } from 'vitest';
import { isOpenablePrUrl } from './prLink';

describe('isOpenablePrUrl', () => {
  it('opens web and native PR URLs, not local branch references', () => {
    expect(isOpenablePrUrl('https://github.com/o/r/pull/4')).toBe(true);
    expect(isOpenablePrUrl('/projects/agent-hub/pulls/12')).toBe(true);
    expect(isOpenablePrUrl('local-branch:main...agent-hub/dev/session-1')).toBe(false);
    expect(isOpenablePrUrl('//evil.example/x')).toBe(false);
    expect(isOpenablePrUrl(null)).toBe(false);
  });
});
