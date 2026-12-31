import { describe, expect, it } from 'vitest';
import { LAUNCH_OPTIONS } from '../test/launchRun.js';
import {
  STEP_IDS,
  advance,
  canContinue,
  currentStepId,
  goBack,
  initialDraft,
  toProvisioningPayload,
  visibleSteps,
  withLaunchOffer,
} from './adaptiveQuestionnaire.js';
import {
  initialLaunchChoice,
  launchChoiceProblem,
  launchPayload,
  launchReviewRows,
  type LaunchChoice,
} from './launchChoice.js';

const launch = (over: Partial<LaunchChoice> = {}): LaunchChoice => ({
  ...initialLaunchChoice(),
  ...{ mode: 'launch', size: 'small' },
  ...over,
});

describe('the choice', () => {
  it('has to be made', () => {
    expect(launchChoiceProblem(initialLaunchChoice())).toBeTruthy();
    expect(launchChoiceProblem({ ...initialLaunchChoice(), mode: 'build' })).toBeNull();
  });

  it.each(['supervised', 'self_running'] as const)(
    'needs a daily or monthly model cap at the level %s',
    (level) => {
      expect(launchChoiceProblem(launch({ level }))).toMatch(/spend cap/);
      expect(launchChoiceProblem(launch({ level, total: '50' }))).toMatch(/spend cap/);
      expect(launchChoiceProblem(launch({ level, daily: '20' }))).toBeNull();
      expect(launchChoiceProblem(launch({ level, monthly: '$300' }))).toBeNull();
    },
  );

  it.each([{ daily: '0' }, { daily: '5', monthly: 'lots' }, { daily: '5', total: '-1' }])(
    'refuses the amount in %o',
    (caps) => expect(launchChoiceProblem(launch(caps))).toMatch(/amount above 0/),
  );

  it('becomes what the server takes', () => {
    expect(launchPayload(launch({ daily: '20', total: '150.50', size: 'large' }))).toEqual({
      autonomy: {
        level: 'supervised',
        modelSpend: { dailyUsd: 20, monthlyUsd: null },
        totalSpend: { monthlyUsd: 150.5 },
      },
      appSize: 'large',
    });
    expect(launchPayload(launch({ daily: '20' })).autonomy).not.toHaveProperty('totalSpend');
  });

  it('is read back before the project is made', () => {
    expect(launchReviewRows(launch({ daily: '20', total: '150' }))).toEqual([
      ['Built by', 'Agents, Supervised'],
      ['App size', 'Small'],
      ['Caps', '$20.00 of model spend per day, $150.00 in total per month'],
    ]);
    expect(launchReviewRows({ ...initialLaunchChoice(), mode: 'build' })).toEqual([]);
  });
});

describe('the step in the wizard', () => {
  const at = (step: string, over = {}) => ({
    ...initialDraft(),
    ...{ description: 'x', name: 'n', visibility: 'private', step: STEP_IDS.indexOf(step) },
    ...over,
  });

  it('is not there, and adds nothing to the request, on a Hub that offers no launch', () => {
    const draft = withLaunchOffer(at('identity', { launch: launch({ daily: '5' }) }), null);
    expect(visibleSteps(draft)).toEqual(['description', 'hosting', 'identity', 'review']);
    expect(currentStepId(advance(draft))).toBe('review');
    const payload = toProvisioningPayload(draft);
    expect(payload).not.toHaveProperty('autonomy');
    expect(payload).not.toHaveProperty('appSize');
  });

  it('comes after the questions and before the review', () => {
    let draft = advance(withLaunchOffer(at('identity'), LAUNCH_OPTIONS));
    expect(currentStepId(draft)).toBe('launch');
    expect(canContinue(draft)).toBe(false);
    draft = withLaunchOffer(
      { ...draft, launch: { ...draft.launch, mode: 'launch' } },
      LAUNCH_OPTIONS,
    );
    expect(draft.launch.size).toBe('small');
    expect(canContinue(draft)).toBe(false);
    draft = { ...draft, launch: { ...draft.launch, monthly: '100' } };
    expect(canContinue(draft)).toBe(true);
    expect(currentStepId(advance(draft))).toBe('review');
    expect(currentStepId(goBack(advance(draft)))).toBe('launch');
    expect(currentStepId(goBack(draft))).toBe('identity');
    expect(toProvisioningPayload(draft)).toMatchObject({
      autonomy: { level: 'supervised', modelSpend: { monthlyUsd: 100 } },
      appSize: 'small',
    });
  });

  it('sends the same request as without it when a person builds the app', () => {
    const choice = { ...launch({ daily: '5' }), mode: 'build' };
    const offered = withLaunchOffer(at('review', { launch: choice }), LAUNCH_OPTIONS);
    expect(toProvisioningPayload(offered)).toEqual(toProvisioningPayload(at('review')));
  });

  it('is asked also when the offer arrives while the review is open', () => {
    const early = at('review');
    expect(currentStepId(withLaunchOffer(early, LAUNCH_OPTIONS))).toBe('launch');
    const answered = at('review', { launch: { ...initialLaunchChoice(), mode: 'build' } });
    expect(currentStepId(withLaunchOffer(answered, LAUNCH_OPTIONS))).toBe('review');
  });

  it('leads a stored draft that was at it to the review once it is gone', () => {
    const draft = withLaunchOffer(at('launch', { launchOffered: true }), null);
    expect(currentStepId(draft)).toBe('review');
  });
});
