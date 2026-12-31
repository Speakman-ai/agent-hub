import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../utils/api';
import FinalizeReviewNoticeBlock from './FinalizeReviewNoticeBlock';

const notice = (decision?: Record<string, unknown>) => ({
  content: 'Finalize stopped',
  metadata: JSON.stringify({
    kind: 'finalize_review_not_converging',
    runId: 'r1',
    ...(decision ? { decision: { sessionId: 's1', files: ['a.ts'], ...decision } } : {}),
  }),
});

afterEach(() => vi.restoreAllMocks());

describe('FinalizeReviewNoticeBlock', () => {
  it('names a wait for disk space', () => {
    const content = "The Hub's system disk was full.";
    const metadata = JSON.stringify({ kind: 'finalize_disk_wait', runId: 'r1' });
    render(<FinalizeReviewNoticeBlock message={{ content, metadata }} />);
    expect(screen.getByText('Waiting for disk space')).toBeTruthy();
    expect(screen.getByText(content)).toBeTruthy();
  });

  it('sends the choice and replaces the buttons', async () => {
    const choose = vi.spyOn(api, 'chooseStuckReview').mockResolvedValue({ ok: true });
    render(<FinalizeReviewNoticeBlock message={notice({})} />);
    expect(screen.getByText('Review keeps failing: needs your decision')).toBeTruthy();
    fireEvent.click(screen.getByText('Ship with follow-up cards'));
    await waitFor(() => expect(screen.getByText(/You chose to ship/)).toBeTruthy());
    expect(choose).toHaveBeenCalledWith('s1', 'r1', 'ship');
    expect(screen.queryByText('Keep fixing')).toBeNull();
  });

  it('keeps the buttons and shows why when the choice fails', async () => {
    vi.spyOn(api, 'chooseStuckReview').mockRejectedValue(new Error('already chosen'));
    render(<FinalizeReviewNoticeBlock message={notice({})} />);
    fireEvent.click(screen.getByText('Keep fixing'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('already chosen'));
    expect(screen.getByText('Keep fixing')).toBeTruthy();
  });

  it('lets a person drop a disputed finding or have it fixed', async () => {
    const rule = vi.spyOn(api, 'ruleOnDispute').mockResolvedValue({ ok: true });
    const disputed = {
      content: 'Finalize stopped',
      metadata: JSON.stringify({
        kind: 'finalize_review_disputed',
        runId: 'r1',
        decision: { sessionId: 's1' },
      }),
    };
    const { unmount } = render(<FinalizeReviewNoticeBlock message={disputed} />);
    expect(screen.getByText('Review disputed: needs your decision')).toBeTruthy();
    fireEvent.click(screen.getByText('Drop and continue'));
    await waitFor(() => expect(screen.getByText(/Decided: dropped/)).toBeTruthy());
    expect(rule).toHaveBeenCalledWith('s1', 'r1', 'agent');
    unmount();
    render(<FinalizeReviewNoticeBlock message={disputed} />);
    fireEvent.click(screen.getByText('Make the change'));
    await waitFor(() => expect(rule).toHaveBeenLastCalledWith('s1', 'r1', 'reviewer'));
  });

  it('shows no buttons on a decided notice or one without a decision', () => {
    const { unmount } = render(
      <FinalizeReviewNoticeBlock message={notice({ choice: 'keep_fixing' })} />,
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(/You chose to keep fixing/)).toBeTruthy();
    unmount();
    render(<FinalizeReviewNoticeBlock message={notice()} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Finalize paused')).toBeTruthy();
  });
});
