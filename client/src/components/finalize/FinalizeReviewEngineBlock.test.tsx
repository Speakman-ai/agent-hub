import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

(vi as any).mock('../../utils/api', () => ({
  api: {
    startFinalizeRun: vi.fn(async () => ({})),
    startFinalizeRunForSession: vi.fn(async () => ({})),
  },
}));
(vi as any).mock('../../utils/clientMachine', () => ({ clientMachineId: () => 'mac-1' }));

import { api } from '../../utils/api';
import FinalizeReviewEngineBlock from './FinalizeReviewEngineBlock';

const note = (engineChoices: string[]) => ({
  content:
    '**Finalize stopped on Ryans-MBP.** reviewer agent failed: Codex could not start on Ryans-MBP. Its install looks incomplete. Reinstall the Codex CLI on that computer, or run Finalize again with another review engine.',
  metadata: JSON.stringify({
    kind: 'finalize_review_engine',
    desktopFinalize: { runId: 'r1', stoppedBeforeHandoff: true },
    reviewEngine: {
      projectId: 'p1',
      sessionId: 's1',
      cardId: 'c1',
      machine: 'Ryans-MBP',
      engine: 'codex-cli',
      engineChoices,
    },
  }),
});

describe('<FinalizeReviewEngineBlock />', () => {
  it('shows the reason once and restarts Finalize with the picked engine, with nothing kept on the machine', async () => {
    const { container } = render(<FinalizeReviewEngineBlock message={note(['claude-code'])} />);
    expect(container.textContent!.split('Codex could not start').length - 1).toBe(1);
    // The review runs on the Hub after the hand-off, so there is no machine setting to keep.
    expect(screen.queryByTestId('finalize-review-remember-engine')).toBeNull();
    fireEvent.click(screen.getByTestId('finalize-review-engine-claude-code'));
    await waitFor(() =>
      expect(api.startFinalizeRun).toHaveBeenCalledWith('p1', 'c1', {
        mode: 'full',
        machineId: 'mac-1',
        reviewerEngine: 'claude-code',
      }),
    );
  });

  it('says what to install or sign in to when no other engine can start there', () => {
    render(<FinalizeReviewEngineBlock message={note([])} />);
    expect(screen.queryByTestId('finalize-review-other-engine')).toBeNull();
    expect(screen.getByTestId('finalize-review-no-engines').textContent).toBe(
      'No other review engine can start on Ryans-MBP either. Install or sign in to Claude Code, Codex, Cursor or Grok there, then run Finalize again.',
    );
  });
});
