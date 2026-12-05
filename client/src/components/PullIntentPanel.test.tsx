import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../utils/api', () => ({ api: { getPullIntent: vi.fn() } }));

import { PullIntentPanel } from './PullIntentPanel';
import { api } from '../utils/api';

const getPullIntent = api.getPullIntent as unknown as ReturnType<typeof vi.fn>;

function intent(over: Record<string, unknown> = {}) {
  return {
    sessionId: 's1',
    sessionName: 'Show intent on PRs',
    agentId: 'dev',
    agentName: 'Dev Agent',
    createdAt: '2026-12-01 09:00:00',
    promptVisible: true,
    prompt: 'Add an Intent panel',
    promptTruncated: false,
    promptAt: '2026-12-01 09:00:01',
    followUpCount: 0,
    ...over,
  };
}

describe('PullIntentPanel', () => {
  beforeEach(() => getPullIntent.mockReset());

  it('shows the prompt and opens the authoring session', async () => {
    getPullIntent.mockResolvedValue({ intent: intent() });
    const onOpenSession = vi.fn();
    render(<PullIntentPanel projectId="proj" prNumber={7} onOpenSession={onOpenSession} />);
    expect(await screen.findByTestId('pr-intent-prompt')).toHaveTextContent('Add an Intent panel');
    expect(screen.getByText('Asked of Dev Agent in “Show intent on PRs”')).toBeInTheDocument();
    expect(getPullIntent).toHaveBeenCalledWith('proj', 7);
    fireEvent.click(screen.getByTestId('pr-intent-open-session'));
    expect(onOpenSession).toHaveBeenCalledWith('dev', 's1');
  });

  it('expands a long prompt', async () => {
    const prompt = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n');
    getPullIntent.mockResolvedValue({ intent: intent({ prompt }) });
    render(<PullIntentPanel projectId="proj" prNumber={7} />);
    const pre = await screen.findByTestId('pr-intent-prompt');
    expect(pre.textContent).not.toContain('line 9');
    fireEvent.click(screen.getByTestId('pr-intent-toggle'));
    expect(screen.getByTestId('pr-intent-prompt').textContent).toContain('line 9');
  });

  it('says the prompt is private when the caller cannot read the session', async () => {
    getPullIntent.mockResolvedValue({ intent: intent({ promptVisible: false, prompt: null }) });
    render(<PullIntentPanel projectId="proj" prNumber={7} />);
    expect(
      await screen.findByText('The prompt is private to the session owner.'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('pr-intent-prompt')).toBeNull();
  });

  it('renders nothing when the PR has no session', async () => {
    getPullIntent.mockResolvedValue({ intent: null });
    const { container } = render(<PullIntentPanel projectId="proj" prNumber={7} />);
    await waitFor(() => expect(getPullIntent).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
