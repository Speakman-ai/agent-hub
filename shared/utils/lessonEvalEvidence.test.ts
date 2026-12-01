import { describe, expect, it } from 'vitest';
import { lessonEvalView, NO_EVALS_TEXT } from './lessonEvalEvidence';

const complete = {
  status: 'complete',
  computedAt: '2026-12-01T00:00:00.000Z',
  mergeIntoLessonId: null,
  total: 9,
  graded: 8,
  withLessonPassed: 7,
  withoutLessonPassed: 8,
  regressions: ['broke'],
  newlyPassing: [],
  cases: [
    { evalId: 'kept', without: 'pass', with: 'pass', regression: false },
    { evalId: 'broke', without: 'pass', with: 'fail', regression: true },
  ],
};
const fresh = { hasEvals: true, running: false, stale: false, staleReasons: [] };

describe('lessonEvalView', () => {
  it('shows counts both ways and regressions first, without a verdict', () => {
    const view = lessonEvalView({ evalStatus: fresh, evidence: { evals: complete } }, null);
    expect(view).toMatchObject({
      kind: 'complete',
      countsText: '7 of 8 passed with the lesson, 8 of 8 without it.',
      regressions: ['broke'],
    });
    if (view.kind === 'complete') expect(view.cases[0]!.evalId).toBe('broke');
  });

  it('says no evidence for a skill without evals', () => {
    expect(lessonEvalView({ evalStatus: { hasEvals: false } }, null)).toEqual({ kind: 'no_evals' });
    expect(NO_EVALS_TEXT).toBe('No evidence: this skill has no evals.');
  });

  it('never shows evidence for a different merge choice or skill text as current', () => {
    const merged = lessonEvalView(
      { evalStatus: fresh, evidence: { evals: complete } },
      'lesson-aaaaaaaa',
    );
    expect(merged).toMatchObject({ kind: 'stale', reasons: ['merge_changed'] });
    const changed = lessonEvalView(
      {
        evalStatus: { ...fresh, stale: true, staleReasons: ['skill_changed'] },
        evidence: { evals: complete },
      },
      null,
    );
    expect(changed.kind).toBe('stale');
    if (changed.kind === 'stale') expect(changed.text).toMatch(/the skill changed/);
  });

  it('shows why a run could not happen, and running while a run is in flight', () => {
    const failed = { ...complete, status: 'failed', error: 'No AI account is connected' };
    expect(lessonEvalView({ evalStatus: fresh, evidence: { evals: failed } }, null)).toEqual({
      kind: 'failed',
      error: 'No AI account is connected',
    });
    expect(lessonEvalView({ evalStatus: { ...fresh, running: true } }, null)).toEqual({
      kind: 'running',
    });
    expect(lessonEvalView({ evalStatus: fresh }, null)).toEqual({ kind: 'none' });
  });

  it('shows a run whose evidence could not be saved as failed, not as the older result', () => {
    const view = lessonEvalView(
      {
        evalStatus: {
          ...fresh,
          lastRunEndedAt: '2026-12-02T00:00:00.000Z',
          lastRunError: 'Could not save the eval evidence: EACCES',
        },
        evidence: { evals: complete },
      },
      null,
    );
    expect(view).toEqual({ kind: 'failed', error: 'Could not save the eval evidence: EACCES' });
    expect(
      lessonEvalView(
        {
          evalStatus: {
            ...fresh,
            lastRunEndedAt: '2026-11-30T00:00:00.000Z',
            lastRunError: 'old failure',
          },
          evidence: { evals: complete },
        },
        null,
      ).kind,
    ).toBe('complete');
  });

  it('reports cases that did not run separately from the counts', () => {
    const view = lessonEvalView(
      {
        evalStatus: fresh,
        evidence: {
          evals: {
            ...complete,
            graded: 1,
            withLessonPassed: 1,
            withoutLessonPassed: 1,
            regressions: [],
            notRun: ['broke'],
            cases: [
              { evalId: 'kept', without: 'pass', with: 'pass', regression: false },
              { evalId: 'broke', without: 'pass', with: null, regression: false },
            ],
          },
        },
      },
      null,
    );
    expect(view).toMatchObject({
      kind: 'complete',
      notRun: ['broke'],
      countsText:
        '1 of 1 passed with the lesson, 1 of 1 without it. 1 case did not run and is not counted.',
    });
  });
});
