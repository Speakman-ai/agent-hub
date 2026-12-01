import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi, beforeEach } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  StyleSheet: { create: (styles: unknown) => styles },
}));

vi.mock('../utils/api', () => ({ api: { runSkillImprovementEvals: vi.fn() } }));

const { api } = await import('../utils/api');
const { default: LessonEvalEvidence } = await import('./LessonEvalEvidence');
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

function textOf(node: any): string {
  return node
    .findAll((n: any) => n.type === 'Text')
    .map((n: any) => n.children.join(''))
    .join('\n');
}

function mount(imp: any, props: any = {}): ReactTestRenderer {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(
      React.createElement(LessonEvalEvidence, {
        projectId: 'p',
        canReview: true,
        imp: { id: 'imp-1', skillId: 'tester', entry: 'Lesson', ...imp },
        ...props,
      }),
    );
  });
  return tree;
}

describe('mobile LessonEvalEvidence', () => {
  beforeEach(() => runMock.mockReset());

  it('names regressions first and shows both counts', () => {
    const tree = mount({ evalStatus: fresh, evidence: { evals: evidence } });
    const box = tree.root.findByProps({ testID: 'lesson-eval-regressions-imp-1' });
    expect(textOf(box)).toContain('format-check');
    expect(textOf(tree.root)).toContain('1 of 2 passed with the lesson, 2 of 2 without it.');
    expect(textOf(tree.root)).toContain('one run is noisy');
  });

  it('shows no evidence for a skill without evals, with no run button', () => {
    const onAddEvals = vi.fn();
    const tree = mount({ evalStatus: { hasEvals: false, staleReasons: [] } }, { onAddEvals });
    expect(textOf(tree.root.findByProps({ testID: 'lesson-eval-none-imp-1' }))).toContain(
      'No evidence: this skill has no evals.',
    );
    expect(tree.root.findAllByProps({ testID: 'lesson-eval-run-imp-1' })).toHaveLength(0);
  });

  it('runs with the chosen merge target and marks old evidence out of date', async () => {
    runMock.mockResolvedValue({ status: 'running', alreadyRunning: false });
    const tree = mount({
      evalStatus: fresh,
      evidence: { evals: evidence },
      similarLessons: [{ lessonId: 'lesson-aaaaaaaa', text: 'x', similarity: 0.9 }],
    });
    act(() => {
      tree.root.findByProps({ testID: 'lesson-eval-merge-imp-1-lesson-aaaaaaaa' }).props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: 'lesson-eval-stale-imp-1' }).length).toBeGreaterThan(
      0,
    );
    await act(async () => {
      await tree.root.findByProps({ testID: 'lesson-eval-run-imp-1' }).props.onPress();
    });
    expect(runMock).toHaveBeenCalledWith('p', 'tester', 'imp-1', 'lesson-aaaaaaaa');
  });

  it('shows why a run could not happen', () => {
    const tree = mount({
      evalStatus: fresh,
      evidence: { evals: { ...evidence, status: 'failed', error: 'No AI account is connected' } },
    });
    expect(textOf(tree.root.findByProps({ testID: 'lesson-eval-failed-imp-1' }))).toContain(
      'No AI account is connected',
    );
  });
});
