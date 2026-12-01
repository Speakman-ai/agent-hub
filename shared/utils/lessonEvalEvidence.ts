/**
 * How a pending lesson's eval evidence reads on the Skills page (web and
 * mobile share this). Evidence computed for a different skill text, lesson
 * text, eval suite or merge choice is shown as out of date, never as current.
 * There is no verdict and no single score: counts are always shown, and the
 * cases that passed without the lesson and failed with it are named first.
 */

export type LessonEvalStaleReason =
  | 'skill_changed'
  | 'lesson_changed'
  | 'evals_changed'
  | 'merge_changed';

export interface LessonEvalCaseView {
  evalId: string;
  without: 'pass' | 'fail' | 'ungraded' | null;
  with: 'pass' | 'fail' | 'ungraded' | null;
  regression: boolean;
}

export type LessonEvalView =
  | { kind: 'running' }
  | { kind: 'no_evals' }
  | { kind: 'none' }
  | { kind: 'stale'; reasons: LessonEvalStaleReason[]; text: string }
  | { kind: 'failed'; error: string }
  | {
      kind: 'complete';
      /** "7 of 8 passed with the lesson, 8 of 8 without it." */
      countsText: string;
      regressions: string[];
      newlyPassing: string[];
      /** Cases whose call errored on either side; not in the counts. */
      notRun: string[];
      cases: LessonEvalCaseView[];
      computedAt: string;
    };

export const LESSON_EVAL_NOISE_NOTE =
  'Each case is a single model reply, so one run is noisy. Re-run before reading much into a single case.';

export const NO_EVALS_TEXT = 'No evidence: this skill has no evals.';

const STALE_TEXT: Record<LessonEvalStaleReason, string> = {
  skill_changed: 'the skill changed',
  lesson_changed: 'the lesson text changed',
  evals_changed: 'the evals changed',
  merge_changed: 'a different merge choice is selected',
};

export function describeStaleReasons(reasons: LessonEvalStaleReason[]): string {
  const parts = reasons.map((r) => STALE_TEXT[r]);
  return `Out of date: ${parts.join(', ')} since this ran. Re-run to see evidence for the lesson as it is now.`;
}

/**
 * @param imp the pending record from `GET /skill-improvements`
 * @param mergeIntoLessonId the merge choice selected now (null: a new lesson)
 * @param requested a run was just requested from this screen
 */
export function lessonEvalView(
  imp: any,
  mergeIntoLessonId: string | null,
  requested = false,
): LessonEvalView {
  const status = imp?.evalStatus ?? {};
  const evidence = imp?.evidence?.evals ?? null;
  if (status.running || requested) return { kind: 'running' };
  // A run that ended without storing its evidence: say why, never fall back
  // to showing older evidence as if it were this run's.
  if (
    status.lastRunError &&
    (!evidence || String(status.lastRunEndedAt ?? '') > String(evidence.computedAt ?? ''))
  ) {
    return { kind: 'failed', error: String(status.lastRunError) };
  }
  if (!evidence) return status.hasEvals ? { kind: 'none' } : { kind: 'no_evals' };

  const reasons: LessonEvalStaleReason[] = Array.isArray(status.staleReasons)
    ? [...status.staleReasons]
    : [];
  if ((evidence.mergeIntoLessonId ?? null) !== (mergeIntoLessonId ?? null)) {
    reasons.push('merge_changed');
  }
  if (reasons.length) return { kind: 'stale', reasons, text: describeStaleReasons(reasons) };
  if (!status.hasEvals) return { kind: 'no_evals' };

  if (evidence.status === 'failed') {
    return { kind: 'failed', error: evidence.error || 'Unknown error.' };
  }
  const graded = Number(evidence.graded ?? 0);
  const cases: LessonEvalCaseView[] = Array.isArray(evidence.cases) ? evidence.cases : [];
  const notRun: string[] = Array.isArray(evidence.notRun) ? evidence.notRun : [];
  const ungraded = cases.filter(
    (c) =>
      c.with !== null && c.without !== null && (c.with === 'ungraded' || c.without === 'ungraded'),
  ).length;
  const countsText =
    `${evidence.withLessonPassed ?? 0} of ${graded} passed with the lesson, ` +
    `${evidence.withoutLessonPassed ?? 0} of ${graded} without it.` +
    (ungraded > 0 ? ` ${ungraded} case${ungraded === 1 ? ' has' : 's have'} no assertions.` : '') +
    (notRun.length > 0
      ? ` ${notRun.length} case${notRun.length === 1 ? '' : 's'} did not run and ${notRun.length === 1 ? 'is' : 'are'} not counted.`
      : '');
  return {
    kind: 'complete',
    countsText,
    regressions: Array.isArray(evidence.regressions) ? evidence.regressions : [],
    newlyPassing: Array.isArray(evidence.newlyPassing) ? evidence.newlyPassing : [],
    notRun,
    cases: [...cases.filter((c) => c.regression), ...cases.filter((c) => !c.regression)],
    computedAt: String(evidence.computedAt ?? ''),
  };
}

export function verdictText(v: LessonEvalCaseView['with']): string {
  if (v === 'pass') return 'pass';
  if (v === 'fail') return 'fail';
  if (v === 'ungraded') return 'no assertions';
  return 'did not run';
}
