import { describe, expect, it } from 'vitest';
import { epicHasRunningSessions } from './epicRunning.js';

describe('epicHasRunningSessions', () => {
  const epic = { id: 'e1', manager_session_id: 'mgr' };
  const cards = [
    { epic_id: 'e1', session_id: 'w1' },
    { epic_id: 'e2', session_id: 'other' },
    { epic_id: 'e1', session_id: null },
  ];

  it('is true while a ticket session in the epic has a live turn', () => {
    expect(epicHasRunningSessions(epic, cards, { w1: {} })).toBe(true);
  });

  it('is true while the manager session runs', () => {
    expect(epicHasRunningSessions(epic, [], { mgr: {} })).toBe(true);
  });

  it('ignores sessions from other epics and idle epics', () => {
    expect(epicHasRunningSessions(epic, cards, { other: {} })).toBe(false);
    expect(epicHasRunningSessions(epic, cards, {})).toBe(false);
    expect(epicHasRunningSessions(null, cards, { w1: {} })).toBe(false);
  });
});
