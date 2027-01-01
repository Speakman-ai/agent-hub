import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

(vi as any).mock('../../hooks/useFinalizeRun.js', async () => {
  const actual = await vi.importActual('../../hooks/useFinalizeRun.js');
  return {
    ...actual,
    useFinalizeRun: vi.fn(),
  };
});

import { useFinalizeRun } from '../../hooks/useFinalizeRun';
import FinalizeChecksLiveBlock from './FinalizeChecksLiveBlock';

describe('FinalizeChecksLiveBlock', () => {
  it('renders live step rows during the tasks phase', () => {
    (useFinalizeRun as any).mockReturnValue({
      run: { id: 'run-1', status: 'running', phase: 'tasks' },
      steps: [
        { index: 1, name: 'lint', state: 'passed', exitCode: 0, startedAt: 1, endedAt: 2 },
        { index: 2, name: 'test', state: 'running', exitCode: null, startedAt: 3, endedAt: null },
      ],
      phase: 'tasks',
      status: 'running',
    });

    render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(screen.getByTestId('finalize-checks-live-block')).toBeInTheDocument();
    expect(screen.getByText('test running…')).toBeInTheDocument();
    expect(screen.getByText('lint')).toBeInTheDocument();
  });

  it('says what an approved run waits for once its checks passed', () => {
    const run = { id: 'run-1', status: 'running', phase: 'tasks' };
    const hook = {
      steps: [{ index: 1, name: 'lint', state: 'passed', exitCode: 0, startedAt: 1, endedAt: 2 }],
      phase: 'tasks',
      status: 'running',
    };
    // As the API stores it (JSON text) and as the live event carries it.
    const detail = { kind: 'waiting_for_landing_turn', runsAhead: 1, since: '2026-12-27T00:00Z' };
    for (const phase_detail of [JSON.stringify(detail), detail]) {
      (useFinalizeRun as any).mockReturnValue({ ...hook, run: { ...run, phase_detail } });
      const { unmount } = render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
      expect(
        screen.getByText('Passed. Waiting for another run with conflicting changes to land first'),
      ).toBeInTheDocument();
      expect(screen.queryByText('Running checks…')).toBeNull();
      unmount();
    }

    (useFinalizeRun as any).mockReturnValue({ ...hook, run: { ...run, phase_detail: null } });
    render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(screen.getByText('Running checks…')).toBeInTheDocument();
  });

  it('shows a run that waits for disk space, which is still in its review phase', () => {
    const phase_detail = {
      ...{ kind: 'waiting_for_disk_space', disk: 'system disk', free: '35.8 MB', needed: '2.3 GB' },
      since: '2026-12-31T07:00:00Z',
    };
    const hook = {
      steps: [{ index: 1, name: 'lint', state: 'failed', exitCode: 1, startedAt: 1, endedAt: 2 }],
      phase: 'review',
      status: 'reviewing',
    };
    const run = { id: 'run-1', status: 'reviewing', phase: 'review' };
    (useFinalizeRun as any).mockReturnValue({ ...hook, run: { ...run, phase_detail } });
    const { unmount } = render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(
      screen.getByText(
        "The Hub's system disk is full. Waiting for space (35.8 MB free, 2.3 GB needed)",
      ),
    ).toBeInTheDocument();
    // The step is from the round before.
    expect(screen.queryByText('lint')).toBeNull();
    expect(screen.queryByText('Starting checks…')).toBeNull();
    unmount();

    (useFinalizeRun as any).mockReturnValue({ ...hook, run: { ...run, phase_detail: null } });
    render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(screen.queryByTestId('finalize-checks-live-block')).toBeNull();
  });

  it('stays visible while a fix is dispatched for a failed checks round', () => {
    (useFinalizeRun as any).mockReturnValue({
      run: { id: 'run-1', status: 'dispatching', phase: 'dispatching' },
      steps: [
        { index: 1, name: 'lint', state: 'passed', exitCode: 0, startedAt: 1, endedAt: 2 },
        { index: 2, name: 'test', state: 'failed', exitCode: 1, startedAt: 3, endedAt: 4 },
      ],
      phase: 'dispatching',
      status: 'dispatching',
      // The hook resolved that this dispatch came from the `tasks` phase.
      awaitingChecksFix: true,
    });

    render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(screen.getByTestId('finalize-checks-live-block')).toBeInTheDocument();
    expect(screen.getByText('Fixing failed checks…')).toBeInTheDocument();
    expect(screen.getByText('test')).toBeInTheDocument();
  });

  it('does not resurrect the checks box during a review-phase fix dispatch', () => {
    (useFinalizeRun as any).mockReturnValue({
      run: { id: 'run-1', status: 'dispatching', phase: 'dispatching' },
      // All checks passed earlier; this dispatch is for reviewer-requested
      // changes, so the checks box must stay hidden.
      steps: [
        { index: 1, name: 'lint', state: 'passed', exitCode: 0, startedAt: 1, endedAt: 2 },
        { index: 2, name: 'test', state: 'passed', exitCode: 0, startedAt: 3, endedAt: 4 },
      ],
      phase: 'dispatching',
      status: 'dispatching',
      awaitingChecksFix: false,
    });

    const { container } = render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(container!.firstChild).toBeNull();
  });

  // Reviewer-flagged regression: the common flow is fail checks → dispatch fix
  // → checks pass → reviewer requests changes. A stale `failed` step row from
  // the earlier checks round can linger in the hook's merged step list, so the
  // box must NOT be gated on `steps.some(failed)` — only on the hook's
  // phase-derived `awaitingChecksFix` (false here, since this dispatch came
  // from `review`).
  it('stays hidden on a review dispatch even when a stale failed step row lingers', () => {
    (useFinalizeRun as any).mockReturnValue({
      run: { id: 'run-1', status: 'dispatching', phase: 'dispatching' },
      steps: [
        { index: 1, name: 'lint', state: 'passed', exitCode: 0, startedAt: 1, endedAt: 2 },
        // Stale failure carried over from a prior round that the later passing
        // round never overwrote (e.g. the fix removed/renamed the step).
        { index: 9, name: 'old-e2e', state: 'failed', exitCode: 1, startedAt: 3, endedAt: 4 },
      ],
      phase: 'dispatching',
      status: 'dispatching',
      awaitingChecksFix: false,
    });

    const { container } = render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(container!.firstChild).toBeNull();
  });

  it('renders nothing when finalize is not running checks', () => {
    (useFinalizeRun as any).mockReturnValue({
      run: { id: 'run-1', status: 'reviewing', phase: 'review' },
      steps: [],
      phase: 'review',
      status: 'reviewing',
    });

    const { container } = render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(container!.firstChild).toBeNull();
  });

  it('shows the jobs that run next to the review, and the others queued', () => {
    const show = (first: string) =>
      (useFinalizeRun as any).mockReturnValue({
        run: { id: 'run-1', status: 'reviewing', phase: 'review' },
        steps: [
          { index: 1, name: 'rules', state: first },
          { index: 2, name: 'tests', state: 'queued' },
        ],
        phase: 'review',
        status: 'reviewing',
      });
    show('running');
    const { rerender } = render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(screen.getByText('rules running…')).toBeInTheDocument();
    show('passed');
    rerender(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-2" />);
    expect(screen.getByText('The other jobs start after the review')).toBeInTheDocument();
  });

  it('stays after QA while the run waits to land, with the current number of runs ahead', () => {
    const waiting = (runsAhead: number) =>
      (useFinalizeRun as any).mockReturnValue({
        run: {
          id: 'run-1',
          status: 'running',
          phase: 'qa',
          phase_detail: {
            kind: 'waiting_for_landing_turn',
            runsAhead,
            since: '2026-12-28T10:00:00Z',
          },
        },
        steps: [{ index: 0, name: 'test', state: 'passed' }],
        phase: 'qa',
        status: 'running',
      });
    waiting(3);
    const view = render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(view.container).toHaveTextContent('Waiting for 3 other runs');
    waiting(2);
    view.rerender(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(view.container).toHaveTextContent('Waiting for 2 other runs');
  });

  it('goes away once the run moves on to QA', () => {
    (useFinalizeRun as any).mockReturnValue({
      run: { id: 'run-1', status: 'running', phase: 'qa' },
      steps: [{ index: 0, name: 'test', state: 'passed' }],
      phase: 'qa',
      status: 'running',
    });

    const { container } = render(<FinalizeChecksLiveBlock sessionId="sess-1" projectId="proj-1" />);
    expect(container!.firstChild).toBeNull();
  });
});
