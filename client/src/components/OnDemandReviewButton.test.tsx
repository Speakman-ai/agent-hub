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

  it('shows why a running review waits to retry', async () => {
    const wait =
      'Reviewer model gpt-6-astra (Codex) is at capacity. Waiting to retry (attempt 2 of 2)';
    vi.spyOn(api, 'getOnDemandReview').mockResolvedValue({
      review: review({ message: wait }),
      history: [],
      running: true,
    } as never);
    renderButton();
    expect((await screen.findByTestId('on-demand-review-retry-wait')).textContent).toBe(wait);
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
    expect(screen.getByTestId('on-demand-review-progress').textContent).toContain(
      'Reviewing against main 0:42',
    );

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

describe('<OnDemandReviewButton /> branch choice', () => {
  const branches = {
    supported: true,
    message: null,
    defaultBranch: 'main',
    baseChoice: null as string | null,
    branches: [
      {
        name: 'release/2.3',
        local: false,
        remote: true,
        remotes: ['upstream'],
        isDefault: false,
        remembered: false,
        recent: false,
        committedAt: 10,
      },
      {
        name: 'main',
        local: true,
        remote: true,
        remotes: ['origin'],
        isDefault: true,
        remembered: false,
        recent: false,
        committedAt: 5,
      },
    ],
  };

  it('starts against the default with one press, sending no branch', async () => {
    vi.spyOn(api, 'getOnDemandReview').mockResolvedValue({
      review: null,
      history: [],
      running: false,
      baseChoice: null,
    });
    const start = vi
      .spyOn(api, 'startOnDemandReview')
      .mockResolvedValue({ review: review(), alreadyRunning: false });
    renderButton();
    expect(screen.getByTestId('on-demand-review-start').textContent).toBe('Review');
    fireEvent.click(screen.getByTestId('on-demand-review-start'));
    await waitFor(() => expect(start).toHaveBeenCalledWith('s1', {}));
  });

  it('picks a branch from the menu, marks the default, and shows the remembered one', async () => {
    const get = vi.spyOn(api, 'getOnDemandReview').mockResolvedValue({
      review: null,
      history: [],
      running: false,
      baseChoice: null,
    });
    vi.spyOn(api, 'listOnDemandReviewBranches').mockResolvedValue(branches);
    const start = vi.spyOn(api, 'startOnDemandReview').mockResolvedValue({
      review: review({ status: 'approved', endedAt: 42_000, baseBranch: 'release/2.3' }),
      alreadyRunning: false,
    });
    renderButton();
    await waitFor(() => expect(get).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('on-demand-review-branch-toggle'));
    const items = await screen.findAllByTestId('on-demand-review-branch');
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringContaining('release/2.3'),
      expect.stringContaining('default'),
    ]);
    // A branch only upstream has is labelled with upstream, not origin.
    expect(items[0].textContent).toContain('upstream');
    expect(items[0].textContent).not.toContain('origin');
    fireEvent.click(items[0]);
    await waitFor(() => expect(start).toHaveBeenCalledWith('s1', { baseBranch: 'release/2.3' }));
    expect(screen.getByTestId('on-demand-review-start').textContent).toBe(
      'Review against release/2.3',
    );
  });

  it('offers Use project default when a branch is remembered', async () => {
    vi.spyOn(api, 'getOnDemandReview').mockResolvedValue({
      review: null,
      history: [],
      running: false,
      baseChoice: 'release/2.3',
    });
    vi.spyOn(api, 'listOnDemandReviewBranches').mockResolvedValue({
      ...branches,
      baseChoice: 'release/2.3',
    });
    const start = vi
      .spyOn(api, 'startOnDemandReview')
      .mockResolvedValue({ review: review(), alreadyRunning: false });
    renderButton();
    await waitFor(() =>
      expect(screen.getByTestId('on-demand-review-start').textContent).toBe(
        'Review against release/2.3',
      ),
    );
    fireEvent.click(screen.getByTestId('on-demand-review-branch-toggle'));
    fireEvent.click(await screen.findByTestId('on-demand-review-use-default'));
    await waitFor(() => expect(start).toHaveBeenCalledWith('s1', { baseBranch: null }));
  });

  it('refuses an invalid typed name before asking the Hub', async () => {
    vi.spyOn(api, 'getOnDemandReview').mockResolvedValue({
      review: null,
      history: [],
      running: false,
    });
    vi.spyOn(api, 'listOnDemandReviewBranches').mockResolvedValue(branches);
    const start = vi.spyOn(api, 'startOnDemandReview');
    renderButton();
    fireEvent.click(screen.getByTestId('on-demand-review-branch-toggle'));
    const search = await screen.findByTestId('on-demand-review-branch-search');
    fireEvent.change(search, { target: { value: 'a..b' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect((await screen.findByTestId('on-demand-review-branch-problem')).textContent).toMatch(
      /not a valid branch name/,
    );
    expect(start).not.toHaveBeenCalled();
  });
});
