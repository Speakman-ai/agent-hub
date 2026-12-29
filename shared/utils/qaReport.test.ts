import { describe, expect, it } from 'vitest';
import {
  QA_REPORT_DEFINITIONS,
  QA_REPORT_GROUPS,
  isEmptyQaReport,
  qaReportAdvice,
  qaReportDetails,
  qaReportDuration,
  qaReportGroupLabel,
  qaReportNumbers,
  qaReportOutageText,
  qaReportShare,
  type QaReport,
} from './qaReport.js';

const none = { medianMs: null, slowestTenthMs: null, longestMs: null, count: 0 };
const report = (over: Partial<QaReport> = {}): QaReport => ({
  ...{ days: 30, from: 0, to: 1, mode: 'advisory', partial: false },
  ...{ tested: 40, passed: 36, failed: 2, couldNotTest: 2, nothingToTest: 5 },
  reasons: [{ reason: 'login', changes: 2 }],
  outages: [],
  ...{ caught: 6, caughtUnchecked: 0, wrong: 1, wrongChanges: 1, unsettled: 0 },
  ...{ flaky: 0, testData: 0, missed: 1, missedJudged: 1 },
  ...{ waited: none, fixing: none, startUp: none, testing: none, catches: [] },
  ...over,
});
const advice = (over: Partial<QaReport> = {}) => qaReportAdvice(report(over));

describe('the advice', () => {
  it('finds Required reasonable when no rule speaks against it', () => {
    expect(advice()).toEqual({
      required: true,
      text: 'Required looks reasonable: QA gave a result for 38 of 40 changes (95%), with 1 wrong finding and 1 missed.',
    });
    expect(advice({ mode: 'required' })!.text).toMatch(/^Required still looks reasonable/);
  });

  it.each([
    ['too few changes', { tested: 19, passed: 19, failed: 0, couldNotTest: 0 }, /only 19 changes/],
    [
      'QA often cannot test',
      { couldNotTest: 5, passed: 33 },
      /could not test 5 of 40 changes \(13%\).* QA could not sign in\./,
    ],
    ['wrong findings', { wrongChanges: 2 }, /not there in 2 of 38 changes \(5%\)/],
    [
      'misses',
      { missed: 4, missedJudged: 4 },
      /marked 4 of 38 changes \(11%\) with a result as missed/,
    ],
  ])('stays on Advisory with %s', (_what, over, why) => {
    const found = advice(over)!;
    expect(found.required).toBe(false);
    expect(found.text).toMatch(/^Stay on Advisory: /);
    expect(found.text).toMatch(why);
    expect(advice({ ...over, mode: 'required' })!.text).toMatch(/^Advisory fits better for now: /);
  });

  it('allows up to each limit, and the minimum itself', () => {
    expect(advice({ couldNotTest: 4, passed: 34 })!.required).toBe(true);
    const twenty = { tested: 20, passed: 20, failed: 0, couldNotTest: 0 };
    expect(advice({ ...twenty, wrongChanges: 1, missed: 9, missedJudged: 2 })!.required).toBe(true);
  });

  it('gives none with QA off, or when the reader sees only a part', () => {
    expect(advice({ mode: 'off' })).toBeNull();
    expect(advice({ partial: true })).toBeNull();
  });
});

describe('the numbers', () => {
  it('gives a share only once there are enough', () => {
    expect(qaReportShare(3, 12)).toBe('3 of 12');
    expect(qaReportShare(5, 20)).toBe('5 of 20 (25%)');
  });

  it('names the slowest tenth, or the longest when there are few', () => {
    const M = 60_000;
    const value = (over: object) =>
      qaReportNumbers(report({ waited: { ...none, ...over } })).find((n) => n.group === 'timed')!;
    expect(value({})).toMatchObject({ value: 'Not measured', empty: true });
    expect(value({ medianMs: 4 * M, longestMs: 4 * M, count: 1 }).value).toBe('4m');
    expect(value({ medianMs: 4 * M, longestMs: 90 * M, count: 5 }).value).toBe(
      '4m, longest 1h 30m',
    );
    expect(
      value({ medianMs: 4 * M, slowestTenthMs: 12 * M, longestMs: 90 * M, count: 10 }).value,
    ).toBe('4m, slowest tenth 12m or more');
    expect(qaReportDuration(42_000)).toBe('42s');
  });

  it('opens nothing behind a zero, and lists only what there is under it', () => {
    const r = report({ caught: 0, wrong: 0, missed: 0 });
    expect(
      qaReportNumbers(r)
        .filter((n) => n.empty)
        .map((n) => n.group),
    ).toEqual([...['caught', 'wrong', 'timed', 'missed']]);
    expect(qaReportDetails(r).map((n) => n.group)).toEqual(['tested', 'nothing_to_test']);
  });

  it('knows an empty period', () => {
    const zero = { tested: 0, passed: 0, failed: 0, couldNotTest: 0, nothingToTest: 0 };
    expect(isEmptyQaReport(report({ ...zero, caught: 0, wrong: 0, missed: 0 }))).toBe(true);
    expect(isEmptyQaReport(report())).toBe(false);
  });
});

it('says when QA was broken, and that the changes are not to blame', () => {
  const text = (ongoing: boolean, changes: number) =>
    qaReportOutageText({ from: 1, to: 2, changes, ongoing }, (at) => `T${at}`);
  expect(text(false, 16)).toBe(
    'QA itself was broken from T1 to T2. That hit 16 changes, through no fault of their own.',
  );
  expect(text(true, 1)).toMatch(/has been broken since T1\. That hit 1 change, .* its own\./);
});

it('has a name for every number, and no dashes in what people read', () => {
  const labels = QA_REPORT_GROUPS.map((g) => qaReportGroupLabel(g, 30));
  expect(labels.filter((l) => l.startsWith('undefined'))).toEqual([]);
  expect(JSON.stringify([labels, QA_REPORT_DEFINITIONS])).not.toMatch(/[–—]/);
});
