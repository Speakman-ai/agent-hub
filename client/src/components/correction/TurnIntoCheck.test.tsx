import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CORRECTION_CHECK_STARTED_EVENT } from '@shared/utils/correctionCheck';

const startCorrectionCheck = vi.fn();
vi.mock('../../utils/api', () => ({
  api: {
    startCorrectionCheck: (...a: unknown[]) => startCorrectionCheck(...a),
    getRunCheckSuggestions: () =>
      Promise.resolve({ projectId: 'p', threshold: 3, suggestions: [] }),
  },
}));

const { default: ChatMessage } = await import('../ChatMessage');
const { default: FinalizeReviewRoundBlock } =
  await import('../finalize/blocks/FinalizeReviewRoundBlock');

const userMessage = {
  id: 'msg-1',
  role: 'user',
  content: 'Stop hardcoding the port.',
  created_at: new Date().toISOString(),
};

beforeEach(() => {
  startCorrectionCheck.mockReset().mockResolvedValue({
    check: { id: 'c1', session_id: 's-new', status: 'started' },
    session: { sessionId: 's-new', agentId: 'dev', projectId: 'p', name: 'Check', ref: '' },
  });
});

describe('Turn into a check', () => {
  it('starts a check from a user message and announces the session', async () => {
    const opened = vi.fn();
    window.addEventListener(CORRECTION_CHECK_STARTED_EVENT, (e) =>
      opened((e as CustomEvent).detail),
    );
    render(<ChatMessage message={userMessage} agentColor="#fff" projectId="p" />);

    fireEvent.click(screen.getByRole('button', { name: 'Turn into a check' }));

    expect(startCorrectionCheck).toHaveBeenCalledWith({ sourceType: 'message', sourceId: 'msg-1' });
    await waitFor(() =>
      expect(opened).toHaveBeenCalledWith({ sessionId: 's-new', agentId: 'dev', projectId: 'p' }),
    );
  });

  it('is not offered on assistant or queued messages', () => {
    render(
      <>
        <ChatMessage message={{ ...userMessage, role: 'assistant' }} projectId="p" />
        <ChatMessage message={{ ...userMessage, id: 'msg-2', queued: true }} projectId="p" />
      </>,
    );
    expect(screen.queryByRole('button', { name: 'Turn into a check' })).toBeNull();
  });

  it('starts a check from a reviewer finding by its thread id', () => {
    const message = {
      id: 'm-review',
      role: 'system',
      created_at: new Date().toISOString(),
      metadata: JSON.stringify({
        kind: 'finalize_review_round',
        runId: 'run-1',
        round: 1,
        verdict: 'changes_requested',
        threads: [
          {
            id: 'thread-9',
            file_path: 'a.ts',
            line_start: 3,
            line_end: 3,
            body: 'Use the wrapper.',
          },
        ],
      }),
    };
    render(<FinalizeReviewRoundBlock message={message} />);
    fireEvent.click(screen.getByRole('button', { name: 'Turn into a check' }));
    expect(startCorrectionCheck).toHaveBeenCalledWith({
      sourceType: 'finding',
      sourceId: 'thread-9',
    });
  });

  it('shows the error when the session cannot start', async () => {
    startCorrectionCheck.mockRejectedValueOnce(
      new Error('This project has no agent marked as Dev'),
    );
    render(<ChatMessage message={userMessage} projectId="p" />);
    fireEvent.click(screen.getByRole('button', { name: 'Turn into a check' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no agent marked as Dev');
  });
});
