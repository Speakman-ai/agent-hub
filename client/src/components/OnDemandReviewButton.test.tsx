import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api } from '../utils/api';
import OnDemandReviewButton from './OnDemandReviewButton';
import type { OnDemandReviewSummary } from '@shared/utils/onDemandReview';

const session = {
  id: 's1',
  runner_kind: 'desktop',
  runner_machine_id: 'm1',
  runner_online: true,
  owner_user_id: 'u1',
};

function review(over: Partial<OnDemandReviewSummary> = {}): OnDemandReviewSummary {
  return {
    id: 'r1',
    sessionId: 's1',
    status: 'running',
    verdict: null,
    startedAt: 1_000,
    endedAt: null,
    baseBranch: 'main',
    headSha: null,
    message: null,
    baseNote: null,
    ranOn: 'Mac',
    changedFileCount: 2,
    partial: false,
    changesInProgress: false,
    findings: [],
    ...over,
  };
}

afterEach(() => vi.restoreAllMocks());

function renderButton(props: Partial<Parameters<typeof OnDemandReviewButton>[0]> = {}) {
  return render(
    <OnDemandReviewButton
      session={session}
      currentUserId="u1"
      machineId="m1"
      localServer={false}
      now={() => 43_000}
      {...props}
    />,
  );
}

describe('<OnDemandReviewButton />', () => {
  it('keeps a started review when the initial read answers after the start', async () => {
    let answerInitialRead!: (v: { review: null; history: []; running: false }) => void;
    vi.spyOn(api, 'getOnDemandReview').mockReturnValueOnce(
      new Promise((resolve) => (answerInitialRead = resolve)) as never,
    );
    vi.spyOn(api, 'startOnDemandReview').mockResolvedValue({
      review: review(),
      alreadyRunning: false,
    });
    renderButton();
    fireEvent.click(screen.getByTestId('on-demand-review-start'));
    await screen.findByTestId('on-demand-review-progress');

    // The read sent on mount saw no review; it must not clear the running one.
    await act(async () => {
      answerInitialRead({ review: null, history: [], running: false });
    });
    expect(screen.getByTestId('on-demand-review-progress')).toBeTruthy();
    expect(screen.getByTestId('on-demand-review-cancel')).toBeTruthy();
  });

  it('starts a review, shows elapsed time and Cancel, then the result', async () => {
    const get = vi
      .spyOn(api, 'getOnDemandReview')
      .mockResolvedValue({ review: null, history: [], running: false });
    vi.spyOn(api, 'startOnDemandReview').mockResolvedValue({
      review: review(),
      alreadyRunning: false,
    });
    const cancel = vi
      .spyOn(api, 'cancelOnDemandReview')
      .mockResolvedValue({ review: review({ status: 'cancelled', endedAt: 42_000 }) });
    renderButton();
    await waitFor(() => expect(get).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('on-demand-review-start'));
    await screen.findByTestId('on-demand-review-progress');
    expect(screen.getByTestId('on-demand-review-progress').textContent).toContain('Reviewing 0:42');

    get.mockResolvedValue({
      review: review({ status: 'cancelled', endedAt: 42_000 }),
      history: [],
      running: false,
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('on-demand-review-cancel'));
    });
    expect(cancel).toHaveBeenCalledWith('s1');
    await screen.findByTestId('on-demand-review-result');
    expect(screen.getByTestId('on-demand-review-result').textContent).toBe('Cancelled');
  });

  it('shows a finished review as approved or as its finding count', async () => {
    vi.spyOn(api, 'getOnDemandReview').mockResolvedValue({
      review: review({
        status: 'changes_requested',
        endedAt: 40_000,
        findings: [
          { id: 'f1', path: 'a.ts', lineStart: 1, lineEnd: 1, severity: 6, body: 'x' },
          { id: 'f2', path: 'b.ts', lineStart: 2, lineEnd: 2, severity: 5, body: 'y' },
        ],
      }),
      history: [],
      running: false,
    });
    renderButton();
    expect((await screen.findByTestId('on-demand-review-result')).textContent).toBe('2 findings');
  });

  it('shows the refusal as a toast', async () => {
    vi.spyOn(api, 'getOnDemandReview').mockResolvedValue({
      review: null,
      history: [],
      running: false,
    });
    vi.spyOn(api, 'startOnDemandReview').mockRejectedValue(new Error('Finalize is reviewing.'));
    const showToast = vi.fn();
    renderButton({ showToast });
    fireEvent.click(screen.getByTestId('on-demand-review-start'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Finalize is reviewing.', 'error'));
  });

  it('renders nothing for a session on another machine', () => {
    const get = vi.spyOn(api, 'getOnDemandReview');
    const { container } = renderButton({ machineId: 'other' });
    expect(container.textContent).toBe('');
    expect(get).not.toHaveBeenCalled();
  });
});
