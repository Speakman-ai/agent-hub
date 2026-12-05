import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

(vi as any).mock('../utils/api', () => ({
  api: { startOnDemandReview: vi.fn(async () => ({ review: {}, alreadyRunning: false })) },
}));

import { api } from '../utils/api';
import OnDemandReviewBlock from './OnDemandReviewBlock';

const metadata = JSON.stringify({
  kind: 'on_demand_review',
  review: {
    id: 'r1',
    sessionId: 's1',
    status: 'changes_requested',
    verdict: 'changes_requested',
    startedAt: 0,
    endedAt: 1,
    baseBranch: 'main',
    headSha: null,
    message: null,
    baseNote: null,
    ranOn: null,
    changedFileCount: 1,
    partial: false,
    changesInProgress: true,
    findings: [
      { id: 'f1', path: 'src/a.ts', lineStart: 7, lineEnd: 9, severity: 6, body: 'Off by one.' },
    ],
  },
});

describe('<OnDemandReviewBlock />', () => {
  it('renders the findings and sends one to the composer', () => {
    const onAskAgent = vi.fn();
    render(<OnDemandReviewBlock message={{ metadata }} onAskAgent={onAskAgent} />);
    expect(screen.getByTestId('on-demand-review-summary').textContent).toBe(
      '1 finding against main',
    );
    expect(screen.getByText(/src\/a\.ts:7-9/)).toBeTruthy();
    expect(screen.getByText(/mid-edit/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('on-demand-review-ask-fix'));
    expect(onAskAgent).toHaveBeenCalledWith(
      'Fix this on-demand review finding (severity 6/10) in `src/a.ts` at line 7:\n\n> Off by one.\n',
    );
  });

  it.each([
    [
      'no_access',
      'Diff-only review: the reviewer could not read the worktree, so it did not check the code around the change.',
    ],
    [
      'reads_failed',
      'Diff-only review: the reviewer sandbox refused every file read, so it did not check the code around the change.',
    ],
  ])('says the review read only the diff (%s)', (diffOnly, label) => {
    const meta = JSON.stringify({
      kind: 'on_demand_review',
      review: { ...JSON.parse(metadata).review, diffOnly },
    });
    render(<OnDemandReviewBlock message={{ metadata: meta }} />);
    expect(screen.getByText(label)).toBeTruthy();
  });

  it('shows no diff-only marker when the reviewer read the worktree', () => {
    const { container } = render(<OnDemandReviewBlock message={{ metadata }} />);
    expect(container.textContent).not.toMatch(/Diff-only/);
  });

  it('renders nothing for other metadata', () => {
    const { container } = render(<OnDemandReviewBlock message={{ metadata: '{"kind":"x"}' }} />);
    expect(container.textContent).toBe('');
  });

  it('shows an engine failure once, without the diff notes, and offers the engines that can start', async () => {
    const failed = JSON.stringify({
      kind: 'on_demand_review',
      review: {
        ...JSON.parse(metadata).review,
        status: 'failed',
        verdict: null,
        partial: true,
        message:
          'Codex could not start on Ryans-MBP. Its install looks incomplete. Reinstall the Codex CLI on that computer, or review with another engine.',
        ranOn: 'Ryans-MBP',
        engine: 'codex-cli',
        engineChoices: ['claude-code', 'cursor-agent'],
        findings: [],
      },
    });
    const { container } = render(<OnDemandReviewBlock message={{ metadata: failed }} />);
    expect(screen.getByTestId('on-demand-review-summary').textContent).toBe('Failed');
    expect(container.textContent!.split('Codex could not start').length - 1).toBe(1);
    expect(container.textContent).not.toMatch(/too large|against main/);
    expect(screen.getByTestId('on-demand-review-engine-claude-code').textContent).toBe(
      'Claude Code',
    );
    fireEvent.click(screen.getByTestId('on-demand-review-remember-engine'));
    fireEvent.click(screen.getByTestId('on-demand-review-engine-claude-code'));
    await waitFor(() =>
      expect(api.startOnDemandReview).toHaveBeenCalledWith('s1', {
        engine: 'claude-code',
        rememberEngine: true,
      }),
    );
  });
});

describe('<OnDemandReviewBlock /> base branch', () => {
  it('names the branch and where it came from', () => {
    render(
      <OnDemandReviewBlock
        message={{
          metadata: {
            kind: 'on_demand_review',
            review: {
              id: 'r1',
              sessionId: 's1',
              status: 'approved',
              verdict: 'approved',
              startedAt: 1,
              endedAt: 2,
              baseBranch: 'release/2.3',
              baseSource: 'remote',
              headSha: null,
              message: null,
              baseNote: null,
              ranOn: null,
              changedFileCount: 1,
              partial: false,
              changesInProgress: false,
              findings: [],
            },
          },
        }}
      />,
    );
    expect(screen.getByTestId('on-demand-review-summary').textContent).toBe(
      'Approved against release/2.3 (origin)',
    );
  });
});
