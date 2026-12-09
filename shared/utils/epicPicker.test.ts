import { describe, expect, it } from 'vitest';
import { isEpicDone, pickableEpics } from './epicPicker';

const epics = [
  { id: 'a', state: 'in_progress' },
  { id: 'b', state: 'done' },
  { id: 'c', state: 'not_started' },
  { id: 'd' },
];

describe('pickableEpics', () => {
  it('drops Done epics', () => {
    expect(pickableEpics(epics).map((e) => e.id)).toEqual(['a', 'c', 'd']);
  });

  it('keeps a Done epic that is the current selection', () => {
    expect(pickableEpics(epics, 'b').map((e) => e.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(pickableEpics(epics, new Set(['b'])).map((e) => e.id)).toContain('b');
    expect(pickableEpics(epics, [null, undefined]).map((e) => e.id)).not.toContain('b');
  });

  it('handles missing input', () => {
    expect(pickableEpics(null)).toEqual([]);
    expect(pickableEpics(undefined, 'x')).toEqual([]);
  });

  it('isEpicDone reads state only', () => {
    expect(isEpicDone({ state: 'done' })).toBe(true);
    expect(isEpicDone({ state: 'in_progress' })).toBe(false);
    expect(isEpicDone(null)).toBe(false);
  });
});
