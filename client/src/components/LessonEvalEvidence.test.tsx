import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

(vi as any).mock('../utils/api.js', () => ({
  api: { runSkillImprovementEvals: vi.fn() },
}));

import LessonEvalEvidence from './LessonEvalEvidence';
import { api } from '../utils/api';

const runMock = api.runSkillImprovementEvals as unknown as ReturnType<typeof vi.fn>;

const fresh = { hasEvals: true, running: false, stale: false, staleReasons: [] };
const evidence = {
  status: 'complete',
  computedAt: '2026-12-01T00:00:00.000Z',
  mergeIntoLessonId: null,
  total: 2,
  graded: 2,
  withLessonPassed: 1,
  withoutLessonPassed: 2,
  regressions: ['format-check'],
  newlyPassing: [],
  cases: [
    { evalId: 'test-cmd', without: 'pass', with: 'pass', regression: false },
    { evalId: 'format-check', without: 'pass', with: 'fail', regression: true },
  ],
};

function imp(extra: any = {}) {
  return { id: 'imp-1', skillId: 'tester', entry: 'Lesson', ...extra };
}

describe('LessonEvalEvidence', () => {
  beforeEach(() => runMock.mockReset());

  it('names regressions first and always shows both counts', () => {
    render(
      <LessonEvalEvidence
        projectId="p"
        canReview
        imp={imp({ evalStatus: fresh, evidence: { evals: evidence } })}
      />,
    );
    expect(screen.getByTestId('lesson-eval-regressions-imp-1').textContent).toContain(
      'format-check',
    );
    expect(screen.getByText('1 of 2 passed with the lesson, 2 of 2 without it.')).toBeTruthy();
    expect(screen.getByText(/one run is noisy/)).toBeTruthy();
    expect(screen.queryByText(/harmful/i)).toBeNull();
  });

  it('shows no evidence for a skill without evals and offers to add some', () => {
    const onAddEvals = vi.fn();
    render(
      <LessonEvalEvidence
        projectId="p"
        canReview
        onAddEvals={onAddEvals}
        imp={imp({
          evalStatus: { hasEvals: false, running: false, stale: null, staleReasons: [] },
        })}
      />,
    );
    expect(screen.getByTestId('lesson-eval-none-imp-1').textContent).toContain(
      'No evidence: this skill has no evals.',
    );
    expect(screen.queryByTestId('lesson-eval-run-imp-1')).toBeNull();
    fireEvent.click(screen.getByText('Add evals with Skill Builder'));
    expect(onAddEvals).toHaveBeenCalled();
  });

  it('treats evidence for another merge choice as out of date, and runs with the choice', async () => {
    runMock.mockResolvedValue({ status: 'running', alreadyRunning: false });
    render(
      <LessonEvalEvidence
        projectId="p"
        canReview
        imp={imp({
          evalStatus: fresh,
          evidence: { evals: evidence },
          similarLessons: [{ lessonId: 'lesson-aaaaaaaa', text: 'x', similarity: 0.9 }],
        })}
      />,
    );
    fireEvent.change(screen.getByTestId('lesson-eval-merge-imp-1'), {
      target: { value: 'lesson-aaaaaaaa' },
    });
    expect(screen.getByTestId('lesson-eval-stale-imp-1')).toBeTruthy();
    expect(screen.queryByTestId('lesson-eval-result-imp-1')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId('lesson-eval-run-imp-1'));
    });
    expect(runMock).toHaveBeenCalledWith('p', 'tester', 'imp-1', 'lesson-aaaaaaaa');
    const button = screen.getByTestId('lesson-eval-run-imp-1') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it('shows why a run could not happen', () => {
    render(
      <LessonEvalEvidence
        projectId="p"
        canReview
        imp={imp({
          evalStatus: fresh,
          evidence: {
            evals: { ...evidence, status: 'failed', error: 'No AI account is connected' },
          },
        })}
      />,
    );
    expect(screen.getByTestId('lesson-eval-failed-imp-1').textContent).toContain(
      'No AI account is connected',
    );
  });

  it('stops waiting when the run ends without stored evidence, and says why', async () => {
    runMock.mockResolvedValue({ status: 'running', alreadyRunning: false });
    const { rerender } = render(
      <LessonEvalEvidence projectId="p" canReview imp={imp({ evalStatus: fresh })} />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('lesson-eval-run-imp-1'));
    });
    expect((screen.getByTestId('lesson-eval-run-imp-1') as HTMLButtonElement).disabled).toBe(true);
    rerender(
      <LessonEvalEvidence
        projectId="p"
        canReview
        imp={imp({
          evalStatus: {
            ...fresh,
            lastRunEndedAt: '2026-12-02T00:00:00.000Z',
            lastRunError: 'Could not save the eval evidence: EACCES',
          },
        })}
      />,
    );
    expect(screen.getByTestId('lesson-eval-failed-imp-1').textContent).toContain('EACCES');
    expect((screen.getByTestId('lesson-eval-run-imp-1') as HTMLButtonElement).disabled).toBe(false);
  });
});
