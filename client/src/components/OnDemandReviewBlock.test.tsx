import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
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

  it('renders nothing for other metadata', () => {
    const { container } = render(<OnDemandReviewBlock message={{ metadata: '{"kind":"x"}' }} />);
    expect(container.textContent).toBe('');
  });
});
