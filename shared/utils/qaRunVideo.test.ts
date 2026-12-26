import { describe, expect, it } from 'vitest';
import {
  formatQaVideoTime,
  locateQaVideoTime,
  parseQaRunVideoPrefs,
  QA_RUN_VIDEO_TEXT,
  qaRunVideoFileName,
  qaRunVideoPath,
  qaRunVideoScreen,
  qaRunVideoStatus,
  qaRunVideoTries,
  qaRunVideoUrlsExpired,
  qaVideoCaseAt,
  qaVideoCaseStart,
  qaVideoPauseAt,
  qaVideoSkippedText,
  qaVideoTimeAt,
  skipQaVideoPauses,
  type QaRunVideoCase,
} from './qaRunVideo.js';

const parts = [
  { startMs: 0, durationMs: 1000 },
  { startMs: 1000, durationMs: 500 },
  { startMs: 1500, durationMs: 2000 },
];
const range = (startMs: number, endMs: number) => ({ startMs, endMs });

describe('times across the parts', () => {
  it.each([
    [0, 0, 0],
    [999, 0, 999],
    // Where two parts meet is the start of the later one.
    [1000, 1, 0],
    [1499, 1, 499],
    [1500, 2, 0],
    [3500, 2, 2000],
    [9999, 2, 2000],
    [-5, 0, 0],
  ])('%i ms is in part %i at %i ms', (time, part, offsetMs) => {
    expect(locateQaVideoTime(parts, time)).toEqual({ part, offsetMs });
    expect(qaVideoTimeAt(parts, { part, offsetMs })).toBe(Math.min(Math.max(0, time), 3500));
  });

  it('never leaves a part whose file is longer than its stated length', () => {
    expect(qaVideoTimeAt(parts, { part: 0, offsetMs: 1020 })).toBe(1000);
  });

  it('has no position in a video without parts', () => {
    expect(locateQaVideoTime([], 5)).toBeNull();
    expect(qaVideoTimeAt([], { part: 0, offsetMs: 5 })).toBe(0);
  });
});

describe('pauses', () => {
  it('goes on at the end of a pause, also past a part boundary and at the end of the video', () => {
    const pauses = [range(200, 600), range(900, 1600), range(3000, 3500)];
    expect(skipQaVideoPauses(pauses, 100)).toBe(100);
    expect(skipQaVideoPauses(pauses, 200)).toBe(600);
    expect(skipQaVideoPauses(pauses, 599)).toBe(600);
    expect(skipQaVideoPauses(pauses, 600)).toBe(600);
    expect(locateQaVideoTime(parts, skipQaVideoPauses(pauses, 950))).toEqual({
      part: 2,
      offsetMs: 100,
    });
    expect(skipQaVideoPauses(pauses, 3400)).toBe(3500);
  });

  it('takes pauses that touch or overlap as one, in any order', () => {
    const pauses = [range(300, 500), range(100, 300), range(400, 700), range(800, 900)];
    expect(qaVideoPauseAt(pauses, 150)).toEqual(range(100, 700));
    expect(qaVideoPauseAt(pauses, 699)).toEqual(range(100, 700));
    expect(qaVideoPauseAt(pauses, 750)).toBeNull();
    expect(qaVideoPauseAt(pauses, 800)).toEqual(range(800, 900));
    expect(qaVideoPauseAt([], 0)).toBeNull();
  });
});

describe('where a case is', () => {
  const at = (...ranges: QaRunVideoCase['ranges']) =>
    qaVideoCaseStart({ cases: [{ caseId: 'a', ranges }] }, 'a');

  it('jumps to what led to the final verdict', () => {
    expect(at({ ...range(10, 20), verdict: 'pass' })).toBe(10);
    // Judged differently before: that is not the result people see.
    expect(at({ ...range(10, 20), verdict: 'fail' }, { ...range(50, 60), verdict: 'pass' })).toBe(
      50,
    );
    // The same verdict posted again, to add a screenshot.
    expect(
      at(
        { ...range(10, 20), verdict: 'pass' },
        { ...range(50, 60), verdict: 'fail' },
        { ...range(60, 70), verdict: 'fail' },
      ),
    ).toBe(50);
    expect(at(range(10, 20), range(50, 60))).toBe(50);
  });

  it('has nowhere to jump for a case that was not recorded', () => {
    expect(at()).toBeNull();
    expect(qaVideoCaseStart({ cases: [] }, 'a')).toBeNull();
  });

  it('names the case at a time, the one jumped to first when several share it', () => {
    const cases = [
      { caseId: 'a', ranges: [range(0, 100), range(300, 400)] },
      { caseId: 'b', ranges: [range(0, 120)] },
    ];
    expect(qaVideoCaseAt({ cases }, 50)).toBe('a');
    expect(qaVideoCaseAt({ cases }, 50, 'b')).toBe('b');
    expect(qaVideoCaseAt({ cases }, 110, 'a')).toBe('b');
    expect(qaVideoCaseAt({ cases }, 350)).toBe('a');
    expect(qaVideoCaseAt({ cases }, 200)).toBeNull();
  });
});

describe('what people read', () => {
  it('formats times', () => {
    expect([0, 65_999, 3_725_000, -4].map(formatQaVideoTime)).toEqual([
      '0:00',
      '1:05',
      '1:02:05',
      '0:00',
    ]);
    expect(qaVideoSkippedText(12_400)).toBe('Skipped 12s without activity');
    expect(qaVideoSkippedText(75_000)).toBe('Skipped 1m 15s without activity');
  });

  it('says what there is of a video', () => {
    const status = (state: 'recording' | 'saving' | 'ready' | 'none' | 'expired', reason = '') =>
      qaRunVideoStatus({ state, reason: reason || null });
    expect(status('ready')).toMatchObject({ kind: 'watch', text: 'Watch video' });
    expect(status('saving')).toMatchObject({ kind: 'busy', text: 'Saving video' });
    expect(status('recording')).toMatchObject({ kind: 'busy', text: 'Saving video' });
    expect(qaRunVideoStatus({ state: 'recording', reason: null }, false)).toMatchObject({
      text: 'Recording video',
    });
    expect(status('none', 'The encoder broke.')).toEqual({
      kind: 'missing',
      text: 'No video',
      detail: 'The encoder broke.',
    });
    expect(status('expired')?.detail).toMatch(/limited time/);
    // From before runs were recorded.
    expect(status('none')).toBeNull();
  });

  it('labels the tries only when there are two', () => {
    expect(qaRunVideoTries({ qaRunId: 'a' })).toEqual([{ runId: 'a', label: null }]);
    expect(qaRunVideoTries({ qaRunId: 'a', recheckQaRunId: 'b' })).toEqual([
      { runId: 'a', label: 'First try' },
      { runId: 'b', label: 'Second try' },
    ]);
    expect(qaRunVideoTries({ qaRunId: null })).toEqual([]);
    expect(qaRunVideoTries(null)).toEqual([]);
  });

  it('names downloads and builds the address', () => {
    const video = (n: number) => ({ runId: '0123456789', parts: Array(n).fill({}) });
    expect(qaRunVideoFileName(video(1), 0)).toBe('qa-run-01234567.webm');
    expect(qaRunVideoFileName(video(2), 1)).toBe('qa-run-01234567-part-2.webm');
    expect(qaRunVideoPath('my app', { planId: 'p', runId: 'r&1' })).toBe(
      '/projects/my%20app/qa?plan=p&run=r%261',
    );
    expect(qaRunVideoPath('a', { planId: 'p', runId: 'r', caseId: 'c' })).toMatch(/&case=c$/);
  });
});

it('reads stored preferences, whatever is in there', () => {
  const standard = { speed: 1, skipPauses: true };
  for (const raw of [null, '', 'nope', 'null', '{"speed":3,"skipPauses":"x"}']) {
    expect(parseQaRunVideoPrefs(raw)).toEqual(standard);
  }
  expect(parseQaRunVideoPrefs('{"speed":4,"skipPauses":false}')).toEqual({
    speed: 4,
    skipPauses: false,
  });
});

it('asks for new links a little before the old ones end', () => {
  expect(qaRunVideoUrlsExpired({ urlsExpireAt: null }, 0)).toBe(false);
  expect(qaRunVideoUrlsExpired({ urlsExpireAt: 100_000 }, 0)).toBe(false);
  expect(qaRunVideoUrlsExpired({ urlsExpireAt: 100_000 }, 50_000)).toBe(true);
});

describe('what an open player shows', () => {
  const video = (over: object) => ({ video: { state: 'ready', reason: null, ...over } }) as any;

  it.each([
    [undefined, { kind: 'busy', text: 'Loading the video' }],
    [{ problem: 'failed' }, { kind: 'failed', text: 'The video could not be loaded.' }],
    [{ problem: 'missing' }, { kind: 'message', text: QA_RUN_VIDEO_TEXT.unavailable }],
    [video({ state: 'saving' }), { kind: 'busy', text: 'Saving video' }],
    [video({ state: 'none' }), { kind: 'message', text: 'No video' }],
    [video({ state: 'none', reason: 'Why.' }), { kind: 'message', text: 'No video. Why.' }],
  ] as const)('entry %#', (entry, shown) => {
    expect(qaRunVideoScreen(entry as any, true)).toEqual(shown);
  });

  it('is the video once it is ready', () => {
    const entry = video({});
    expect(qaRunVideoScreen(entry, true)).toEqual({ kind: 'play', video: entry.video });
  });
});
