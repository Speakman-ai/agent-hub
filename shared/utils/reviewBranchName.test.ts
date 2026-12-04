import { describe, expect, it } from 'vitest';
import { isReviewBranchName, reviewBranchNameProblem } from './reviewBranchName';
import {
  filterReviewBranches,
  onDemandBaseLabel,
  onDemandReviewLabel,
  reviewBranchWhere,
} from './onDemandReview';

describe('reviewBranchNameProblem', () => {
  it.each(['main', 'release/2.3', 'feature/x-y_z', 'v1.2.3', 'a/b/c'])('accepts %j', (name) => {
    expect(reviewBranchNameProblem(name)).toBeNull();
    expect(isReviewBranchName(name)).toBe(true);
  });

  it.each([
    '',
    '-x',
    '--upload-pack=touch /tmp/x',
    'a..b',
    'has space',
    'tab\there',
    'nl\nhere',
    'bell\u0007',
    'del\u007f',
    'x.lock',
    'a/b.lock/c',
    '.hidden',
    'a/.b',
    'end.',
    '/lead',
    'trail/',
    'a//b',
    'a@{1}',
    '@',
    'HEAD',
    'a~1',
    'a^',
    'a:b',
    'a?',
    'a*',
    'a[b',
    'a\\b',
    'x'.repeat(201),
  ])('refuses %j', (name) => {
    expect(reviewBranchNameProblem(name)).not.toBeNull();
  });

  it('refuses non-strings', () => {
    expect(reviewBranchNameProblem(7)).not.toBeNull();
    expect(reviewBranchNameProblem(null)).not.toBeNull();
  });
});

describe('branch labels', () => {
  it('names the base and where it came from', () => {
    expect(onDemandBaseLabel({ baseBranch: 'release/2.3', baseSource: 'remote' })).toBe(
      'against release/2.3 (origin)',
    );
    expect(onDemandBaseLabel({ baseBranch: 'wip', baseSource: 'local' })).toBe(
      'against wip (local only)',
    );
    expect(
      onDemandBaseLabel({
        baseBranch: 'release/3.0',
        baseSource: 'remote',
        baseRemote: 'upstream',
      }),
    ).toBe('against release/3.0 (upstream)');
    expect(onDemandBaseLabel({ baseBranch: 'main', baseSource: null })).toBe('against main');
    expect(onDemandBaseLabel({ baseBranch: null })).toBe('');
  });

  it('shows the remembered branch on the button unless it is the default', () => {
    expect(onDemandReviewLabel(null)).toBe('Review');
    expect(onDemandReviewLabel('release/2.3')).toBe('Review against release/2.3');
    expect(onDemandReviewLabel('main', 'main')).toBe('Review');
  });

  it('says which remotes have a listed branch, never assuming origin', () => {
    expect(reviewBranchWhere({ local: false, remote: true, remotes: ['upstream'] })).toBe(
      'upstream',
    );
    expect(reviewBranchWhere({ local: true, remote: true, remotes: ['origin', 'upstream'] })).toBe(
      'origin, upstream',
    );
    expect(reviewBranchWhere({ local: false, remote: true, remotes: [] })).toBe('remote');
    expect(reviewBranchWhere({ local: true, remote: false, remotes: [] })).toBe('local only');
  });

  it('filters case-insensitively', () => {
    const list = [{ name: 'Release/2.3' }, { name: 'main' }];
    expect(filterReviewBranches(list, 'rel')).toEqual([{ name: 'Release/2.3' }]);
    expect(filterReviewBranches(list, '  ')).toEqual(list);
  });
});
