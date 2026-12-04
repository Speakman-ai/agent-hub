import { describe, expect, it } from 'vitest';
import { describeFinalizeFailureReason } from './finalizeFailureReason';

describe('describeFinalizeFailureReason', () => {
  it('reads an unavailable reviewer model as infrastructure, not the change', () => {
    const text = String(describeFinalizeFailureReason('reviewer_model_unavailable'));
    expect(text).toContain("reviewer's model was unavailable");
    expect(text).toContain('not a problem with your code');
    expect(text).not.toMatch(/[–—]/);
  });
});
