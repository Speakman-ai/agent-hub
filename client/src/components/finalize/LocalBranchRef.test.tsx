import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

vi.mock('../../utils/api', () => ({
  api: { mergeLocalBranch: vi.fn() },
}));

import { api } from '../../utils/api';
import { LocalBranchMergeButton, LocalBranchRefLabel } from './LocalBranchRef';

const URL = 'local-branch:epic/target...agent-hub/dev/session-1';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('LocalBranchRefLabel', () => {
  it('renders base <- head for a local reference', () => {
    render(<LocalBranchRefLabel url={URL} />);
    expect(screen.getByTestId('local-branch-ref').textContent).toBe(
      'epic/target <- agent-hub/dev/session-1',
    );
  });

  it('renders nothing for a PR URL', () => {
    const { container } = render(<LocalBranchRefLabel url="https://github.com/o/r/pull/1" />);
    expect(container.textContent).toBe('');
  });
});

describe('LocalBranchMergeButton', () => {
  it('merges by card and reports success', async () => {
    (api.mergeLocalBranch as any).mockResolvedValue({ merged: true });
    const onMerged = vi.fn();
    render(
      <LocalBranchMergeButton
        projectId="p"
        url={URL}
        target={{ cardId: 'c1' }}
        onMerged={onMerged}
      />,
    );
    fireEvent.click(screen.getByTestId('local-branch-merge'));
    await waitFor(() => expect(onMerged).toHaveBeenCalled());
    expect(api.mergeLocalBranch).toHaveBeenCalledWith('p', { cardId: 'c1' });
    expect(screen.getByTestId('local-branch-merge').textContent).toContain('Merged');
  });

  it('shows the refusal reason the server returns', async () => {
    (api.mergeLocalBranch as any).mockRejectedValue(new Error('epic/target is checked out'));
    render(<LocalBranchMergeButton projectId="p" url={URL} target={{ runId: 'r1' }} />);
    fireEvent.click(screen.getByTestId('local-branch-merge'));
    expect((await screen.findByTestId('local-branch-merge-error')).textContent).toBe(
      'epic/target is checked out',
    );
  });

  it('starts fresh when the target changes after a merge', async () => {
    (api.mergeLocalBranch as any).mockResolvedValue({ merged: true });
    const { rerender } = render(
      <LocalBranchMergeButton projectId="p" url={URL} target={{ runId: 'r1' }} />,
    );
    fireEvent.click(screen.getByTestId('local-branch-merge'));
    await waitFor(() =>
      expect(screen.getByTestId('local-branch-merge').textContent).toContain('Merged'),
    );
    rerender(<LocalBranchMergeButton projectId="p" url={URL} target={{ runId: 'r2' }} />);
    const button = screen.getByTestId('local-branch-merge') as HTMLButtonElement;
    expect(button.textContent).toContain('Merge');
    expect(button.textContent).not.toContain('Merged');
    expect(button.disabled).toBe(false);
  });

  it('ignores a pending merge that finishes after the target changed', async () => {
    let finish: (v: unknown) => void = () => {};
    (api.mergeLocalBranch as any).mockReturnValueOnce(new Promise((r) => (finish = r)));
    const onMerged = vi.fn();
    const { rerender } = render(
      <LocalBranchMergeButton
        projectId="p"
        url={URL}
        target={{ cardId: 'c1' }}
        onMerged={onMerged}
      />,
    );
    fireEvent.click(screen.getByTestId('local-branch-merge'));
    rerender(
      <LocalBranchMergeButton
        projectId="p"
        url={URL}
        target={{ cardId: 'c2' }}
        onMerged={onMerged}
      />,
    );
    finish({ merged: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(onMerged).not.toHaveBeenCalled();
    expect(screen.getByTestId('local-branch-merge').textContent).toBe('Merge');
  });

  it('is hidden for a PR URL', () => {
    const { container } = render(
      <LocalBranchMergeButton
        projectId="p"
        url="https://github.com/o/r/pull/1"
        target={{ cardId: 'c1' }}
      />,
    );
    expect(container.textContent).toBe('');
  });
});
