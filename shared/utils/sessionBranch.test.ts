import { describe, expect, it } from 'vitest';
import { describeCheckout, switchableBranches, syncLabel } from './sessionBranch';

describe('syncLabel', () => {
  it('shows only the non-zero sides', () => {
    expect(syncLabel({ ahead: 2, behind: 1 })).toBe('↑2 ↓1');
    expect(syncLabel({ ahead: 3, behind: null })).toBe('↑3');
    expect(syncLabel({ ahead: 0, behind: 0 })).toBeNull();
    expect(syncLabel(null)).toBeNull();
  });
});

describe('switchableBranches', () => {
  it('lists local branches first and drops the current, default and target branches', () => {
    expect(
      switchableBranches({
        remote: [
          { name: 'main', isDefault: true },
          { name: 'release/2', isDefault: false },
          { name: 'feature/a', isDefault: false },
          { name: 'feature/b', isDefault: false },
        ],
        local: ['session-1', 'spike', 'main', 'feature/a'],
        current: 'session-1',
        target: 'release/2',
      }),
    ).toEqual([
      { name: 'spike', local: true },
      { name: 'feature/a', local: true },
      { name: 'feature/b', local: false },
    ]);
  });
});

describe('describeCheckout', () => {
  it('names the actual checkout and the followed branch when they differ', () => {
    expect(describeCheckout({ branch: 'main' }, 'agent-hub/s1')).toEqual({
      label: 'main',
      checkedOut: 'main',
      detached: false,
      shipping: 'agent-hub/s1',
    });
  });

  it('says Detached HEAD and keeps the followed branch', () => {
    expect(describeCheckout({ branch: null }, 'agent-hub/s1')).toEqual({
      label: 'Detached HEAD',
      checkedOut: null,
      detached: true,
      shipping: 'agent-hub/s1',
    });
  });

  it('falls back to the followed branch before the status loads', () => {
    expect(describeCheckout(null, 'agent-hub/s1')).toMatchObject({
      label: 'agent-hub/s1',
      shipping: null,
    });
  });
});
