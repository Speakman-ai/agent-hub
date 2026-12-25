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

  describe('while a choice for another project is being sent', () => {
    let dismissed!: { resolve: () => void; reject: (error: Error) => void };
    const reads: Record<string, (offer: string | null) => void> = {};
    const answer = (projectId: string, offer: string | null) =>
      act(async () => reads[projectId](offer));
    const offered = () => screen.queryByTestId('qa-setup-offer') !== null;

    /** Dismisses the offer of p1, which stays unanswered, and switches to p2. */
    async function dismissAndSwitch() {
      api.dismissQaSetupOffer.mockImplementation(
        () => new Promise<void>((resolve, reject) => (dismissed = { resolve, reject })),
      );
      api.getQaSetupOffer.mockImplementation(
        (id: string) => new Promise((resolve) => (reads[id] = (offer) => resolve({ offer }))),
      );
      const { rerender } = render(show('p1'));
      await answer('p1', 'ready');
      fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
      rerender(show('p2'));
      return rerender;
    }

    it('shows the offer of the next project when its read finishes first', async () => {
      await dismissAndSwitch();
      await answer('p2', 'ready');
      expect(screen.getByRole('button', { name: 'Set up QA' })).toBeEnabled();
      await act(async () => dismissed.resolve());
      expect(offered()).toBe(true);
      expect(onNothing).not.toHaveBeenCalled();
    });

    it('shows the offer of the next project when its read finishes last', async () => {
      await dismissAndSwitch();
      await act(async () => dismissed.resolve());
      await answer('p2', 'ready');
      expect(offered()).toBe(true);
      expect(onNothing).not.toHaveBeenCalled();
    });

    it('keeps a failure off the next project, and offers again on the way back', async () => {
      const rerender = await dismissAndSwitch();
      await answer('p2', 'ready');
      await act(async () => dismissed.reject(new Error('offline')));
      expect(offered()).toBe(true);
      expect(screen.queryByRole('alert')).toBeNull();
      rerender(show('p1'));
      await answer('p1', 'ready');
      expect(offered()).toBe(true);
    });

    it.each([true, false])(
      'hides the dismissed offer on the way back (next project read: %s)',
      async (nextRead) => {
        const rerender = await dismissAndSwitch();
        if (nextRead) await answer('p2', 'ready');
        rerender(show('p1'));
        expect(offered()).toBe(false);
        await answer('p1', 'ready');
        expect(offered()).toBe(false);
        await act(async () => dismissed.resolve());
        expect(offered()).toBe(false);
        expect(onNothing).toHaveBeenCalledTimes(1);
      },
    );

    it('ignores a read from before the dismissal that answers after it', async () => {
      const rerender = await dismissAndSwitch();
      rerender(show('p1'));
      await act(async () => dismissed.resolve());
      await answer('p1', 'ready');
      expect(offered()).toBe(false);
    });

    it('offers again, with the reason, when it fails after the way back', async () => {
      const rerender = await dismissAndSwitch();
      rerender(show('p1'));
      await answer('p1', 'ready');
      await act(async () => dismissed.reject(new Error('offline')));
      await answer('p1', 'ready');
      expect(screen.getByRole('alert')).toHaveTextContent('offline');
      expect(screen.getByRole('button', { name: 'Not now' })).toBeEnabled();
    });

    it('takes a choice for each project separately', async () => {
      await dismissAndSwitch();
      await answer('p2', 'ready');
      const first = dismissed;
      fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
      expect(api.dismissQaSetupOffer).toHaveBeenLastCalledWith('p2');
      await act(async () => first.resolve());
      expect(screen.getByRole('button', { name: 'Not now' })).toBeDisabled();
      await act(async () => dismissed.resolve());
      expect(offered()).toBe(false);
    });
  });

  it('does not leave the next project for a session started on the previous one', async () => {
    let started!: (session: object) => void;
    api.startQaSetup.mockReturnValue(new Promise((resolve) => (started = resolve)));
    const { rerender } = render(show('p1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Set up QA' }));
    rerender(show('p2'));
    await settled();
    await act(async () => started({ sessionId: 's', agentId: 'a' }));
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Set up QA' })).toBeEnabled();
  });
});
