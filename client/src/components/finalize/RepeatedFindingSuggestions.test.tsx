import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CORRECTION_CHECK_STARTED_EVENT, OPEN_SESSION_EVENT } from '@shared/utils/correctionCheck';

const api = vi.hoisted(() => ({
  getRunCheckSuggestions: vi.fn(),
  dismissCheckSuggestion: vi.fn(),
  undoDismissCheckSuggestion: vi.fn(),
  startCorrectionCheck: vi.fn(),
}));
vi.mock('../../utils/api', () => ({ api }));

const { default: RepeatedFindingSuggestions, findingCheckSuggestionStore } =
  await import('./RepeatedFindingSuggestions');

const suggestion = (over: Record<string, unknown> = {}) => ({
  findingKey: 'fp-1',
  filePath: 'client/src/Composer.tsx',
  category: 'correctness',
  sessionCount: 4,
  lastRaisedAt: 1,
  sourceFindingId: 'finding-9',
  sourceBody: 'Waits with setTimeout(fn, 0).',
  examples: [
    { sessionId: 's1', name: 'Fix composer', agentId: 'dev', lastRaisedAt: 2 },
    { sessionId: 's2', name: null, agentId: null, lastRaisedAt: 1 },
  ],
  latestRoundInRun: 2,
  ...over,
});

beforeEach(() => {
  findingCheckSuggestionStore.clear();
  Object.values(api).forEach((f) => f.mockReset());
  api.getRunCheckSuggestions.mockResolvedValue({
    projectId: 'proj',
    threshold: 3,
    suggestions: [suggestion(), suggestion({ findingKey: 'fp-old', latestRoundInRun: 1 })],
  });
  api.dismissCheckSuggestion.mockResolvedValue({});
  api.undoDismissCheckSuggestion.mockResolvedValue({ ok: true });
  api.startCorrectionCheck.mockResolvedValue({
    check: { id: 'c', session_id: 'new', status: 'started' },
    session: { sessionId: 'new', agentId: 'dev', projectId: 'proj', name: 'Check', ref: '' },
  });
});

describe('RepeatedFindingSuggestions', () => {
  it('shows only the patterns whose latest round in the run is this one', async () => {
    render(<RepeatedFindingSuggestions runId="run-1" round={2} />);
    const cards = await screen.findAllByTestId('repeated-finding-suggestion');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.getAttribute('data-finding-key')).toBe('fp-1');
    expect(screen.getByText(/came up in 4 sessions/)).toBeTruthy();
    expect(screen.getByText("Another user's session")).toBeTruthy();
    expect(api.getRunCheckSuggestions).toHaveBeenCalledWith('run-1');
  });

  it('opens an example session and starts a check from the latest finding', async () => {
    const opened = vi.fn();
    window.addEventListener(OPEN_SESSION_EVENT, (e) => opened((e as CustomEvent).detail));
    render(<RepeatedFindingSuggestions runId="run-1" round={2} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fix composer' }));
    expect(opened).toHaveBeenCalledWith({ agentId: 'dev', sessionId: 's1', projectId: 'proj' });

    fireEvent.click(screen.getByRole('button', { name: 'Turn into a check' }));
    expect(api.startCorrectionCheck).toHaveBeenCalledWith({
      sourceType: 'finding',
      sourceId: 'finding-9',
    });
  });

  it('dismisses and can undo', async () => {
    render(<RepeatedFindingSuggestions runId="run-1" round={2} />);
    fireEvent.click(await screen.findByTestId('repeated-finding-dismiss'));
    await screen.findByTestId('repeated-finding-dismissed');
    expect(api.dismissCheckSuggestion).toHaveBeenCalledWith('proj', 'fp-1');
    expect(screen.queryByTestId('repeated-finding-suggestion')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(screen.getByTestId('repeated-finding-suggestion')).toBeTruthy());
    expect(api.undoDismissCheckSuggestion).toHaveBeenCalledWith('proj', 'fp-1');
  });

  it('moves the card to a newer round without remounting the older one', async () => {
    api.getRunCheckSuggestions
      .mockResolvedValueOnce({
        projectId: 'proj',
        threshold: 3,
        suggestions: [suggestion({ latestRoundInRun: 1 })],
      })
      .mockResolvedValueOnce({
        projectId: 'proj',
        threshold: 3,
        suggestions: [suggestion({ latestRoundInRun: 2 })],
      });
    const { rerender } = render(
      <div data-testid="r1">
        <RepeatedFindingSuggestions runId="run-1" round={1} />
      </div>,
    );
    await screen.findByTestId('repeated-finding-suggestion');
    rerender(
      <>
        <div data-testid="r1">
          <RepeatedFindingSuggestions runId="run-1" round={1} />
        </div>
        <div data-testid="r2">
          <RepeatedFindingSuggestions runId="run-1" round={2} />
        </div>
      </>,
    );
    await waitFor(() =>
      expect(
        screen.getByTestId('r2').querySelector('[data-testid="repeated-finding-suggestion"]'),
      ).toBeTruthy(),
    );
    expect(
      screen.getByTestId('r1').querySelector('[data-testid="repeated-finding-suggestion"]'),
    ).toBeNull();
  });

  it('hides the card once a check starts for it', async () => {
    render(<RepeatedFindingSuggestions runId="run-1" round={2} />);
    await screen.findByTestId('repeated-finding-suggestion');
    api.getRunCheckSuggestions.mockResolvedValue({
      projectId: 'proj',
      threshold: 3,
      suggestions: [],
    });
    window.dispatchEvent(new CustomEvent(CORRECTION_CHECK_STARTED_EVENT, { detail: {} }));
    await waitFor(() => expect(screen.queryByTestId('repeated-finding-suggestion')).toBeNull());
  });

  it('shows a dismissal in every mounted block of the project', async () => {
    api.getRunCheckSuggestions.mockResolvedValue({
      projectId: 'proj',
      threshold: 3,
      suggestions: [suggestion({ latestRoundInRun: null })],
    });
    render(
      <>
        <RepeatedFindingSuggestions runId="run-1" round={1} />
        <RepeatedFindingSuggestions runId="run-2" round={1} />
      </>,
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('repeated-finding-suggestion')).toHaveLength(2),
    );
    fireEvent.click(screen.getAllByTestId('repeated-finding-dismiss')[0]!);
    await waitFor(() =>
      expect(screen.getAllByTestId('repeated-finding-dismissed')).toHaveLength(2),
    );
  });

  it('offers no check action when no readable source finding exists', async () => {
    api.getRunCheckSuggestions.mockResolvedValue({
      projectId: 'proj',
      threshold: 3,
      suggestions: [suggestion({ sourceFindingId: null, sourceBody: null })],
    });
    render(<RepeatedFindingSuggestions runId="run-1" round={2} />);
    await screen.findByTestId('repeated-finding-suggestion');
    expect(screen.queryByRole('button', { name: 'Turn into a check' })).toBeNull();
  });

  it('keeps the card hidden on undo when a check started while it was dismissed', async () => {
    render(<RepeatedFindingSuggestions runId="run-1" round={2} />);
    fireEvent.click(await screen.findByTestId('repeated-finding-dismiss'));
    await screen.findByTestId('repeated-finding-dismissed');

    api.getRunCheckSuggestions.mockResolvedValue({
      projectId: 'proj',
      threshold: 3,
      suggestions: [],
    });
    window.dispatchEvent(new CustomEvent(CORRECTION_CHECK_STARTED_EVENT, { detail: {} }));
    await waitFor(() => expect(api.getRunCheckSuggestions).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(api.getRunCheckSuggestions).toHaveBeenCalledTimes(3));
    expect(screen.queryByTestId('repeated-finding-suggestion')).toBeNull();
    expect(screen.queryByTestId('repeated-finding-dismissed')).toBeNull();
  });
});
