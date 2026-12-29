import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OPEN_SESSION_EVENT } from '@shared/utils/correctionCheck';

const getLandingWaitRuns = vi.fn();
vi.mock('../../../utils/api', () => ({
  api: { getLandingWaitRuns: (...args: unknown[]) => getLandingWaitRuns(...args) },
}));

import FinalizeLandingWaitBlock from './FinalizeLandingWaitBlock';

const message = {
  id: 'm1',
  session_id: 's1',
  role: 'system',
  metadata: JSON.stringify({
    kind: 'finalize_landing_wait',
    runId: 'r1',
    aheadRunIds: ['r2', 'r3'],
  }),
};

beforeEach(() => {
  getLandingWaitRuns.mockReset();
});

describe('FinalizeLandingWaitBlock', () => {
  it('links the sessions ahead the viewer may see and counts the others', async () => {
    getLandingWaitRuns.mockResolvedValue({
      runs: [{ name: 'Add limits', session: { id: 's2', agentId: 'dev' } }],
      hidden: 1,
    });
    const opened = vi.fn();
    const onOpen = (e: Event) => opened((e as CustomEvent).detail);
    window.addEventListener(OPEN_SESSION_EVENT, onOpen);
    render(<FinalizeLandingWaitBlock message={message} />);
    fireEvent.click(await screen.findByText('Add limits'));
    window.removeEventListener(OPEN_SESSION_EVENT, onOpen);
    expect(getLandingWaitRuns).toHaveBeenCalledWith('s1', 'm1');
    expect(opened).toHaveBeenCalledWith({ agentId: 'dev', sessionId: 's2' });
    const block = screen.getByTestId('finalize-landing-wait-block');
    expect(block).toHaveTextContent('In line to land after 2 other runs');
    expect(block).toHaveTextContent('and 1 you cannot open');
  });

  it('still says how many runs were ahead when the names cannot be loaded', async () => {
    getLandingWaitRuns.mockRejectedValue(new Error('offline'));
    render(<FinalizeLandingWaitBlock message={message} />);
    expect(await screen.findByText(/after 2 other runs/)).toBeInTheDocument();
  });
});
