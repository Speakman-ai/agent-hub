import { describe, expect, it } from 'vitest';
import { nextTourState, partsToAutoStart, stepsForParts } from './tourState';
import { MAIN_TOUR } from './tours';
import type { StoredTourState } from './types';

const noProject = { hasProject: false };
const withProject = { hasProject: true };

function stored(partial: Partial<StoredTourState>): StoredTourState {
  return { tourId: 'main', status: 'completed', version: 1, completedParts: [], ...partial };
}

describe('main tour parts', () => {
  it('runs part A only for a user with no project', () => {
    const parts = partsToAutoStart(MAIN_TOUR, undefined, noProject);
    expect(parts).toEqual(['a']);
    expect(stepsForParts(MAIN_TOUR, parts).map((s) => s.id)).toEqual([
      'welcome',
      'projects',
      'done',
    ]);
  });

  it('runs part B the first time a project opens after part A', () => {
    const afterA = nextTourState(MAIN_TOUR, undefined, ['a'], 'completed')!;
    expect(afterA).toMatchObject({ status: 'completed', completedParts: ['a'] });
    expect(partsToAutoStart(MAIN_TOUR, afterA, noProject)).toEqual([]);
    const parts = partsToAutoStart(MAIN_TOUR, afterA, withProject);
    expect(parts).toEqual(['b']);
    expect(stepsForParts(MAIN_TOUR, parts).map((s) => s.id)).toEqual([
      'new-session',
      'composer',
      'finalize',
      'board',
      'connections',
    ]);
    const afterB = nextTourState(MAIN_TOUR, afterA, parts, 'completed')!;
    expect(afterB.completedParts).toEqual(['a', 'b']);
    expect(partsToAutoStart(MAIN_TOUR, afterB, withProject)).toEqual([]);
  });

  it('runs the whole tour in one go when a project exists', () => {
    const parts = partsToAutoStart(MAIN_TOUR, undefined, withProject);
    expect(parts).toEqual(['a', 'b']);
    expect(stepsForParts(MAIN_TOUR, parts).map((s) => s.id)).toEqual(
      MAIN_TOUR.steps.map((s) => s.id),
    );
  });

  it('skipping in part A dismisses part B too', () => {
    const dismissed = nextTourState(MAIN_TOUR, undefined, ['a'], 'dismissed')!;
    expect(dismissed).toMatchObject({ status: 'dismissed', completedParts: [] });
    expect(partsToAutoStart(MAIN_TOUR, dismissed, withProject)).toEqual([]);
  });

  it('shows the tour again after a version bump', () => {
    const bumped = { ...MAIN_TOUR, version: MAIN_TOUR.version + 1 };
    const old = stored({ status: 'dismissed', version: MAIN_TOUR.version });
    expect(partsToAutoStart(MAIN_TOUR, old, withProject)).toEqual([]);
    expect(partsToAutoStart(bumped, old, withProject)).toEqual(['a', 'b']);
    const oldDone = stored({ completedParts: ['a', 'b'] });
    expect(partsToAutoStart(bumped, oldDone, noProject)).toEqual(['a']);
    expect(nextTourState(bumped, oldDone, ['a'], 'completed')).toMatchObject({
      version: bumped.version,
      completedParts: ['a'],
    });
  });

  it('stores nothing when the app stopped the run', () => {
    expect(nextTourState(MAIN_TOUR, undefined, ['a'], 'aborted')).toBeNull();
  });
});

describe('main tour content', () => {
  it('matches the guide map: one anchor per step, welcome and done centered', () => {
    expect(MAIN_TOUR.steps.map((s) => [s.id, s.part, s.anchor ?? null])).toEqual([
      ['welcome', 'a', null],
      ['projects', 'a', 'project-switcher'],
      ['new-session', 'b', 'new-session'],
      ['composer', 'b', 'chat-composer'],
      ['finalize', 'b', 'session-automation'],
      ['board', 'b', 'board-nav'],
      ['connections', 'b', 'settings'],
      ['done', 'a', null],
    ]);
    expect(MAIN_TOUR.steps[0].body).toBe(
      'Agent Hub runs AI coding agents on your projects. 60-second tour.',
    );
    expect(MAIN_TOUR.steps[7].desktopBody).toBe('Replay this any time from Help > Replay Tour.');
  });
});
