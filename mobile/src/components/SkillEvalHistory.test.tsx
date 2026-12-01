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

vi.mock('../utils/api', () => ({
  api: { getSkillEvalRuns: vi.fn(), compareSkillEvalRun: vi.fn() },
}));

const { api } = await import('../utils/api');
const { default: SkillEvalHistory, describeComparison } = await import('./SkillEvalHistory');

const run = {
  id: 'r2',
  createdAt: '2026-12-01T06:00:00.000Z',
  skillHash: 'abcdef1234567890',
  total: 3,
  graded: 3,
  withSkillPassed: 2,
  baselinePassed: 1,
};

const comparison = {
  previousRunId: 'r1',
  currentRunId: 'r2',
  skillChanged: false,
  evalsChanged: false,
  counts: { newly_passing: 0, newly_failing: 1, unchanged: 2, added: 0, removed: 0, ungraded: 0 },
  previous: { total: 3, graded: 3, withSkillPassed: 3, baselinePassed: 1 },
  current: { total: 3, graded: 3, withSkillPassed: 2, baselinePassed: 1 },
  cases: [{ evalId: 'happy', change: 'newly_failing', definitionChanged: false }],
};

function text(r: ReactTestRenderer): string {
  return r.root
    .findAll((n) => (n.type as unknown) === 'Text')
    .map((n) =>
      [n.props.children]
        .flat()
        .filter((c) => typeof c === 'string')
        .join(''),
    )
    .join('\n');
}

describe('SkillEvalHistory (mobile)', () => {
  beforeEach(() => {
    vi.mocked(api.getSkillEvalRuns).mockReset();
    vi.mocked(api.compareSkillEvalRun).mockReset();
  });

  it('lists runs and compares one with the previous run using counts', async () => {
    vi.mocked(api.getSkillEvalRuns).mockResolvedValue({ runs: [run], total: 1 });
    vi.mocked(api.compareSkillEvalRun).mockResolvedValue({ comparison });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = TestRenderer.create(<SkillEvalHistory projectId="p" skillId="tester" />);
    });
    expect(text(r)).toContain('with skill 2/3 · baseline 1/3 · 3 cases');
    expect(text(r)).toContain('noisy');

    const btn = r.root.find((n) => n.props.testID === 'skill-eval-compare-btn-r2');
    await act(async () => {
      await btn.props.onPress();
    });
    expect(api.compareSkillEvalRun).toHaveBeenCalledWith('p', 'tester', 'r2');
    const all = text(r);
    expect(all).toContain('With skill 2/3 passed, before 3/3');
    expect(all).toContain('1 now fails · 2 same result');
    expect(all).toContain('any difference is model variation');
    expect(all).not.toMatch(/improve|regress/i);
  });

  it('describes a comparison with a count per change', () => {
    expect(describeComparison(comparison)).toBe('1 now fails · 2 same result');
  });

  it('drops a late response for the previous skill after switching skills', async () => {
    let resolveOld!: (v: any) => void;
    vi.mocked(api.getSkillEvalRuns).mockImplementation((_p: string, skillId: string) =>
      skillId === 'old'
        ? new Promise((resolve) => {
            resolveOld = resolve;
          })
        : Promise.resolve({ runs: [{ ...run, id: 'new-run' }], total: 1 }),
    );
    let r!: ReactTestRenderer;
    await act(async () => {
      r = TestRenderer.create(<SkillEvalHistory projectId="p" skillId="old" />);
    });
    await act(async () => {
      r.update(<SkillEvalHistory projectId="p" skillId="new" />);
    });
    await act(async () => {
      resolveOld({ runs: [{ ...run, id: 'old-run' }], total: 1 });
    });
    const ids = r.root
      .findAll(
        (n) => typeof n.props.testID === 'string' && n.props.testID.startsWith('skill-eval-run-'),
      )
      .map((n) => n.props.testID);
    expect(ids).toEqual(['skill-eval-run-new-run']);
  });

  it("keeps one run's comparison failure out of another run's comparison", async () => {
    vi.mocked(api.getSkillEvalRuns).mockResolvedValue({
      runs: [
        { ...run, id: 'ra' },
        { ...run, id: 'rb' },
      ],
      total: 2,
    });
    let rejectA!: (e: Error) => void;
    vi.mocked(api.compareSkillEvalRun).mockImplementation((_p, _s, runId: string) =>
      runId === 'ra'
        ? new Promise((_r, reject) => {
            rejectA = reject;
          })
        : new Promise(() => {}),
    );
    let r!: ReactTestRenderer;
    await act(async () => {
      r = TestRenderer.create(<SkillEvalHistory projectId="p" skillId="tester" />);
    });
    const press = async (id: string) => {
      const btn = r.root.find((n) => n.props.testID === `skill-eval-compare-btn-${id}`);
      await act(async () => {
        void btn.props.onPress();
      });
    };
    await press('ra');
    await press('rb');
    await act(async () => {
      rejectA(new Error('compare A failed'));
    });
    const rowB = r.root.find((n) => n.props.testID === 'skill-eval-run-rb');
    const rowText = rowB
      .findAll((n) => (n.type as unknown) === 'Text')
      .map((n) => [n.props.children].flat().join(''))
      .join('\n');
    expect(rowText).not.toContain('compare A failed');
    expect(rowText).toContain('Loading');
  });
});
