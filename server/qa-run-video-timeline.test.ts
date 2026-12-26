import { describe, expect, it } from 'vitest';
import { buildQaRunVideoTimeline, parseQaRunVideoEvents } from './qa-run-video-timeline.js';

const S = 1000;
const one = [{ startedAt: 100 * S, durationMs: 60 * S }];

describe('buildQaRunVideoTimeline', () => {
  it('runs a case from the first action after the previous verdict to its own', () => {
    const { cases, durationMs } = buildQaRunVideoTimeline(one, {
      actions: [
        [101 * S, 102 * S],
        [104 * S, 105 * S],
        [120 * S, 121 * S],
      ],
      verdicts: [
        { caseId: 'a', at: 110 * S },
        { caseId: 'b', at: 125 * S },
      ],
    });
    expect(durationMs).toBe(60 * S);
    expect(cases).toEqual([
      { caseId: 'a', ranges: [{ startMs: 1 * S, endMs: 10 * S }] },
      { caseId: 'b', ranges: [{ startMs: 20 * S, endMs: 25 * S }] },
    ]);
  });

  it('gives a case judged again another range, and verdicts posted together the same start', () => {
    const { cases } = buildQaRunVideoTimeline(one, {
      actions: [
        [101 * S, 102 * S],
        [130 * S, 131 * S],
      ],
      verdicts: [
        { caseId: 'b', at: 110 * S },
        { caseId: 'a', at: 111 * S },
        { caseId: 'b', at: 135 * S },
      ],
    });
    expect(cases).toEqual([
      {
        caseId: 'b',
        ranges: [
          { startMs: 1 * S, endMs: 10 * S },
          { startMs: 30 * S, endMs: 35 * S },
        ],
      },
      { caseId: 'a', ranges: [{ startMs: 1 * S, endMs: 11 * S }] },
    ]);
  });

  it('marks quiet stretches, with a margin around each action', () => {
    const { pauses } = buildQaRunVideoTimeline(one, {
      actions: [
        [101 * S, 102 * S],
        // Too close to the one before to be worth skipping.
        [105 * S, 106 * S],
        [120 * S, 140 * S],
      ],
      verdicts: [],
    });
    expect(pauses).toEqual([
      { startMs: 7.5 * S, endMs: 19.5 * S },
      { startMs: 41.5 * S, endMs: 60 * S },
    ]);
  });

  it('places times over several parts, whatever lies between them', () => {
    const parts = [
      // Its last frame is held over the start of the next.
      { startedAt: 100 * S, durationMs: 11 * S },
      { startedAt: 110 * S, durationMs: 10 * S },
      { startedAt: 200 * S, durationMs: 10 * S },
    ];
    const { cases, durationMs } = buildQaRunVideoTimeline(parts, {
      actions: [
        [110 * S, 111 * S],
        [150 * S, 151 * S],
        [202 * S, 203 * S],
      ],
      verdicts: [
        { caseId: 'a', at: 115 * S },
        { caseId: 'unseen', at: 160 * S },
        { caseId: 'c', at: 205 * S },
      ],
    });
    expect(durationMs).toBe(31 * S);
    expect(cases).toEqual([
      { caseId: 'a', ranges: [{ startMs: 11 * S, endMs: 16 * S }] },
      { caseId: 'c', ranges: [{ startMs: 23 * S, endMs: 26 * S }] },
    ]);
  });

  it('has nothing to say without a video or readable events', () => {
    expect(buildQaRunVideoTimeline([], { actions: [[1, 2]], verdicts: [] })).toEqual({
      cases: [],
      pauses: [],
      durationMs: 0,
    });
    expect(parseQaRunVideoEvents('nope')).toEqual({ actions: [], verdicts: [] });
  });
});
