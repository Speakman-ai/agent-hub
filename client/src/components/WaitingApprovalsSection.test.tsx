import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';

(vi as any).mock('../utils/api', () => ({
  api: {
    listMyApprovals: vi.fn(),
    answerApproval: vi.fn(),
  },
}));

import { api } from '../utils/api';
import WaitingApprovalsSection from './WaitingApprovalsSection';
import { APPROVAL_WS_EVENT } from './ApprovalActions';

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

function approval(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    sessionId: 's1',
    agentId: 'a1',
    projectId: 'p1',
    action: 'send',
    target: 'email to ann@example.com',
    domain: 'mail.example.com',
    details: 'Quarterly numbers',
    status: 'pending',
    resolution: null,
    ruleId: null,
    canRemember: true,
    requestedAt: Date.now(),
    expiresAt: Date.now() + 3 * 3_600_000 + 60_000,
    resolvedAt: null,
    alwaysAskKind: 'outside_message',
    sessionName: 'Policy page',
    projectName: 'Shop',
    ...over,
  };
}

function emit(detail: Record<string, unknown>) {
  act(() => {
    window.dispatchEvent(new CustomEvent(APPROVAL_WS_EVENT, { detail }));
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocked.listMyApprovals.mockResolvedValue({ approvals: [approval('ap1')] });
  mocked.answerApproval.mockResolvedValue({ approval: approval('ap1'), ruleId: null });
});
afterEach(() => cleanup());

describe('WaitingApprovalsSection', () => {
  it('lists what a self-running project waits for, and drops it once allowed', async () => {
    render(<WaitingApprovalsSection />);
    const row = await screen.findByTestId('waiting-approval');
    expect(mocked.listMyApprovals).toHaveBeenCalledWith({ status: 'pending' });
    for (const text of ['Policy page · Shop', 'send email to ann', 'Quarterly numbers']) {
      expect(row).toHaveTextContent(text);
    }
    fireEvent.click(screen.getByTestId('waiting-approval-allow_once'));
    await waitFor(() => expect(mocked.answerApproval).toHaveBeenCalledWith('ap1', 'allow_once'));
    await waitFor(() => expect(screen.queryByTestId('waiting-approvals')).toBeNull());
  });

  it('follows requests that come in and are answered elsewhere', async () => {
    render(<WaitingApprovalsSection />);
    await screen.findByTestId('waiting-approval');
    mocked.listMyApprovals.mockResolvedValue({
      approvals: [approval('ap1'), approval('ap2', { sessionId: 's2' })],
    });
    emit({ type: 'approval_requested', sessionId: 's2' });
    await waitFor(() => expect(screen.getAllByTestId('waiting-approval')).toHaveLength(2));
    emit({ type: 'approval_resolved', approvalId: 'ap1' });
    expect(screen.getAllByTestId('waiting-approval')).toHaveLength(1);
  });

  it('shows nothing for a request of an ordinary project', async () => {
    mocked.listMyApprovals.mockResolvedValue({
      approvals: [approval('ap1', { alwaysAskKind: null })],
    });
    const { container } = render(<WaitingApprovalsSection />);
    await act(async () => {});
    expect(mocked.listMyApprovals).toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });
});
