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

describe('review branches', () => {
  it('advertises the capability and keeps strictBase only when true', () => {
    expect(DESKTOP_RUNNER_CAPABILITIES).toContain('review-branches');
    const strict = parseHubToRunnerFrame({ ...frame, strictBase: true });
    expect(strict.ok && strict.frame).toMatchObject({ strictBase: true });
    const loose = parseHubToRunnerFrame({ ...frame, strictBase: 'yes' });
    expect(loose.ok && 'strictBase' in loose.frame).toBe(false);
  });

  it('refuses an unsafe base branch on a review diff', () => {
    expect(parseHubToRunnerFrame({ ...frame, baseBranch: '--upload-pack=x' }).ok).toBe(false);
    expect(parseHubToRunnerFrame({ ...frame, baseBranch: 'a..b' }).ok).toBe(false);
  });

  it('parses a branch list request and its answer, dropping unsafe names', () => {
    const req = parseHubToRunnerFrame({
      type: 'review-branches',
      requestId: 'r1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      query: '  rel ',
    });
    expect(req.ok && req.frame).toEqual({
      type: 'review-branches',
      requestId: 'r1',
      sessionId: 's1',
      remoteProjectId: 'p1',
      query: 'rel',
    });
    const res = parseRunnerToHubFrame({
      type: 'review-branches-result',
      requestId: 'r1',
      sessionId: 's1',
      ok: true,
      branches: [
        {
          name: 'release/2.3',
          local: false,
          remote: true,
          remotes: ['upstream', '--bad'],
          committedAt: 10,
        },
        { name: '-evil', local: true, remote: false, committedAt: 1 },
        { name: 'x y', local: true },
        { name: 'wip', local: true, remote: false, committedAt: 'soon' },
      ],
    });
    expect(res.ok && res.frame).toMatchObject({
      branches: [
        {
          name: 'release/2.3',
          local: false,
          remote: true,
          remotes: ['upstream'],
          committedAt: 10,
        },
        { name: 'wip', local: true, remote: false, committedAt: null },
      ],
    });
    const failed = parseRunnerToHubFrame({
      type: 'review-branches-result',
      requestId: 'r1',
      sessionId: 's1',
      ok: false,
      code: 'no_worktree',
      message: 'No worktree.',
    });
    expect(failed.ok && failed.frame).toMatchObject({ ok: false, code: 'no_worktree' });
  });

  it('keeps the base source on a diff result', () => {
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
        baseSource: 'remote',
        baseRemote: 'upstream',
      },
    });
    expect(parsed.ok && parsed.frame).toMatchObject({
      diff: { baseSource: 'remote', baseRemote: 'upstream' },
    });
    const bad = parseRunnerToHubFrame({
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
        baseRemote: '--evil',
      },
    });
    expect(bad.ok && 'baseRemote' in (bad.frame as { diff: object }).diff).toBe(false);
  });
});
