/** Each number of the QA report against rounds counted by hand. */
import { describe, expect, it } from 'vitest';
import type { FinalizeQaCaseOutcome } from '../../shared/utils/finalizeQa.js';
import { qaReportAdvice } from '../../shared/utils/qaReport.js';
import {
  aggregateQaReport,
  fixKey,
  inQaReportGroup,
  qaChangeFacts,
  qaReportOutages,
  qaReportReason,
  qaReportSpread,
  type QaChangeRounds,
  type QaRoundFacts,
} from './qa-report-facts.js';

const MIN = 60_000;
type Result = FinalizeQaCaseOutcome['result'];
type Code = FinalizeQaCaseOutcome['reasonCode'];

const testCase = (id: string, result: Result, reasonCode: Code = null): FinalizeQaCaseOutcome => ({
  ...{ caseId: id, number: 1, title: `Case ${id}`, result, reasonCode, dispute: null },
  attempts:
    result === 'failed'
      ? [
          { qaRunId: `${id}-1`, verdict: 'fail' },
          { qaRunId: `${id}-2`, verdict: 'fail' },
        ]
      : [{ qaRunId: `${id}-1`, verdict: 'pass' }],
});

/** A round of commit `sha` that ended at minute `at`, four minutes after the checks. */
const round = (
  at: number,
  sha: string,
  cases: FinalizeQaCaseOutcome[],
  over: Partial<QaRoundFacts> & {
    status?: 'passed' | 'failed' | 'not_verified';
    code?: string;
  } = {},
): QaRoundFacts => {
  const { status, code, ...rest } = over;
  const failed = cases.some((c) => c.result === 'failed' || c.result === 'upheld');
  return {
    runId: 'run',
    at: at * MIN,
    outcome: {
      status:
        status ??
        (failed
          ? 'failed'
          : cases.every((c) => c.result !== 'not_verified')
            ? 'passed'
            : 'not_verified'),
      reasonCode: code ?? null,
      testedHeadSha: sha,
      qaRunId: 'q',
      cases,
    },
    followUp: { kind: 'none' },
    retest: false,
    checks: { endedAt: (at - 4) * MIN, failed: false },
    environment: { startedAt: (at - 9) * MIN, readyAt: (at - 6) * MIN },
    testedMs: 3 * MIN,
    ...rest,
  };
};
const fix = { kind: 'fix', fixRound: 1, maxFixRounds: 3 } as const;
const facts = (rounds: QaRoundFacts[], over: Partial<QaChangeRounds> = {}) =>
  qaChangeFacts({
    ...{ result: 'passed', reasonCode: null, fixRounds: 0, fixes: new Map() },
    rounds,
    ...over,
  });
const changed = (what: 'product' | 'test_data' | 'none') => new Map([[fixKey('a', 'b'), what]]);
const counts = ({ caught, wrong, flaky, testData, unsettled }: ReturnType<typeof facts>) => ({
  caught: caught.length,
  ...{ wrong, flaky, testData, unsettled },
});
const NONE = { caught: 0, wrong: 0, flaky: 0, testData: 0, unsettled: 0 };

describe('findings', () => {
  const failedThenPassed = [
    round(10, 'a', [testCase('1', 'failed'), testCase('2', 'passed')], { followUp: fix }),
    round(40, 'b', [testCase('1', 'passed'), testCase('2', 'passed')]),
  ];

  it('is a caught bug when product code changed in between', () => {
    const f = facts(failedThenPassed, { fixes: changed('product') });
    expect(counts(f)).toEqual({ ...NONE, caught: 1 });
    expect(f.caught).toEqual([
      {
        ...{ caseId: '1', title: 'Case 1', at: 40 * MIN, unchecked: false },
        failedIn: ['1-2', '1-1'],
      },
    ]);
  });

  it('is not a caught bug when only test data changed, or nothing', () => {
    expect(counts(facts(failedThenPassed, { fixes: changed('test_data') }))).toEqual({
      ...NONE,
      testData: 1,
    });
    expect(counts(facts(failedThenPassed, { fixes: changed('none') }))).toEqual({
      ...NONE,
      flaky: 1,
    });
    const sameCommit = [failedThenPassed[0]!, round(40, 'a', [testCase('1', 'passed')])];
    expect(counts(facts(sameCommit))).toEqual({ ...NONE, flaky: 1 });
  });

  it('is caught, and says it is unchecked, when the files were not recorded', () => {
    expect(facts(failedThenPassed).caught).toMatchObject([{ unchecked: true }]);
  });

  it('counts one bug once over several failing rounds, by what fixed it last', () => {
    const rounds = [
      round(10, 'x', [testCase('1', 'failed')]),
      round(20, 'a', [testCase('1', 'failed')]),
      // Cancelled, so it says nothing about the case.
      round(25, 'y', [], { status: 'not_verified', code: 'round_ended' }),
      round(30, 'b', [testCase('1', 'flaky')]),
      // A kept pass repeats the round before.
      round(35, 'c', [testCase('1', 'flaky')], { code: 'kept_after_rebase' }),
    ];
    expect(counts(facts(rounds, { fixes: changed('product') }))).toEqual({ ...NONE, caught: 1 });
  });

  it('is wrong when QA withdrew it after a dispute, and flaky apart from that', () => {
    const rounds = [
      round(10, 'a', [testCase('1', 'failed'), testCase('2', 'flaky')], { followUp: fix }),
      round(20, 'a', [testCase('1', 'withdrawn'), testCase('2', 'passed')], { retest: true }),
    ];
    expect(counts(facts(rounds))).toEqual({ ...NONE, wrong: 1, flaky: 1 });
  });

  it('is caught, not wrong, when QA upheld it and the agent then fixed it', () => {
    const rounds = [
      round(10, 'a', [testCase('1', 'failed')]),
      round(20, 'a', [testCase('1', 'upheld')]),
      round(30, 'b', [testCase('1', 'passed')]),
    ];
    expect(counts(facts(rounds, { fixes: changed('product') }))).toEqual({ ...NONE, caught: 1 });
  });

  it('stays unsettled when the case was not seen passing', () => {
    const rounds = [
      round(10, 'a', [testCase('1', 'failed'), testCase('2', 'failed')]),
      round(20, 'b', [testCase('1', 'not_verified', 'blocked'), testCase('2', 'failed')]),
    ];
    expect(counts(facts(rounds, { fixes: changed('product') }))).toEqual({ ...NONE, unsettled: 2 });
  });

  it('counts added test data apart, and a bug that data then shows as caught', () => {
    const rounds = [
      round(10, 'z', [
        testCase('1', 'not_verified', 'missing_test_data'),
        testCase('2', 'not_verified', 'missing_test_data'),
      ]),
      round(20, 'a', [testCase('1', 'failed'), testCase('2', 'passed')]),
      round(30, 'b', [testCase('1', 'passed'), testCase('2', 'passed')]),
    ];
    expect(counts(facts(rounds, { fixes: changed('product') }))).toEqual({
      ...NONE,
      ...{ testData: 2, caught: 1 },
    });
  });

  it('does not call it wrong when the agent disputed missing data', () => {
    const rounds = [
      round(10, 'a', [testCase('1', 'not_verified', 'missing_test_data')]),
      round(20, 'a', [testCase('1', 'withdrawn')], { retest: true }),
    ];
    expect(counts(facts(rounds))).toEqual(NONE);
  });

  it('counts an app that did not start and then did', () => {
    const rounds = [
      round(10, 'a', [], { status: 'failed', code: 'environment_failed' }),
      round(20, 'b', [testCase('1', 'passed')]),
    ];
    expect(facts(rounds, { fixes: changed('product') }).caught).toMatchObject([
      { caseId: null, title: 'The app did not start' },
    ]);
  });
});

describe('time', () => {
  it('adds up the waits after the checks, and the fix rounds apart', () => {
    const f = facts([
      round(10, 'a', [testCase('1', 'failed')], { followUp: fix }),
      round(40, 'b', [testCase('1', 'passed')]),
    ]);
    // Four minutes each; the agent, review and checks took from 10 to 36.
    expect(f).toMatchObject({ waitedMs: 8 * MIN, fixingMs: 26 * MIN });
    expect(f).toMatchObject({ startUpMs: [3 * MIN, 3 * MIN], testingMs: [3 * MIN, 3 * MIN] });
  });

  it('counts nothing for a round the checks ended, or a kept pass', () => {
    const f = facts([
      round(10, 'a', [], {
        ...{ status: 'not_verified', code: 'round_ended' },
        followUp: { kind: 'cancelled', why: 'checks_failed' },
      }),
      round(20, 'b', [testCase('1', 'passed')]),
      round(90, 'c', [testCase('1', 'passed')], { code: 'kept' }),
    ]);
    expect(f.waitedMs).toBe(4 * MIN);
  });

  it('counts a retest from its own start, not from the checks before it', () => {
    const f = facts([
      round(10, 'a', [testCase('1', 'failed')], { followUp: fix }),
      round(40, 'a', [testCase('1', 'withdrawn')], {
        ...{ retest: true, checks: { endedAt: 6 * MIN, failed: false } },
      }),
    ]);
    expect(f).toMatchObject({ waitedMs: (4 + 9) * MIN, fixingMs: 21 * MIN });
  });

  it('is not measured when the end of the checks is not known', () => {
    expect(
      facts([round(10, 'a', [testCase('1', 'passed')], { checks: null })]).waitedMs,
    ).toBeNull();
  });

  it('finds the fix rounds of old rounds, which do not say what came next', () => {
    const rounds = [
      round(10, 'a', [testCase('1', 'not_verified', 'missing_test_data')], { followUp: null }),
      round(40, 'b', [testCase('1', 'passed')], { followUp: null }),
    ];
    expect(facts(rounds, { fixRounds: 1 }).fixingMs).toBe(26 * MIN);
    expect(facts(rounds, { fixRounds: 0 }).fixingMs).toBeNull();
  });

  it('gives the median and the slowest tenth, by numbers that were measured', () => {
    expect(qaReportSpread([])).toEqual({
      ...{ medianMs: null, slowestTenthMs: null, longestMs: null, count: 0 },
    });
    expect(qaReportSpread([9, 1, 2])).toMatchObject({ medianMs: 2, longestMs: 9, count: 3 });
    expect(qaReportSpread([9, 1, 2]).slowestTenthMs).toBeNull();
    const ten = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    expect(qaReportSpread(ten)).toMatchObject({ medianMs: 5, slowestTenthMs: 9, longestMs: 10 });
  });
});

it('puts every outcome code of an unverified change in a group', () => {
  const groups = {
    qa_fault: ['error', 'drafting_unexpected', 'spawn_failed'],
    login: ['login_refused', 'login_broken'],
    missing_data: ['missing_test_data'],
    machine_lost: ['environment_lost'],
    timeout: ['timeout', 'drafting_timeout'],
    blocked: ['cases_blocked'],
    unconfirmed: ['failure_unconfirmed'],
    other: ['environment_stopped', 'something_new', null],
  };
  for (const [group, codes] of Object.entries(groups)) {
    expect(codes.map(qaReportReason)).toEqual(codes.map(() => group));
  }
});

describe('periods in which QA was broken', () => {
  const change = (...health: Array<[at: number, works: boolean]>) => ({
    health: health.map(([at, works]) => ({ at, works })),
  });

  it('runs from the first fault to the last, over all changes, until a round got through', () => {
    const changes = [
      change([10, false], [30, false]),
      change([20, false]),
      change([40, true]),
      // Two in a row are not a period.
      change([50, false]),
      change([60, false]),
      change([70, true]),
    ];
    expect(qaReportOutages(changes)).toEqual([{ from: 10, to: 30, changes: 2, ongoing: false }]);
  });

  it('is ongoing until then', () => {
    expect(qaReportOutages([change([5, true], [10, false], [20, false], [30, false])])).toEqual([
      { from: 10, to: 30, changes: 1, ongoing: true },
    ]);
  });
});

describe('the whole report', () => {
  const pass = facts([round(10, 'a', [testCase('1', 'passed')])]);
  const caught = facts(
    [
      round(10, 'a', [testCase('1', 'failed'), testCase('2', 'failed')], { followUp: fix }),
      round(40, 'b', [testCase('1', 'passed'), testCase('2', 'passed')]),
    ],
    { fixes: changed('product') },
  );
  const lost = facts([round(10, 'a', [], { status: 'not_verified', code: 'environment_lost' })], {
    ...{ result: 'not_verified', reasonCode: 'environment_lost' },
  });
  const broken = facts(
    [round(10, 'a', [], { status: 'not_verified', code: 'error', testedMs: null })],
    { result: 'not_verified', reasonCode: 'error' },
  );
  const other = (result: QaChangeRounds['result']) => facts([], { result });
  const all = [
    { facts: pass, missed: true },
    { facts: caught, missed: false },
    { facts: lost, missed: false },
    { facts: broken, missed: false },
    { facts: other('nothing_to_test'), missed: true },
    { facts: other('skipped'), missed: false },
    { facts: other('cancelled'), missed: false },
  ];

  it('leaves out of the rates what QA did not set out to test', () => {
    expect(aggregateQaReport(all)).toMatchObject({
      ...{ tested: 4, passed: 2, failed: 0, couldNotTest: 2, nothingToTest: 1 },
      ...{ caught: 2, caughtUnchecked: 0, wrong: 0, wrongChanges: 0, missed: 2 },
      // The other one marked had nothing to test.
      missedJudged: 1,
      reasons: [
        { reason: 'machine_lost', changes: 1 },
        { reason: 'qa_fault', changes: 1 },
      ],
      // Not the one QA broke on, which would pull the time down.
      waited: { count: 3, medianMs: 4 * MIN },
    });
  });

  it('takes the shares of the advice from the changes that got a result only', () => {
    const passing = Array.from({ length: 20 }, () => ({ facts: pass, missed: false }));
    const marked = (f: typeof pass) =>
      Array.from({ length: 3 }, () => ({ facts: f, missed: true }));
    const wrongButCancelled = { ...other('cancelled'), wrong: 1 };
    const advise = (more: typeof passing) => {
      const counted = aggregateQaReport([...passing, ...more]);
      const rest = { days: 30, from: 0, to: 1, mode: 'advisory', partial: false } as const;
      return { counted, advice: qaReportAdvice({ ...rest, ...counted, catches: [] })! };
    };
    const outside = advise([
      ...marked(other('nothing_to_test')),
      ...Array.from({ length: 3 }, () => ({ facts: wrongButCancelled, missed: false })),
    ]);
    expect(outside.counted).toMatchObject({
      missed: 3,
      missedJudged: 0,
      wrong: 3,
      wrongChanges: 0,
    });
    expect(outside.advice.required).toBe(true);
    expect(advise(marked(pass)).advice).toMatchObject({
      ...{ required: false, text: expect.stringContaining('marked 3 of 23 changes (13%)') },
    });
  });

  it('is all zeros without changes', () => {
    expect(aggregateQaReport([])).toMatchObject({
      ...{ tested: 0, caught: 0, missed: 0, reasons: [], outages: [] },
      waited: { medianMs: null, count: 0 },
    });
  });

  it('finds the changes behind a number', () => {
    const behind = (group: Parameters<typeof inQaReportGroup>[2]) =>
      all.flatMap((c, i) => (inQaReportGroup(c.facts, c.missed, group) ? [i] : []));
    expect(behind('tested')).toEqual([0, 1, 2, 3]);
    expect(behind('caught')).toEqual([1]);
    expect(behind('could_not_test')).toEqual([2, 3]);
    expect(behind('could_not_test.qa_fault')).toEqual([3]);
    expect(behind('missed')).toEqual([0, 4]);
    expect(behind('timed')).toEqual([0, 1, 2]);
    expect(behind('fixed')).toEqual([1]);
    expect(behind('nothing_to_test')).toEqual([4]);
  });
});
