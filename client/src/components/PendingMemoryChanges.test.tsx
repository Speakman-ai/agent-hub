import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const authMock = vi.hoisted(() => ({ admin: true }));

(vi as any).mock('../utils/api', () => ({
  api: {
    getMemoryProposals: vi.fn(),
    approveMemoryProposal: vi.fn(),
    rejectMemoryProposal: vi.fn(),
  },
}));
(vi as any).mock('../utils/auth', () => ({
  hasRole: () => authMock.admin,
  isLocalBundledDeployment: () => false,
}));

import PendingMemoryChanges from './PendingMemoryChanges';
import { api } from '../utils/api';

const evidence = {
  triggerKind: 'fix_no_progress',
  triggerRef: 'run-1',
  summary: 'Fix rounds made no progress.',
  fixRoundCount: 3,
  injectedLessonIds: [],
  injectedMemoryIds: ['mem-1a2b3c4d'],
  traceExcerpt: 'port 3051 refused',
  traceExcerptFound: true,
  enforceable: true,
  checkSuggestion: 'A config test.',
  reflectorRunId: 'r1',
};

const update = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  delta: { op: 'update', id: 'mem-1a2b3c4d', text: 'The API runs on <b>port 4000</b>.' },
  status: 'pending',
  origin: 'reflector',
  createdAt: '2026-12-01T10:00:00Z',
  sessionId: 's1',
  baseText: 'The API runs on port 3051.',
  shownIds: ['mem-1a2b3c4d'],
  evidence,
  target: { id: 'mem-1a2b3c4d', text: 'The API runs on port 3051.', status: 'active' },
  stale: false,
  ...over,
});

describe('PendingMemoryChanges', () => {
  beforeEach(() => {
    authMock.admin = true;
    vi.mocked(api.getMemoryProposals).mockReset();
    vi.mocked(api.approveMemoryProposal).mockReset().mockResolvedValue({ ok: true });
    vi.mocked(api.rejectMemoryProposal).mockReset().mockResolvedValue({ ok: true });
  });

  it('shows the current entry next to the proposed change, as plain text, with evidence', async () => {
    vi.mocked(api.getMemoryProposals).mockResolvedValue({ proposals: [update()] });
    render(<PendingMemoryChanges projectId="proj" />);
    const row = await screen.findByTestId('pending-memory-p1');
    expect(row.textContent).toContain('memory · update entry');
    expect(screen.getByTestId('memory-current-p1').textContent).toBe('The API runs on port 3051.');
    expect(screen.getByTestId('memory-proposed-p1').textContent).toContain('<b>port 4000</b>');
    expect(row.querySelector('b')).toBeNull();
    expect(screen.getByTestId('reflector-evidence-p1').textContent).toContain(
      'memory in the session: mem-1a2b3c4d',
    );
    expect(screen.getByTestId('reflector-enforceable-p1').textContent).toContain(
      'rejecting the memory change',
    );
    // The skill-only eval control is not offered on memory items.
    expect(row.textContent).not.toMatch(/Run evals/i);

    fireEvent.click(screen.getByTestId('approve-memory-p1'));
    await waitFor(() =>
      expect(api.approveMemoryProposal).toHaveBeenCalledWith('proj', 'p1', undefined),
    );
  });

  it('a stale item approves against the current text the reviewer sees', async () => {
    vi.mocked(api.getMemoryProposals).mockResolvedValue({
      proposals: [
        update({
          stale: true,
          target: { id: 'mem-1a2b3c4d', text: 'Edited by hand.', status: 'active' },
        }),
      ],
    });
    render(<PendingMemoryChanges projectId="proj" />);
    await screen.findByTestId('memory-stale-p1');
    const approve = screen.getByTestId('approve-memory-p1');
    expect(approve.textContent).toContain('Approve against current text');
    fireEvent.click(approve);
    await waitFor(() =>
      expect(api.approveMemoryProposal).toHaveBeenCalledWith('proj', 'p1', 'Edited by hand.'),
    );
  });

  it('offers no approve when the target is gone, and none at all below Admin', async () => {
    vi.mocked(api.getMemoryProposals).mockResolvedValue({
      proposals: [update({ stale: true, target: null })],
    });
    const { unmount } = render(<PendingMemoryChanges projectId="proj" />);
    await screen.findByTestId('pending-memory-p1');
    expect(screen.queryByTestId('approve-memory-p1')).toBeNull();
    unmount();

    authMock.admin = false;
    vi.mocked(api.getMemoryProposals).mockResolvedValue({ proposals: [update()] });
    render(<PendingMemoryChanges projectId="proj" />);
    await screen.findByTestId('pending-memory-p1');
    expect(screen.queryByTestId('approve-memory-p1')).toBeNull();
    expect(screen.getByText(/requires the Admin role/)).toBeTruthy();
  });

  it('renders nothing when the queue is empty', async () => {
    vi.mocked(api.getMemoryProposals).mockResolvedValue({ proposals: [] });
    const { container } = render(<PendingMemoryChanges projectId="proj" />);
    await waitFor(() => expect(api.getMemoryProposals).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
  });
});
