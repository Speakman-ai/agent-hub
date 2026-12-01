import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

vi.mock('../utils/api', () => ({
  api: {
    getSkillEvalRuns: vi.fn(),
    compareSkillEvalRun: vi.fn(),
  },
}));

const { api } = await import('../utils/api');
const { default: SkillEvalHistory, describeComparison } = await import('./SkillEvalHistory');

const run = (id: string, withSkillPassed: number) => ({
  id,
  createdAt: '2026-12-01T06:00:00.000Z',
  skillHash: 'abcdef1234567890',
  total: 3,
  graded: 3,
  withSkillPassed,
  baselinePassed: 1,
});

const comparison = {
  previousRunId: 'r1',
  currentRunId: 'r2',
  skillChanged: true,
  evalsChanged: false,
  counts: { newly_passing: 1, newly_failing: 0, unchanged: 2, added: 0, removed: 0, ungraded: 0 },
  previous: { total: 3, graded: 3, withSkillPassed: 1, baselinePassed: 1 },
  current: { total: 3, graded: 3, withSkillPassed: 2, baselinePassed: 1 },
  cases: [
    { evalId: 'happy', change: 'newly_passing', definitionChanged: false },
    { evalId: 'edge', change: 'unchanged', definitionChanged: true },
  ],
};

describe('SkillEvalHistory', () => {
  beforeEach(() => {
    vi.mocked(api.getSkillEvalRuns).mockReset();
    vi.mocked(api.compareSkillEvalRun).mockReset();
  });

  it('lists stored runs with pass counts and the case count', async () => {
    vi.mocked(api.getSkillEvalRuns).mockResolvedValue({ runs: [run('r2', 2)], total: 1 });
    render(<SkillEvalHistory projectId="p" skillId="tester" />);
    const row = await screen.findByTestId('skill-eval-run-r2');
    expect(row.textContent).toContain('with skill 2/3');
    expect(row.textContent).toContain('baseline 1/3');
    expect(row.textContent).toContain('3 cases');
    expect(row.textContent).toContain('abcdef12');
    expect(screen.getByTestId('skill-eval-history-tester').textContent).toContain('noisy');
  });

  it('compares a run with the previous one and shows counts, not a verdict', async () => {
    vi.mocked(api.getSkillEvalRuns).mockResolvedValue({ runs: [run('r2', 2)], total: 1 });
    vi.mocked(api.compareSkillEvalRun).mockResolvedValue({ comparison });
    render(<SkillEvalHistory projectId="p" skillId="tester" />);
    fireEvent.click(await screen.findByTestId('skill-eval-compare-btn-r2'));
    const box = await screen.findByTestId('skill-eval-compare-r2');
    expect(api.compareSkillEvalRun).toHaveBeenCalledWith('p', 'tester', 'r2');
    expect(box.textContent).toContain('With skill 2/3 passed, before 1/3');
    expect(box.textContent).toContain('1 now passes · 2 same result');
    expect(box.textContent).toContain('The skill text changed');
    expect(box.textContent).toContain('(case edited)');
    expect(box.textContent).not.toMatch(/improve|regress/i);
  });

  it('says when there is no earlier run', async () => {
    vi.mocked(api.getSkillEvalRuns).mockResolvedValue({ runs: [run('r1', 1)], total: 1 });
    vi.mocked(api.compareSkillEvalRun).mockResolvedValue({ previous: null, comparison: null });
    render(<SkillEvalHistory projectId="p" skillId="tester" />);
    fireEvent.click(await screen.findByTestId('skill-eval-compare-btn-r1'));
    await waitFor(() => expect(screen.getByText(/First stored run/)).toBeTruthy());
  });

  it('describes a comparison with counts for each change that happened', () => {
    expect(describeComparison(comparison)).toBe('1 now passes · 2 same result');
  });

  it('drops a late response for the previous skill after switching skills', async () => {
    let resolveOld!: (v: any) => void;
    vi.mocked(api.getSkillEvalRuns).mockImplementation((_p: string, skillId: string) =>
      skillId === 'old'
        ? new Promise((resolve) => {
            resolveOld = resolve;
          })
        : Promise.resolve({ runs: [run('new-run', 2)], total: 1 }),
    );
    const { rerender } = render(<SkillEvalHistory projectId="p" skillId="old" />);
    rerender(<SkillEvalHistory projectId="p" skillId="new" />);
    await screen.findByTestId('skill-eval-run-new-run');

    await act(async () => {
      resolveOld({ runs: [run('old-run', 1)], total: 1 });
    });
    expect(screen.queryByTestId('skill-eval-run-old-run')).toBeNull();
    expect(screen.getByTestId('skill-eval-run-new-run')).toBeTruthy();
  });

  it('clears the previous skill runs while the new skill loads', async () => {
    vi.mocked(api.getSkillEvalRuns).mockResolvedValueOnce({ runs: [run('a-run', 1)], total: 1 });
    vi.mocked(api.getSkillEvalRuns).mockReturnValueOnce(new Promise(() => {}));
    const { rerender } = render(<SkillEvalHistory projectId="p" skillId="a" />);
    await screen.findByTestId('skill-eval-run-a-run');
    rerender(<SkillEvalHistory projectId="p" skillId="b" />);
    await waitFor(() => expect(screen.queryByTestId('skill-eval-run-a-run')).toBeNull());
  });

  it("keeps one run's comparison failure out of another run's comparison", async () => {
    vi.mocked(api.getSkillEvalRuns).mockResolvedValue({
      runs: [run('ra', 1), run('rb', 2)],
      total: 2,
    });
    let rejectA!: (e: Error) => void;
    let resolveB!: (v: any) => void;
    vi.mocked(api.compareSkillEvalRun).mockImplementation((_p, _s, runId: string) =>
      runId === 'ra'
        ? new Promise((_r, reject) => {
            rejectA = reject;
          })
        : new Promise((resolve) => {
            resolveB = resolve;
          }),
    );
    render(<SkillEvalHistory projectId="p" skillId="tester" />);
    fireEvent.click(await screen.findByTestId('skill-eval-compare-btn-ra'));
    fireEvent.click(screen.getByTestId('skill-eval-compare-btn-rb'));

    await act(async () => {
      rejectA(new Error('compare A failed'));
    });
    const rowB = screen.getByTestId('skill-eval-run-rb');
    expect(rowB.textContent).not.toContain('compare A failed');
    expect(rowB.textContent).toContain('Loading');

    await act(async () => {
      resolveB({ comparison: { ...comparison, currentRunId: 'rb' } });
    });
    expect(screen.getByTestId('skill-eval-compare-rb')).toBeTruthy();

    // Reopening A shows its own failure and retries it.
    vi.mocked(api.compareSkillEvalRun).mockRejectedValueOnce(new Error('compare A failed again'));
    fireEvent.click(screen.getByTestId('skill-eval-compare-btn-ra'));
    await waitFor(() =>
      expect(screen.getByTestId('skill-eval-run-ra').textContent).toContain(
        'compare A failed again',
      ),
    );
  });

  it('drops a comparison that finishes after switching away and back to the same skill', async () => {
    vi.mocked(api.getSkillEvalRuns).mockResolvedValue({ runs: [run('ra', 1)], total: 1 });
    let resolveFirst!: (v: any) => void;
    vi.mocked(api.compareSkillEvalRun).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const { rerender } = render(<SkillEvalHistory projectId="p" skillId="a" />);
    fireEvent.click(await screen.findByTestId('skill-eval-compare-btn-ra'));
    rerender(<SkillEvalHistory projectId="p" skillId="b" />);
    rerender(<SkillEvalHistory projectId="p" skillId="a" />);
    // Reopen: a fresh request is pending when the stale one lands.
    vi.mocked(api.compareSkillEvalRun).mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(await screen.findByTestId('skill-eval-compare-btn-ra'));
    await act(async () => {
      resolveFirst({ comparison: { ...comparison, currentRunId: 'ra' } });
    });
    expect(screen.queryByTestId('skill-eval-compare-ra')).toBeNull();
    expect(screen.getByTestId('skill-eval-run-ra').textContent).toContain('Loading');
  });
});
