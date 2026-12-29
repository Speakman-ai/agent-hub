import { describe, expect, it, vi } from 'vitest';
import {
  issueReviewReadKey,
  resolveReviewReadKey,
  reviewReadKeyAllows,
} from './review-read-key.js';

const issue = (ttlMs = 1000) => issueReviewReadKey({ userId: 'u1', projectId: 'p1', ttlMs });

describe('review read key', () => {
  it('stops working when revoked or expired', () => {
    vi.useFakeTimers();
    try {
      const a = issue();
      const b = issue();
      a.revoke();
      expect(resolveReviewReadKey(a.token)).toBeNull();
      expect(resolveReviewReadKey(b.token)).toMatchObject({ userId: 'u1', projectId: 'p1' });
      vi.advanceTimersByTime(1000);
      expect(resolveReviewReadKey(b.token)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['GET', '/api/projects/p1/wiki/search', true],
    ['HEAD', '/api/projects/p1/board', true],
    ['GET', '/api/projects/p1/pulls/12', true],
    ['GET', '/api/projects/p1/pulls/12/preview/share-links', false],
    ['POST', '/api/projects/p1/wiki', false],
    ['GET', '/api/projects/p1', false],
    ['GET', '/api/projects/p1/wikis', false],
    ['GET', '/api/projects/p1/wiki/../export', false],
    ['GET', '/api/projects/p10/wiki', false],
    ['GET', '/api/sessions/s1/messages', false],
  ])('%s %s: %s', (method, url, allowed) => {
    const grant = resolveReviewReadKey(issue().token)!;
    expect(reviewReadKeyAllows(grant, method, url)).toBe(allowed);
  });
});
