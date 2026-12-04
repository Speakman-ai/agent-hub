import { describe, expect, it } from 'vitest';
import {
  DESKTOP_RUNNER_CAPABILITIES,
  parseHubToRunnerFrame,
  parseRunnerToHubFrame,
} from './desktopRunnerProtocol';

const frame = {
  type: 'review-diff',
  requestId: 'r1',
  sessionId: 's1',
  remoteProjectId: 'p1',
  baseBranch: 'main',
};

describe('review-diff scope', () => {
  it('keeps the working-tree scope and drops unknown values', () => {
    const wt = parseHubToRunnerFrame({ ...frame, scope: 'working_tree' });
    expect(wt.ok && wt.frame).toMatchObject({ scope: 'working_tree' });
    const other = parseHubToRunnerFrame({ ...frame, scope: 'everything' });
    expect(other.ok && 'scope' in other.frame).toBe(false);
  });

  it('advertises the capability', () => {
    expect(DESKTOP_RUNNER_CAPABILITIES).toContain('review-working-tree');
  });

  it('carries the base note on a result', () => {
    const parsed = parseRunnerToHubFrame({
      type: 'review-diff-result',
      requestId: 'r1',
      sessionId: 's1',
      ok: true,
      diff: {
        baseSha: 'a'.repeat(40),
        headSha: 'b'.repeat(40),
        changedFiles: [],
        unifiedDiff: '',
        omittedFileCount: 0,
        omittedFiles: [],
        baseNote: 'Could not fetch main.',
      },
    });
    expect(parsed.ok && parsed.frame).toMatchObject({
      diff: { baseNote: 'Could not fetch main.' },
    });
  });
});
