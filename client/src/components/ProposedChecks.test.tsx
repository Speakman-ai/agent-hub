import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CheckProposal } from '@shared/utils/checkProposals';

const mocks = vi.hoisted(() => ({
  admin: true,
  getCheckProposals: vi.fn(),
  decideCheckProposal: vi.fn(),
}));
vi.mock('../utils/api', () => ({
  api: {
    getCheckProposals: mocks.getCheckProposals,
    decideCheckProposal: mocks.decideCheckProposal,
  },
}));
vi.mock('../utils/auth', () => ({
  hasRole: () => mocks.admin,
  isLocalBundledDeployment: () => false,
}));

import ProposedChecks from './ProposedChecks';

const proposal = (over: Partial<CheckProposal> = {}): CheckProposal => ({
  ...{ id: 'c1', projectId: 'proj', trigger: 'qa_failure', status: 'proposed' },
  ...{ checkKind: 'lint_rule' },
  draft: {
    title: 'No moment imports',
    mistake: 'Again <b>moment</b>.',
    check: 'A lint rule against moment.',
  },
  evidence: [1, 2, 3, 4].map((n) => ({
    ...{ ref: `r${n}`, at: 1_700_000_000_000 + n, text: n === 2 ? null : `Occurrence ${n}` },
    ...{ cardId: `card-${n}`, cardTitle: n === 3 ? null : `Card ${n}`, cardShortId: n },
    ...{ runId: null, sessionId: n === 4 ? 's4' : null, agentId: n === 4 ? 'dev' : null },
  })),
  card: { id: 'build', title: 'Add a check', shortId: 9 },
  ...{ decidedByName: null, createdAt: '2026-12-01T10:00:00Z' },
  ...{ approvedAt: null, dismissedAt: null, shippedAt: null },
  ...over,
});

describe('ProposedChecks', () => {
  beforeEach(() => {
    mocks.admin = true;
    mocks.getCheckProposals.mockReset().mockResolvedValue({ proposals: [proposal()] });
    mocks.decideCheckProposal.mockReset().mockResolvedValue({});
  });

  it('shows the check as plain text with its newest evidence, and links to where it happened', async () => {
    const onOpenCard = vi.fn();
    const onOpenSession = vi.fn();
    render(
      <ProposedChecks projectId="proj" onOpenCard={onOpenCard} onOpenSession={onOpenSession} />,
    );
    const row = await screen.findByTestId('proposed-check-c1');
    expect(row).toHaveTextContent('Lint rule');
    expect(row).toHaveTextContent('Again <b>moment</b>.');
    expect(row).toHaveTextContent('Occurrence 4');
    expect(row).toHaveTextContent('Deleted card');
    expect(row).toHaveTextContent('From a session you cannot open.');
    expect(row).not.toHaveTextContent('Occurrence 1');
    fireEvent.click(screen.getByText('Show all 4'));
    fireEvent.click(screen.getByText('#1 Card 1'));
    expect(onOpenCard).toHaveBeenCalledWith('proj', 'card-1');
    fireEvent.click(screen.getByText('Open session'));
    expect(onOpenSession).toHaveBeenCalledWith({ sessionId: 's4', agentId: 'dev' });
  });

  it.each(['approve', 'dismiss'] as const)(
    'can %s one, which then leaves the list',
    async (action) => {
      render(<ProposedChecks projectId="proj" />);
      const button = await screen.findByTestId(`${action}-check-c1`);
      mocks.getCheckProposals.mockResolvedValue({ proposals: [] });
      fireEvent.click(button);
      await waitFor(() => expect(screen.queryByTestId('proposed-checks')).toBeNull());
      expect(mocks.decideCheckProposal).toHaveBeenCalledWith('proj', 'c1', action);
    },
  );

  it('says so when the reader may not see what is proposed, and offers no approval', async () => {
    mocks.getCheckProposals.mockResolvedValue({ proposals: [proposal({ draft: null })] });
    render(<ProposedChecks projectId="proj" />);
    const row = await screen.findByTestId('proposed-check-c1');
    expect(row).toHaveTextContent('comes from sessions you cannot open');
    expect(screen.getByTestId('approve-check-c1')).toBeDisabled();
  });

  it('says why a decision was refused', async () => {
    mocks.decideCheckProposal.mockRejectedValue(new Error('Someone already decided'));
    render(<ProposedChecks projectId="proj" />);
    fireEvent.click(await screen.findByTestId('approve-check-c1'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Someone already decided');
  });

  it('has no buttons below Admin, and reloads on the event of its project', async () => {
    mocks.admin = false;
    render(<ProposedChecks projectId="proj" />);
    await screen.findByText('Deciding requires the Admin role.');
    expect(screen.queryByTestId('approve-check-c1')).toBeNull();
    const update = (projectId: string) =>
      act(async () => {
        window.dispatchEvent(
          new CustomEvent('skill_improvement_update', { detail: { projectId } }),
        );
      });
    await update('other');
    expect(mocks.getCheckProposals).toHaveBeenCalledTimes(1);
    await update('proj');
    expect(mocks.getCheckProposals).toHaveBeenCalledTimes(2);
  });
});
