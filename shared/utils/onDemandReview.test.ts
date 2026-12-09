import { diffOnlyReviewLabel } from './finalizeTimeline.js';
import { describe, expect, it } from 'vitest';
import {
  askToFixAllOnDemandPrompt,
  askToFixOnDemandPrompt,
  findingLocation,
  formatElapsed,
  isOnDemandReviewEvent,
  onDemandEngineChoices,
  onDemandResultSummary,
  onDemandReviewAvailability,
  onDemandReviewNotes,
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
    expect(onDemandResultSummary(review({ status: 'failed', message: 'boom' }))).toBe('Failed');
    expect(onDemandResultSummary(review({ status: 'cancelled' }))).toBe('Cancelled');
  });

  it('shows a failure reason once, and no diff notes for a review that did not run', () => {
    const failed = review({
      status: 'failed',
      message: 'Codex could not start on Ryans-MBP.',
      partial: true,
      changesInProgress: true,
      baseNote: 'base note',
    });
    const lines = [onDemandResultSummary(failed), ...onDemandReviewNotes(failed)];
    expect(lines.filter((l) => l.includes('Codex could not start'))).toHaveLength(1);
    expect(onDemandReviewNotes(failed)).toEqual(['Codex could not start on Ryans-MBP.']);
    expect(onDemandReviewNotes(review({ status: 'changes_requested', partial: true }))).toEqual([
      'Part of the diff was too large to include; the reviewer covered what fit.',
    ]);
  });

  it('says when the reviewer read only the diff, in the Finalize words', () => {
    expect(
      onDemandReviewNotes(review({ status: 'approved', diffOnly: 'no_access', partial: true })),
    ).toEqual([
      diffOnlyReviewLabel('no_access'),
      'Part of the diff was too large to include; the reviewer covered what fit.',
    ]);
    expect(
      onDemandReviewNotes(review({ status: 'changes_requested', diffOnly: 'reads_failed' })),
    ).toEqual([diffOnlyReviewLabel('reads_failed')]);
    expect(onDemandReviewNotes(review({ status: 'approved', diffOnly: null }))).toEqual([]);
    expect(onDemandReviewNotes(review({ status: 'approved' }))).toEqual([]);
    expect(
      onDemandReviewNotes(review({ status: 'failed', message: 'boom', diffOnly: 'no_access' })),
    ).toEqual(['boom']);
  });

  it('offers other engines only for a review that failed on its engine', () => {
    expect(
      onDemandEngineChoices(review({ status: 'failed', engineChoices: ['claude-code'] })),
    ).toEqual(['claude-code']);
    expect(onDemandEngineChoices(review({ status: 'failed', engineChoices: [] }))).toEqual([]);
    expect(onDemandEngineChoices(review({ status: 'failed' }))).toBeNull();
    expect(
      onDemandEngineChoices(review({ status: 'approved', engineChoices: ['claude-code'] })),
    ).toBeNull();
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

describe('askToFixAllOnDemandPrompt', () => {
  const f = (id: string, severity: number | null, path: string | null, body: string) => ({
    id,
    path,
    lineStart: path ? 3 : null,
    lineEnd: null,
    severity,
    body,
  });

  it('lists every finding in one message, most severe first, unrated last', () => {
    const text = askToFixAllOnDemandPrompt([
      f('a', 3, 'a.ts', 'Low'),
      f('b', null, null, 'General\nnote'),
      f('c', 8, 'c.ts', 'High'),
      f('d', 3, 'd.ts', 'Also low'),
    ]);
    expect(text).toBe(
      'Fix these 4 on-demand review findings:\n\n' +
        '1. Finding (severity 8/10) in `c.ts` at line 3:\n\n   > High\n\n' +
        '2. Finding (severity 3/10) in `a.ts` at line 3:\n\n   > Low\n\n' +
        '3. Finding (severity 3/10) in `d.ts` at line 3:\n\n   > Also low\n\n' +
        '4. Finding:\n\n   > General\n   > note\n',
    );
  });

  it('uses the single-finding wording for one finding', () => {
    const one = f('a', 5, 'a.ts', 'X');
    expect(askToFixAllOnDemandPrompt([one])).toBe(askToFixOnDemandPrompt(one));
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
