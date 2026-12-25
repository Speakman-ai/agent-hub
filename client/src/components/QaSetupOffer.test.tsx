import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QA_SETUP_EVENT_ACTION, QA_SETUP_OFFER_TEXT } from '@shared/utils/qaSetup';

const api = vi.hoisted(() => ({
  getQaSetupOffer: vi.fn(),
  dismissQaSetupOffer: vi.fn(),
  startQaSetup: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

import QaSetupOffer from './QaSetupOffer';

const onOpenSession = vi.fn();
const onNothing = vi.fn();
const show = (projectId: string | null = 'p1') => (
  <QaSetupOffer projectId={projectId} onOpenSession={onOpenSession} onNothing={onNothing} />
);
const settled = () => act(async () => void (await Promise.resolve()));
const changed = (projectId: string) =>
  act(async () => {
    window.dispatchEvent(
      new CustomEvent('qa_update', { detail: { projectId, action: QA_SETUP_EVENT_ACTION } }),
    );
  });

beforeEach(() => {
  vi.resetAllMocks();
  api.getQaSetupOffer.mockResolvedValue({ offer: 'ready' });
  api.dismissQaSetupOffer.mockResolvedValue({ offer: null });
});

describe('QaSetupOffer', () => {
  it('shows nothing while it asks, without an offer, on an error, or without a project', async () => {
    api.getQaSetupOffer.mockReturnValueOnce(new Promise(() => {}));
    const { container, rerender } = render(show());
    await settled();
    expect(onNothing).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
    api.getQaSetupOffer.mockResolvedValueOnce({ offer: null });
    rerender(show('p2'));
    await waitFor(() => expect(onNothing).toHaveBeenCalledTimes(1));
    api.getQaSetupOffer.mockRejectedValueOnce(new Error('offline'));
    rerender(show('p3'));
    await waitFor(() => expect(onNothing).toHaveBeenCalledTimes(2));
    rerender(show(null));
    await settled();
    expect(api.getQaSetupOffer).toHaveBeenCalledTimes(3);
    expect(container).toBeEmptyDOMElement();
  });

  it('appears when the project gets the offer, and never on another project', async () => {
    api.getQaSetupOffer.mockResolvedValueOnce({ offer: null });
    const { rerender } = render(show());
    await settled();
    await changed('other');
    expect(api.getQaSetupOffer).toHaveBeenCalledTimes(1);
    await changed('p1');
    await screen.findByText(QA_SETUP_OFFER_TEXT.ready);
    api.getQaSetupOffer.mockReturnValueOnce(new Promise(() => {}));
    rerender(show('p2'));
    expect(screen.queryByTestId('qa-setup-offer')).toBeNull();
  });

  it('remembers "Not now" on the server', async () => {
    render(show());
    fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByTestId('qa-setup-offer')).toBeNull());
    expect(api.dismissQaSetupOffer).toHaveBeenCalledWith('p1');
    expect(onNothing).toHaveBeenCalledTimes(1);
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it('opens the session, also when the offer is reported gone first', async () => {
    let started!: (session: object) => void;
    api.startQaSetup.mockReturnValue(new Promise((resolve) => (started = resolve)));
    render(show());
    fireEvent.click(await screen.findByRole('button', { name: 'Set up QA' }));
    api.getQaSetupOffer.mockResolvedValue({ offer: null });
    await changed('p1');
    expect(onNothing).not.toHaveBeenCalled();
    await act(async () => started({ sessionId: 's', agentId: 'a' }));
    expect(onOpenSession).toHaveBeenCalledWith({ sessionId: 's', agentId: 'a' });
    expect(onNothing).not.toHaveBeenCalled();
  });

  it('stays, with the reason, when starting fails', async () => {
    api.startQaSetup.mockRejectedValue(new Error('The project needs an agent.'));
    render(show());
    fireEvent.click(await screen.findByRole('button', { name: 'Set up QA' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('needs an agent');
    expect(screen.getByRole('button', { name: 'Set up QA' })).toBeEnabled();
  });

  it('has no start button before the app is merged', async () => {
    api.getQaSetupOffer.mockResolvedValue({ offer: 'after_merge' });
    render(show());
    await screen.findByText(QA_SETUP_OFFER_TEXT.after_merge);
    expect(screen.queryByRole('button', { name: 'Set up QA' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });
});
