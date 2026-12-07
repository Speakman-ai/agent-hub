import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CodeViewCardTab from './CodeViewCardTab';

const getBoardCards = vi.fn();
vi.mock('../../utils/api', () => ({
  api: {
    getSessionSummary: vi.fn(),
    getBoardCards: (...args: unknown[]) => getBoardCards(...args),
  },
}));
vi.mock('../MarkdownRenderer', () => ({ MarkdownContent: () => null }));

function show(prUrl: string) {
  getBoardCards.mockResolvedValue([{ id: 'c1', title: 'Card', pr_url: prUrl }]);
  return render(
    <CodeViewCardTab projectId="p" sessionId="s1" cardId="c1" onOpenOnBoard={() => {}} />,
  );
}

describe('CodeViewCardTab pull request link', () => {
  beforeEach(() => getBoardCards.mockReset());

  it('links a native Hub PR route', async () => {
    show('/projects/agent-hub/pulls/12');
    const link = await screen.findByRole('link', { name: /Pull request/ });
    expect(link).toHaveAttribute('href', '/projects/agent-hub/pulls/12');
  });

  it('links a GitHub PR', async () => {
    show('https://github.com/o/r/pull/4');
    expect(await screen.findByRole('link', { name: /Pull request/ })).toHaveAttribute(
      'href',
      'https://github.com/o/r/pull/4',
    );
  });

  it('shows no link for a local branch reference', async () => {
    show('local-branch:main...agent-hub/dev/session-1');
    await screen.findByTestId('code-view-card-open-board');
    expect(screen.queryByRole('link', { name: /Pull request/ })).toBeNull();
  });
});
