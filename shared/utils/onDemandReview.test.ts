import { describe, expect, it } from 'vitest';
import {
  askToFixOnDemandPrompt,
  findingLocation,
  formatElapsed,
  isOnDemandReviewEvent,
  onDemandResultSummary,
  onDemandReviewAvailability,
  parseOnDemandReviewMetadata,
  type OnDemandReviewSummary,
} from './onDemandReview';

const desktop = {
  runner_kind: 'desktop',
  runner_machine_id: 'm1',
  runner_online: true,
  owner_user_id: 'u1',
};

function review(over: Partial<OnDemandReviewSummary> = {}): OnDemandReviewSummary {
  return {
    id: 'r1',
    sessionId: 's1',
    status: 'approved',
    verdict: 'approved',
    startedAt: 0,
    endedAt: 1,
    baseBranch: 'main',
    headSha: null,
    message: null,
    baseNote: null,
    ranOn: null,
    changedFileCount: 1,
    partial: false,
    changesInProgress: false,
    findings: [],
    ...over,
  };
}

describe('onDemandReviewAvailability', () => {
  it('shows for the owner in the desktop app on the session machine', () => {
    expect(
      onDemandReviewAvailability(desktop, {
        surface: 'web',
        currentUserId: 'u1',
        clientMachineId: 'm1',
      }),
    ).toEqual({ show: true, disabledReason: null });
  });

  it('hides on web from another machine or a plain browser', () => {
    expect(
      onDemandReviewAvailability(desktop, {
        surface: 'web',
        currentUserId: 'u1',
        clientMachineId: 'm2',
      }).show,
    ).toBe(false);
    expect(
      onDemandReviewAvailability(desktop, {
        surface: 'web',
        currentUserId: 'u1',
        clientMachineId: null,
      }).show,
    ).toBe(false);
  });

  it('hides for someone who is not the owner', () => {
    expect(
      onDemandReviewAvailability(desktop, {
        surface: 'web',
        currentUserId: 'u2',
        clientMachineId: 'm1',
      }).show,
    ).toBe(false);
    expect(
      onDemandReviewAvailability(desktop, { surface: 'mobile', currentUserId: 'u2' }).show,
    ).toBe(false);
  });

  it('on mobile shows only while the machine is online', () => {
    expect(
      onDemandReviewAvailability(desktop, { surface: 'mobile', currentUserId: 'u1' }).show,
    ).toBe(true);
    expect(
      onDemandReviewAvailability(
        { ...desktop, runner_online: false },
        { surface: 'mobile', currentUserId: 'u1' },
      ).show,
    ).toBe(false);
  });

  it('disables on web when the machine is known offline', () => {
    const a = onDemandReviewAvailability(
      { ...desktop, runner_online: false },
      { surface: 'web', currentUserId: 'u1', clientMachineId: 'm1' },
    );
    expect(a.show).toBe(true);
    expect(a.disabledReason).toMatch(/not connected/);
  });

  it('shows for a local-server session with a folder', () => {
    const ctx = { surface: 'web' as const, currentUserId: null, localServer: true };
    expect(onDemandReviewAvailability({ worktree_path: '/w' }, ctx).show).toBe(true);
    expect(onDemandReviewAvailability({ use_worktree: 0 }, ctx).show).toBe(true);
    expect(onDemandReviewAvailability({ use_worktree: 1 }, ctx).show).toBe(false);
  });

  it('hides for a session a cloud Hub runs', () => {
    expect(
      onDemandReviewAvailability(
        { worktree_path: '/w', owner_user_id: 'u1' },
        { surface: 'web', currentUserId: 'u1', clientMachineId: 'm1', localServer: false },
      ).show,
    ).toBe(false);
  });
});

describe('result text', () => {
  it('summarizes each status', () => {
    expect(onDemandResultSummary(review())).toBe('Approved');
    expect(
      onDemandResultSummary(
        review({
          status: 'changes_requested',
          findings: [{ id: 'f', path: 'a', lineStart: 1, lineEnd: 1, severity: 5, body: 'x' }],
        }),
      ),
    ).toBe('1 finding');
    expect(onDemandResultSummary(review({ status: 'no_changes' }))).toBe('No changes');
    expect(onDemandResultSummary(review({ status: 'failed', message: 'boom' }))).toBe(
      'Failed: boom',
    );
    expect(onDemandResultSummary(review({ status: 'cancelled' }))).toBe('Cancelled');
  });

  it('formats elapsed time', () => {
    expect(formatElapsed(42_000)).toBe('0:42');
    expect(formatElapsed(3_903_000)).toBe('1:05:03');
  });
});

describe('askToFixOnDemandPrompt', () => {
  it('names the severity, file and line and quotes the body', () => {
    const f = {
      id: 'f',
      path: 'src/a.ts',
      lineStart: 12,
      lineEnd: 14,
      severity: 6,
      body: 'Bad\nthing',
    };
    expect(askToFixOnDemandPrompt(f)).toBe(
      'Fix this on-demand review finding (severity 6/10) in `src/a.ts` at line 12:\n\n> Bad\n> thing\n',
    );
    expect(findingLocation(f)).toBe('src/a.ts:12-14');
  });
});

describe('parsing', () => {
  it('reads the review from a note and ignores other metadata', () => {
    const meta = JSON.stringify({ kind: 'on_demand_review', review: review() });
    expect(parseOnDemandReviewMetadata(meta)?.id).toBe('r1');
    expect(parseOnDemandReviewMetadata('{"kind":"other"}')).toBeNull();
    expect(parseOnDemandReviewMetadata('not json')).toBeNull();
    expect(
      isOnDemandReviewEvent({ type: 'on_demand_review', sessionId: 's1', review: review() }),
    ).toBe(true);
  });
});
