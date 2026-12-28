import { describe, expect, it } from 'vitest';
import { FINALIZE_QA_SKIP_MESSAGES, type FinalizeQaGapCode } from './finalizeQa.js';
import {
  isQaSetupSkip,
  qaSetupSummaryLine,
  qaSetupView,
  type QaNextStepKind,
  type QaSetupViewInput,
} from './qaNextStep.js';
import type { QaReadinessCheck, QaReadinessLevel, QaReadinessState } from './qaReadiness.js';
import type { QaTurnOn } from './qaSetup.js';

const check = (over: Partial<QaReadinessCheck> = {}): QaReadinessCheck => ({
  id: 'c1',
  projectId: 'p',
  sessionId: null,
  branch: 'main',
  headSha: 'abc',
  status: 'finished',
  step: 'test',
  waitingReason: null,
  level: 'testable',
  checks: [],
  screens: [],
  error: null,
  qaRunId: null,
  promotedAt: null,
  startedAt: 1,
  finishedAt: 2,
  ...over,
});
const failed = (id: 'sign_in' | 'data' | 'boot', nextStep = `Fix ${id}.`) => ({
  id,
  status: 'failed' as const,
  detail: `${id} is broken.`,
  nextStep,
});
/** The state after a finished check at a level. */
const at = (
  level: QaReadinessLevel,
  over: Partial<QaReadinessState> = {},
  checks: QaReadinessCheck['checks'] = [],
): QaReadinessState => {
  const result = check({ level, checks });
  const canTurnOn = level === 'testable' || level === 'production_like';
  return {
    level,
    outOfDate: false,
    result,
    running: null,
    lastAttempt: result,
    canTurnOn,
    gap: null,
    ...over,
  };
};
const never: QaReadinessState = {
  level: null,
  outOfDate: false,
  result: null,
  running: null,
  lastAttempt: null,
  canTurnOn: false,
  gap: null,
};
const lost = check({
  id: 'c2',
  status: 'could_not_check',
  level: null,
  error: { code: 'environment_lost', message: 'The machine was lost.' },
});
const config = (...codes: FinalizeQaGapCode[]): QaSetupViewInput['config'] => ({
  branch: 'main',
  environment: codes.includes('no_environment') ? null : 'dev_server',
  gaps: codes.map((code) => ({ code, message: FINALIZE_QA_SKIP_MESSAGES[code] })),
  configError: null,
});
const turnOn = (over: Partial<QaTurnOn> = {}): QaTurnOn => ({
  status: 'waiting_for_merge',
  sessionId: 's1',
  sessionName: 'Setup',
  agentId: 'dev',
  message: null,
  updatedAt: 1,
  ...over,
});
const view = (over: Partial<QaSetupViewInput> = {}) =>
  qaSetupView({
    settings: undefined,
    readiness: never,
    config: config(),
    setup: { notApplicable: null, turnOn: null },
    mayStart: true,
    ...over,
  });
const on = { mode: 'advisory' } as const;
const states = (v: ReturnType<typeof view>) => v.steps.map((s) => s.state);

describe('a login that was refused after the check', () => {
  it('is named as the reason the result is out of date', () => {
    const brokenLogins = [{ accountId: 'a', label: 'Admin', detail: 'It said no.', at: 3 }];
    const view = qaSetupView({
      settings: { mode: 'advisory' },
      readiness: at('testable', { outOfDate: true, brokenLogins }),
      config: config(),
      setup: { notApplicable: null, turnOn: null },
      mayStart: true,
      refused: null,
    });
    expect(view.next.kind).toBe('check_again');
    expect(view.notices.find((n) => n.key === 'out_of_date')!.text).toBe(
      'This result is out of date: a QA run could not sign in as "Admin" since. It said no.',
    );
  });

  it('a warning is listed to fix and does not take the level away', () => {
    const warning = {
      id: 'other_accounts' as const,
      status: 'warning' as const,
      detail: '"Clerk" cannot sign in.',
      nextStep: 'Correct it.',
    };
    const view = qaSetupView({
      settings: { mode: 'advisory' },
      readiness: at('testable', {}, [warning]),
      config: config(),
      setup: { notApplicable: null, turnOn: null },
      mayStart: true,
      refused: null,
    });
    expect(view.failed).toEqual([warning]);
    expect(view.levelLine).toBe('Testable');
  });
});

describe('the next step', () => {
  const broken = at('app_runs', {}, [failed('data')]);
  it.each<[string, Partial<QaSetupViewInput>, QaNextStepKind, string | null]>([
    ['nothing is set up', { config: config('no_environment') }, 'set_up', 'Set up QA'],
    [
      'nothing is set up and QA is on',
      { settings: on, config: config('no_environment', 'no_qa_agent') },
      'set_up',
      'Set up QA',
    ],
    ['never checked', {}, 'set_up', 'Set up QA'],
    ['never checked and QA is on', { settings: on }, 'check', 'Run readiness check'],
    [
      'the QA agent is missing',
      { readiness: at('testable'), config: config('no_qa_agent') },
      'fix_gap',
      'Add QA agent',
    ],
    ['a check failed', { readiness: broken }, 'fix_gap', 'Fix it with an agent'],
    [
      'a check failed and QA is on',
      { settings: on, readiness: broken },
      'fix_gap',
      'Fix it with an agent',
    ],
    ['out of date', { readiness: { ...broken, outOfDate: true } }, 'check_again', 'Check again'],
    [
      'the last check was lost',
      { readiness: at('testable', { lastAttempt: lost }) },
      'check_again',
      'Check again',
    ],
    [
      'a check is running',
      { readiness: { ...broken, outOfDate: true, running: check({ status: 'running' }) } },
      'checking',
      'Cancel check',
    ],
    [
      'the setup is not merged',
      { setup: { notApplicable: null, turnOn: turnOn() } },
      'merge_setup',
      'Open session',
    ],
    ['ready and off', { readiness: at('testable') }, 'turn_on', 'Turn on advisory mode'],
    [
      'ready and on',
      { settings: on, readiness: at('testable') },
      'add_production_data',
      'Open Previews',
    ],
    ['all done', { settings: on, readiness: at('production_like') }, 'done', null],
    [
      'QA does not apply',
      { setup: { notApplicable: { reason: 'A library.', at: 1 }, turnOn: null } },
      'not_applicable',
      null,
    ],
  ])('%s', (_name, input, kind, label) => {
    const { next } = view(input);
    expect(next.kind).toBe(kind);
    expect(next.button?.label ?? null).toBe(label);
  });

  it('names the failed check, what to do, and leaves the other failures to the list', () => {
    const v = view({ readiness: at('app_runs', {}, [failed('sign_in'), failed('data')]) });
    expect(v.next.text).toContain('"The main test account signs in". sign_in is broken.');
    expect(v.next.detail).toBe('Fix sign_in.');
    expect(v.failed.map((c) => c.id)).toEqual(['data']);
    // When something else comes first, both are listed.
    const stale = view({
      readiness: at('app_runs', { outOfDate: true }, [failed('sign_in'), failed('data')]),
    });
    expect(stale.failed.map((c) => c.id)).toEqual(['sign_in', 'data']);
  });

  it('lists the missing configuration it does not name itself', () => {
    const v = view({ settings: on, config: config('no_environment', 'no_qa_agent') });
    expect(v.gaps.map((g) => g.code)).toEqual(['no_qa_agent']);
    expect(v.next.others.map((a) => a.do)).toEqual(['open_page', 'open_page']);
    expect(v.notices.map((n) => n.key)).toEqual(['cannot_run']);
  });

  it('says who can start setup to a person who may not', () => {
    const { next } = view({ mayStart: false });
    expect(next.button).toBeNull();
    expect(next.detail).toContain('An Admin can start');
    const broken = view({ mayStart: false, readiness: at('app_runs', {}, [failed('data')]) });
    expect(broken.next.button).toBeNull();
    expect(broken.next.others.map((a) => a.do)).toEqual(['start_check']);
  });

  it('turns on the mode that was asked for', () => {
    const { next } = view({ readiness: at('testable'), refused: 'required' });
    expect(next.button).toMatchObject({ mode: 'required', override: false });
  });
});

describe('the three steps', () => {
  it.each<[QaReadinessState, string[]]>([
    [never, ['not_checked', 'not_checked', 'not_checked']],
    [at('none'), ['not_done', 'not_checked', 'not_done']],
    [at('app_runs'), ['done', 'not_done', 'not_done']],
    [at('testable'), ['done', 'done', 'not_done']],
    [at('production_like'), ['done', 'done', 'done']],
  ])('%#', (readiness, expected) => expect(states(view({ readiness }))).toEqual(expected));

  it('calls stated data unchecked until a check counts it', () => {
    const settings = { productionLikeData: true };
    expect(states(view({ settings, readiness: at('testable', { outOfDate: true }) }))[2]).toBe(
      'not_checked',
    );
  });

  it('offers the data switch once there is an environment', () => {
    expect(view().showDataSwitch).toBe(true);
    expect(view({ config: config('no_environment') }).showDataSwitch).toBe(false);
  });
});

describe('notices', () => {
  const texts = (v: ReturnType<typeof view>) => v.notices.map((n) => n.text).join('\n');

  it('keeps the earlier result next to a check that infrastructure stopped', () => {
    const v = view({ settings: on, readiness: at('testable', { lastAttempt: lost }) });
    expect(texts(v)).toContain('an infrastructure problem stopped the last check');
    expect(texts(v)).toContain('The machine was lost. The result shown here is from an earlier');
    expect(v.levelLine).toBe('Testable');
  });

  it('does not call an incomplete setup an infrastructure problem', () => {
    const error = { code: 'setup_incomplete', message: 'This project has no QA agent.' };
    const v = view({ readiness: { ...never, lastAttempt: { ...lost, error } } });
    expect(texts(v)).toContain('The last check did not finish. This project has no QA agent.');
    expect(texts(v)).not.toContain('infrastructure');
  });

  it('says what changed when it is known', () => {
    const stale = at('testable', { outOfDate: true });
    expect(texts(view({ settings: on, readiness: stale }))).toContain('the environment, the seed');
    expect(
      texts(view({ settings: { ...on, productionLikeData: true }, readiness: stale })),
    ).toContain('"This environment uses production-like data" was turned on since');
    const wasLike = at('production_like', { outOfDate: true });
    expect(texts(view({ settings: on, readiness: wasLike }))).toContain('was turned off since');
  });

  it('offers to turn QA on anyway after a failure or a refusal, and only then', () => {
    const anyway = (v: ReturnType<typeof view>) =>
      v.notices.flatMap((n) => n.actions).find((a) => a.do === 'turn_on');
    const broken = at('app_runs', {}, [failed('data')]);
    expect(anyway(view({ readiness: broken }))).toMatchObject({ mode: 'advisory', override: true });
    expect(anyway(view({ refused: 'required' }))).toMatchObject({ mode: 'required' });
    expect(anyway(view())).toBeUndefined();
    expect(anyway(view({ readiness: at('testable') }))).toBeUndefined();
    expect(anyway(view({ settings: on, readiness: broken }))).toBeUndefined();
  });

  it('says why a turn-on after setup did not happen', () => {
    const v = view({
      setup: { notApplicable: null, turnOn: turnOn({ status: 'failed', message: 'No data.' }) },
    });
    expect(texts(v)).toContain('QA was not turned on. No data.');
    expect(v.notices[0]!.actions.map((a) => a.label)).toEqual(['Open session', 'Dismiss']);
  });
});

it('sums it up in one line', () => {
  expect(qaSetupSummaryLine(view({ readiness: at('testable', { outOfDate: true }) }))).toBe(
    'QA before push: Off · Level: Testable (out of date) · Next: check again',
  );
  expect(qaSetupSummaryLine(view({ settings: on, readiness: at('production_like') }))).toBe(
    'QA before push: Advisory · Level: Production-like',
  );
  const notApplicable = { reason: 'A library.', at: 1 };
  expect(qaSetupSummaryLine(view({ setup: { notApplicable, turnOn: null } }))).toBeNull();
});

it('tells skips for missing setup from the others', () => {
  const skip = (reasonCode: string, status = 'skipped') => isQaSetupSkip({ status, reasonCode });
  for (const code of ['no_environment', 'no_qa_agent', 'browser_tools_off']) {
    expect(skip(code), code).toBe(true);
  }
  for (const code of ['mode_off', 'review_only_run']) expect(skip(code), code).toBe(false);
  expect(skip('no_environment', 'not_verified')).toBe(false);
  expect(isQaSetupSkip(null)).toBe(false);
});
