import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

(vi as any).mock('../utils/api', () => ({
  api: { retireSkillLesson: vi.fn(), restoreSkillLesson: vi.fn() },
}));
(vi as any).mock('../utils/auth', () => ({
  hasRole: () => false,
  isLocalBundledDeployment: () => false,
}));

import { LearnedLessonsSection, type SkillLessonView } from './LearnedLessonsSection';

const lesson = (patch: Partial<SkillLessonView> = {}): SkillLessonView => ({
  id: 'lesson-11111111',
  skillId: 'deploy',
  text: 'Run migrations first.',
  status: 'active',
  origin: 'approved',
  createdAt: '2026-07-14T00:00:00.000Z',
  sessionId: null,
  agentId: null,
  helpful: 1,
  harmful: 5,
  history: [],
  ...patch,
});

afterEach(cleanup);

describe('LearnedLessonsSection review flag', () => {
  it('shows the sample size and flags a net-harmful lesson for review', () => {
    render(
      <LearnedLessonsSection
        projectId="p"
        lessons={[lesson({ review: { flagged: true, samples: 6, minSamples: 5 } })]}
      />,
    );
    expect(screen.getByText(/6 credited/)).toBeTruthy();
    const flag = screen.getByTestId('lesson-review-lesson-11111111');
    expect(flag.textContent).toBe('Review this lesson');
    expect(flag.getAttribute('title')).toContain('5 of 6 credited runs');
    expect(flag.getAttribute('title')).toContain('correlation, not proof');
  });

  it('does not flag an unflagged or retired lesson', () => {
    render(
      <LearnedLessonsSection
        projectId="p"
        lessons={[
          lesson({ review: { flagged: false, samples: 2, minSamples: 5 } }),
          lesson({
            id: 'lesson-22222222',
            status: 'retired',
            review: { flagged: true, samples: 6, minSamples: 5 },
          }),
        ]}
      />,
    );
    expect(screen.queryByText('Review this lesson')).toBeNull();
  });
});
