import { describe, expect, it } from 'vitest';
import {
  isQaHistoryEvent,
  qaHistoryFacts,
  refreshQaHistory,
  type QaHistoryEntry,
  type QaHistoryPage,
} from './qaHistory';

const entry = (id: string, at: number) => ({ id, at }) as QaHistoryEntry;
const page = (entries: QaHistoryEntry[], nextCursor: string | null, open: QaHistoryEntry[] = []) =>
  ({ open, entries, nextCursor }) satisfies QaHistoryPage;

describe('refreshQaHistory', () => {
  const before = page([entry('c', 3), entry('b', 2), entry('a', 1)], 'after-a');

  it('keeps older entries and their cursor behind a new first page', () => {
    const next = refreshQaHistory(before, page([entry('d', 4), entry('c', 3)], 'after-c'));
    expect(next.entries.map((e) => e.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(next.nextCursor).toBe('after-a');
  });

  it('starts over when the new page does not reach what was loaded', () => {
    const all = page([entry('c', 3), entry('b', 2), entry('a', 1)], null);
    const far = page([entry('g', 7), entry('f', 6), entry('e', 5)], '5_e');
    // `d` is on neither, so the cursor that leads to it has to stay.
    expect(refreshQaHistory(all, far)).toEqual(far);
    // An entry that got a new result since does not connect the two.
    const moved = page([entry('c', 8), entry('g', 7), entry('f', 6)], '6_f');
    expect(refreshQaHistory(all, moved)).toEqual(moved);
  });

  it('does not repeat one that is running again, or keep what is gone', () => {
    const again = refreshQaHistory(before, page([entry('c', 3)], 'after-c', [entry('b', 5)]));
    expect(again.entries.map((e) => e.id)).toEqual(['c', 'a']);
    expect(refreshQaHistory(before, page([entry('c', 3)], null)).entries).toHaveLength(1);
  });
});

it('counts passed cases only where the headline does not', () => {
  const counts = { casesPassed: 1, casesTotal: 2, fixRounds: 1 };
  expect(qaHistoryFacts({ ...counts, result: 'failed' })).toEqual([
    '1 of 2 cases passed',
    '1 fix round',
  ]);
  expect(qaHistoryFacts({ ...counts, result: 'passed' })).toEqual(['1 fix round']);
});

it('takes events about the project, and of qa_update only those about a video', () => {
  const video = { type: 'qa_update', action: 'video_updated', runId: 'r', projectId: 'p' };
  expect(isQaHistoryEvent(video, 'p')).toBe(true);
  expect(isQaHistoryEvent(video, 'other')).toBe(false);
  expect(isQaHistoryEvent({ ...video, action: 'plan_updated' }, 'p')).toBe(false);
  expect(isQaHistoryEvent({ type: 'finalize_qa_progress', run_id: 'r' }, 'p')).toBe(true);
});
