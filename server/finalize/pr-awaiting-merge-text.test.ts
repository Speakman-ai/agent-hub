import { describe, expect, it } from 'vitest';
import { localShipUrl } from '../../shared/utils/localShipRef.js';
import { prAwaitingMergeText, type PrWaitReason } from './pr-merge-intent.js';

const PR = '/projects/p1/pulls/7';
const HINT = 'turn on auto-merge on the PR page to have it merge by itself.';

describe('prAwaitingMergeText', () => {
  it.each<[PrWaitReason, string | null]>([
    [{ kind: 'manual_merge' }, null],
    [{ kind: 'person_push' }, null],
    [{ kind: 'turn_error' }, 'Check that the work is complete first'],
    [{ kind: 'blocked', detail: 'review required' }, 'fix that first'],
  ])('$kind says how to turn auto-merge on', (reason, prerequisite) => {
    const text = prAwaitingMergeText(reason, PR);
    expect(text.endsWith(HINT)).toBe(true);
    if (prerequisite) expect(text).toContain(prerequisite);
  });

  it('gives no instructions while auto-merge is still on', () => {
    expect(prAwaitingMergeText({ kind: 'checks_pending' }, PR)).not.toContain(HINT);
  });

  it('does not point at a PR page when the branch shipped to a local repo', () => {
    const text = prAwaitingMergeText({ kind: 'manual_merge' }, localShipUrl('main', 'feat'));
    expect(text).not.toContain('PR page');
  });
});
