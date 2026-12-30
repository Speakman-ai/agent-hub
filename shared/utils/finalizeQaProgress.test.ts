import { describe, expect, it } from 'vitest';
import type { FinalizeQaCaseOutcome, FinalizeQaOutcome } from './finalizeQa.js';
import {
  finalizeQaAttemptHeading,
  finalizeQaAttemptsOf,
  finalizeQaRoundText,
  finalizeQaRoundView,
  isFinalizeQaNoteCoveredByRound,
  parseFinalizeQaRoundMetadata,
  showsLiveFinalizeQa,
  summarizeFinalizeQa,
  type FinalizeQaProgress,
  type FinalizeQaProgressEnvironment,
} from './finalizeQaProgress.js';

const env = (over: Partial<FinalizeQaProgressEnvironment> = {}): FinalizeQaProgressEnvironment => ({
  id: 'env-1',
  status: 'ready',
  waitingReason: null,
  detail: null,
  number: 1,
  startedAt: 1_000,
  readyAt: 96_000,
  ...over,
});
const caseOf = (number: number, ...verdicts: Array<'pass' | 'fail' | 'blocked' | null>) => ({
  caseId: `c${number}`,
  number,
  title: `Case ${number}`,
  steps: 'Go',
  expected: 'Seen',
  attempts: verdicts.map((verdict, i) => ({ qaRunId: `q${i + 1}`, verdict })),
});
const live = (over: Partial<FinalizeQaProgress> = {}): FinalizeQaProgress => ({
  runId: 'run-1',
  round: 1,
  headSha: 'a'.repeat(40),
  mode: 'advisory',
  active: true,
  waitingForChecks: false,
  environment: env(),
  plan: { state: 'ready', source: 'agent', reason: null, omittedCases: 0 },
  qaRunId: null,
  recheckQaRunId: null,
  watchable: false,
  cases: [caseOf(1), caseOf(2)],
  outcome: null,
  followUp: null,
  withheld: false,
  ...over,
});
const judged = (
  number: number,
  result: FinalizeQaCaseOutcome['result'],
  reasonCode: FinalizeQaCaseOutcome['reasonCode'] = null,
): FinalizeQaCaseOutcome => ({
  caseId: `c${number}`,
  number,
  title: `Case ${number}`,
  result,
  reasonCode,
  attempts: [],
  dispute: null,
});
const outcome = (over: Partial<FinalizeQaOutcome>): FinalizeQaOutcome => ({
  status: 'passed',
  mode: 'advisory',
  headSha: 'a'.repeat(40),
  testedHeadSha: 'a'.repeat(40),
  testedBaseSha: null,
  reasonCode: null,
  reason: null,
  planId: 'p',
  qaRunId: 'q1',
  environmentId: 'env-1',
  round: 1,
  recordedAt: 1,
  ...over,
});
const done = (o: Partial<FinalizeQaOutcome>, over: Partial<FinalizeQaProgress> = {}) =>
  live({ active: false, outcome: outcome(o), followUp: { kind: 'none' }, ...over });

describe('a fault inside Agent Hub', () => {
  it.each(['error', 'drafting_unexpected', 'spawn_failed'])(
    '%s is not put on the change',
    (code) => {
      const o = { status: 'not_verified', reasonCode: code, reason: 'no such column: x' } as const;
      const expected = {
        headline: 'QA itself is broken',
        reason:
          'An error inside Agent Hub stopped QA before it was done. That is not a fault in this change, which was not fully tested. The error: no such column: x',
      };
      // Even where the cases line already names the error.
      const plan = { state: 'failed', source: null, reason: o.reason, omittedCases: 0 } as const;
      expect(finalizeQaRoundView(done(o, { plan }))).toMatchObject(expected);
      expect(summarizeFinalizeQa(outcome(o))).toMatchObject(expected);
    },
  );

  it('is not what a lost environment or a timeout is', () => {
    for (const reasonCode of ['environment_lost', 'timeout', 'login_refused']) {
      const o = outcome({ status: 'not_verified', reasonCode, reason: 'Gone.' });
      expect(summarizeFinalizeQa(o)).toMatchObject({ reason: 'Gone.' });
      expect(summarizeFinalizeQa(o)!.headline).not.toContain('broken');
    }
  });
});

const stages = (p: FinalizeQaProgress) => finalizeQaRoundView(p).stages.map((s) => s.text);

describe('a running round', () => {
  it('shows start-up and drafting next to the checks without calling it a wait', () => {
    const p = live({
      waitingForChecks: true,
      environment: env({ status: 'starting', readyAt: null }),
      plan: { state: 'drafting', source: null, reason: null, omittedCases: 0 },
      cases: [],
    });
    expect(stages(p)).toEqual([
      'Starting the app',
      'Writing the test cases',
      'Tests start when the app is up and the CI checks pass',
    ]);
    expect(finalizeQaRoundView(p).headline).toBe('Getting ready');
  });

  it('gives the slot wait as its own sentence', () => {
    const waitingReason = 'Waiting for a QA environment slot.';
    expect(
      stages(
        live({
          environment: env({ status: 'pending', startedAt: null, readyAt: null, waitingReason }),
        }),
      )[0],
    ).toBe(waitingReason);
  });

  it('says only the checks are missing once the app and the cases are there', () => {
    expect(stages(live({ waitingForChecks: true }))).toEqual([
      'App started in 1m 35s',
      '2 cases written for this change',
      'Tests start when the CI checks pass',
    ]);
  });

  it('still says when the cases of an older round came from a plan a person approved', () => {
    const progress = live();
    const plan = { ...progress.plan!, source: 'card_plan' as const };
    expect(stages({ ...progress, plan })).toContain("2 cases from the card's approved QA plan");
  });

  describe('with cases approved before the build', () => {
    const cases = [
      { ...caseOf(1), origin: 'approved' as const },
      { ...caseOf(2), origin: 'diff' as const },
    ];
    const plan = { state: 'ready', source: 'card_plan', reason: null, omittedCases: 0 } as const;
    const view = (over: Partial<FinalizeQaProgress>) => finalizeQaRoundView(live(over));
    const casesStage = (over: Partial<FinalizeQaProgress>) =>
      view(over).stages.find((s) => s.key === 'cases')!;

    it('marks where each case comes from and says who approved', () => {
      const p = { cases, plan: { ...plan, approvedBy: 'user' as const } };
      expect(view(p).cases.map((c) => c.origin?.label)).toEqual([
        'Approved before the build',
        'Added from the diff',
      ]);
      expect(casesStage(p)).toMatchObject({
        text: '1 case approved before the build, 1 added from the diff',
        detail: 'Approved by a person.',
      });
      expect(casesStage({ cases, plan: { ...plan, approvedBy: 'auto' } }).detail).toBe(
        'Approved automatically.',
      );
    });

    it('says why none were added, and shows them while more are written', () => {
      const own = [cases[0]!];
      const full = { ...plan, approvedBy: 'auto' as const, reason: 'The limit is reached.' };
      expect(casesStage({ cases: own, plan: full })).toMatchObject({
        text: '1 case approved before the build',
        detail: 'Approved automatically. The limit is reached.',
      });
      const drafting = { ...plan, state: 'drafting' as const };
      expect(casesStage({ cases: own, plan: drafting }).text).toBe(
        '1 case approved before the build, checking what else changed',
      );
    });

    it('says who approved the cases of a kept pass, and nothing about starting the app', () => {
      const outcome = {
        ...{ status: 'passed', reasonCode: 'kept_after_rebase', reason: 'Kept.' },
        ...{ mode: 'required', headSha: 'a', testedHeadSha: 'b', testedBaseSha: 'c' },
        ...{ planId: 'p', qaRunId: 'q', environmentId: 'e', round: 1, recordedAt: 1 },
      } as FinalizeQaProgress['outcome'];
      const p = { active: false, outcome, plan: { ...plan, approvedBy: 'user' as const } };
      expect(view({ ...p, cases }).stages).toEqual([
        {
          ...{ key: 'cases', tone: 'ok', detail: 'Approved by a person.' },
          text: '1 case approved before the build, 1 added from the diff',
        },
      ]);
      expect(view({ ...p, cases }).logEnvironmentId).toBeNull();
      expect(view({ ...p, cases: [cases[1]!] }).stages).toEqual([]);
    });

    it('marks nothing when all cases were written for the change', () => {
      expect(view({ cases: [cases[1]!] }).cases[0]!.origin).toBeNull();
    });
  });

  it('labels each case as verdicts arrive, and again in the second attempt', () => {
    const testing = finalizeQaRoundView(
      live({ qaRunId: 'q1', cases: [caseOf(1, 'pass'), caseOf(2, 'fail'), caseOf(3, null)] }),
    );
    expect(testing.headline).toBe('Testing');
    expect(testing.stages.at(-1)!.text).toBe('Testing in a browser: 2 of 3 done');
    expect(testing.cases.map((c) => c.label)).toEqual([
      'Passed',
      'Failed once, will be tried again',
      'Waiting',
    ]);
    const again = finalizeQaRoundView(
      live({
        qaRunId: 'q1',
        recheckQaRunId: 'q2',
        cases: [caseOf(1, 'pass'), caseOf(2, 'fail', null)],
      }),
    );
    expect(again.stages.at(-1)!.text).toBe('Trying 1 failed case again: 0 of 1 done');
    expect(again.cases[1]!.label).toBe('Failed once, trying again');
  });
});

describe('a finished round', () => {
  it.each([
    [{ cases: [judged(1, 'passed'), judged(2, 'passed')] }, 'All 2 cases passed'],
    [
      { reasonCode: 'flaky', cases: [judged(1, 'passed'), judged(2, 'flaky')] },
      'All 2 cases passed, 1 on the second try',
    ],
    [
      { status: 'failed' as const, reasonCode: 'cases_failed', cases: [judged(1, 'failed')] },
      '1 of 1 case failed',
    ],
    [{ status: 'failed' as const, reasonCode: 'environment_failed' }, 'The app did not start'],
    [{ status: 'nothing_to_test' as const }, 'Nothing to test'],
    [{ status: 'not_verified' as const }, 'QA could not check this change'],
  ])('%#: has a plain headline', (o, headline) => {
    expect(finalizeQaRoundView(done(o)).headline).toBe(headline);
  });

  it('never shows a code', () => {
    const codes = ['blocked', 'not_tested', 'recheck_blocked', 'not_rechecked'] as const;
    const view = finalizeQaRoundView(
      done(
        { status: 'not_verified', cases: codes.map((c, i) => judged(i + 1, 'not_verified', c)) },
        { cases: codes.map((_, i) => caseOf(i + 1)) },
      ),
    );
    expect(view.cases.map((c) => c.label)).toEqual([
      'QA could not check this',
      'Not tested: QA ended first',
      'Failed once, and the second try could not be finished',
      'Failed once, and was not tried again',
    ]);
    expect(JSON.stringify(view)).not.toMatch(/not_verified|recheck_|not_tested/);
  });

  it('reads missing test data as that, not as a failure', () => {
    const cases = [
      judged(1, 'passed'),
      judged(2, 'not_verified', 'missing_test_data'),
      judged(3, 'not_verified', 'missing_data_disputed'),
    ];
    const fix = { kind: 'fix', fixRound: 1, maxFixRounds: 3, testData: true } as const;
    const view = finalizeQaRoundView(
      done(
        { status: 'not_verified', reasonCode: 'missing_test_data', cases },
        { cases: [1, 2, 3].map((n) => caseOf(n)), followUp: fix },
      ),
    );
    expect(view).toMatchObject({
      tone: 'warn',
      headline: 'Test data is missing for 2 of 3 cases',
      consequence: 'Sent to the agent to add the missing test data (fix round 1 of 3).',
    });
    expect(JSON.stringify(view)).not.toMatch(/fail|missing_/i);
  });

  it('tells advisory from required', () => {
    const failed = { status: 'failed' as const, cases: [judged(1, 'failed')] };
    const said = (over: Partial<FinalizeQaProgress>) =>
      finalizeQaRoundView(done(failed, over)).consequence;
    expect(said({ followUp: { kind: 'exhausted' } })).toMatch(/advisory.*not held back/);
    expect(said({ followUp: { kind: 'exhausted' }, mode: 'required', withheld: true })).toMatch(
      /required.*nothing was pushed.*run Finalize again/,
    );
    expect(said({ followUp: { kind: 'fix', fixRound: 1, maxFixRounds: 3 } })).toBe(
      'Sent to the agent to fix (fix round 1 of 3).',
    );
    // The run is still deciding, so nothing is claimed about the push.
    expect(said({ followUp: null })).toBeNull();
  });

  it('is cancelled, not failed, when the checks failed first', () => {
    const p = done(
      { status: 'failed', reasonCode: 'environment_failed' },
      { followUp: { kind: 'cancelled', why: 'checks_failed' } },
    );
    expect(finalizeQaRoundView(p)).toMatchObject({
      headline: 'QA cancelled',
      tone: 'idle',
      reason: 'The CI checks failed first. QA starts over after the fix.',
      consequence: null,
    });
  });

  it('reads a round whose Hub stopped as cancelled', () => {
    expect(finalizeQaRoundView(live({ active: false })).headline).toBe('QA cancelled');
  });

  it('keeps a skip to one quiet line', () => {
    const p = done({ status: 'skipped', reason: 'This project has no QA agent.' });
    expect(finalizeQaRoundView(p)).toMatchObject({ quiet: true, stages: [] });
    expect(finalizeQaRoundText(p)).toBe('QA · round 1 · QA skipped. This project has no QA agent.');
    expect(summarizeFinalizeQa(p.outcome)).toBeNull();
  });
});

describe('what QA saw', () => {
  const attempt = (qaRunId: string, verdict: 'pass' | 'needs_change' | 'blocked' | null) => ({
    qaRunId,
    verdict,
    actual: '',
    notes: '',
    evidence: null,
    screenshots: [],
  });

  it('reads the judged tries of one case and names them when there are two', () => {
    const attempts = [attempt('q1', 'needs_change'), attempt('q2', 'blocked')];
    const cases = [
      { number: 1, attempts },
      { number: 2, attempts: [attempt('q1', 'pass'), attempt('q2', null)] },
    ];
    const response = { runId: 'run-1', runStatus: 'running', report: { cases } };
    const two = finalizeQaAttemptsOf(response, 1);
    expect([0, 1].map((i) => finalizeQaAttemptHeading(two, i))).toEqual([
      'First try: failed',
      'Second try: could not be checked',
    ]);
    const one = finalizeQaAttemptsOf(response, 2);
    expect(one).toHaveLength(1);
    expect(finalizeQaAttemptHeading(one, 0)).toBeNull();
    expect(finalizeQaAttemptsOf({ ...response, report: null }, 1)).toEqual([]);
  });
});

describe('where the round shows', () => {
  const run = (status: string, phase: string | null) => ({ id: 'run-1', status, phase });

  it('is live while the round goes, and while the checks outlast an early end', () => {
    const early = done({ status: 'failed', reasonCode: 'environment_failed' }, { followUp: null });
    expect(showsLiveFinalizeQa(live(), run('running', 'qa'))).toBe(true);
    expect(showsLiveFinalizeQa(early, run('running', 'tasks'))).toBe(true);
    expect(showsLiveFinalizeQa(early, run('dispatching', 'qa'))).toBe(false);
    expect(showsLiveFinalizeQa(live(), run('cancelled', 'qa'))).toBe(false);
    expect(showsLiveFinalizeQa(live(), { ...run('running', 'qa'), id: 'other' })).toBe(false);
    expect(showsLiveFinalizeQa(done({ status: 'skipped' }), run('running', 'tasks'))).toBe(false);
  });

  it('reads timeline messages and hides the note a round repeats', () => {
    const progress = done({});
    const meta = JSON.stringify({ kind: 'finalize_qa_round', runId: 'run-1', progress });
    expect(parseFinalizeQaRoundMetadata(meta)).toEqual(progress);
    expect(parseFinalizeQaRoundMetadata('{"kind":"finalize_qa_round"}')).toBeNull();
    const note = (extra: object) => JSON.stringify({ kind: 'finalize_qa_outcome', ...extra });
    expect(isFinalizeQaNoteCoveredByRound(note({ coveredByRound: true }))).toBe(true);
    expect(isFinalizeQaNoteCoveredByRound(note({}))).toBe(false);
  });
});
