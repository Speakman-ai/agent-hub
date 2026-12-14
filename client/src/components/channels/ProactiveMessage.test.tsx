import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  PROACTIVE_CHANNEL_MESSAGE_KIND,
  type ProactiveMessageItem,
  type ProactiveMessageMetadata,
} from '@shared/utils/proactiveChannelMessage';
import ProactiveMessage, { itemStatus, proactiveLeadLine } from './ProactiveMessage';

function item(over: Partial<ProactiveMessageItem> & { offerId: string }): ProactiveMessageItem {
  return {
    kind: 'deploy_failed',
    title: 'Deploy failed on staging',
    reason: 'The last deploy exited 1.',
    action: 'Open a fix session',
    urgency: 'normal',
    status: 'open',
    revision: 1,
    actionSessionId: null,
    ...over,
  } as ProactiveMessageItem;
}

function meta(items: ProactiveMessageItem[]): ProactiveMessageMetadata {
  return { kind: PROACTIVE_CHANNEL_MESSAGE_KIND, channelId: 'ch-main', items };
}

const CONTENT = 'Morning. 2 things came up that I can take care of:\n\n- **Deploy failed**';

describe('ProactiveMessage', () => {
  it('shows the lead line and Start / Not now / Don’t message me per item', () => {
    render(
      <ProactiveMessage
        content={CONTENT}
        metadata={meta([item({ offerId: 'o1' }), item({ offerId: 'o2', title: 'Stale card' })])}
        assistantName="Jarvis"
        act={vi.fn()}
      />,
    );
    expect(screen.getByText('Morning. 2 things came up that I can take care of:')).toBeTruthy();
    for (const id of ['o1', 'o2']) {
      expect(screen.getByTestId(`proactive-start-${id}`).textContent).toBe('Start');
      expect(screen.getByTestId(`proactive-snooze-${id}`).textContent).toBe('Not now');
      expect(screen.getByTestId(`proactive-never-${id}`).textContent).toBe(
        "Don't message me about this again",
      );
    }
    expect(proactiveLeadLine(null)).toBe('');
  });

  it('links an item to its session, and opening it closes the open item', async () => {
    const act = vi.fn().mockResolvedValue({ offer: { status: 'opened', revision: 2 } });
    const openSession = vi.fn();
    render(
      <ProactiveMessage
        content={CONTENT}
        metadata={meta([
          item({ offerId: 'o1', sessionId: 's1', agentId: 'agent-x' }),
          item({ offerId: 'o2', sessionId: null, agentId: null }),
        ])}
        assistantName="Jarvis"
        act={act}
        openSession={openSession}
      />,
    );
    expect(screen.queryByTestId('proactive-open-session-o2')).toBeNull();
    fireEvent.click(screen.getByTestId('proactive-open-session-o1'));
    expect(openSession).toHaveBeenCalledWith('agent-x', 's1');
    expect(act).toHaveBeenCalledWith('o1', 'open');
    await waitFor(() =>
      expect(screen.getByTestId('proactive-item-status-o1').textContent).toBe('Opened'),
    );
    // A closed item still links to the session but sends nothing more.
    fireEvent.click(screen.getByTestId('proactive-open-session-o1'));
    expect(openSession).toHaveBeenCalledTimes(2);
    expect(act).toHaveBeenCalledTimes(1);
  });

  it('starts and snoozes through the offer act endpoint', async () => {
    const act = vi.fn().mockResolvedValue({ offer: { status: 'accepted' } });
    render(
      <ProactiveMessage
        content={CONTENT}
        metadata={meta([item({ offerId: 'o1' })])}
        assistantName="Jarvis"
        act={act}
      />,
    );
    fireEvent.click(screen.getByTestId('proactive-start-o1'));
    await waitFor(() => expect(act).toHaveBeenCalledWith('o1', 'accept'));
    await waitFor(() =>
      expect(screen.getByTestId('proactive-item-status-o1').textContent).toBe('Started'),
    );
  });

  it('asks this item or anything like it before saving the preference', async () => {
    const act = vi.fn().mockResolvedValue({ offer: { status: 'suppressed' } });
    const view = render(
      <ProactiveMessage
        content={CONTENT}
        metadata={meta([item({ offerId: 'o1' }), item({ offerId: 'o2' })])}
        assistantName="Jarvis"
        act={act}
      />,
    );
    fireEvent.click(screen.getByTestId('proactive-never-o1'));
    expect(act).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('proactive-never-this-o1'));
    await waitFor(() => expect(act).toHaveBeenCalledWith('o1', 'never'));

    fireEvent.click(screen.getByTestId('proactive-never-o2'));
    fireEvent.click(screen.getByTestId('proactive-never-kind-o2'));
    await waitFor(() => expect(act).toHaveBeenCalledWith('o2', 'never_kind'));
    view.unmount();
  });

  it('updates an item in place when the rebroadcast message changes its status', () => {
    const view = render(
      <ProactiveMessage
        content={CONTENT}
        metadata={meta([item({ offerId: 'o1' })])}
        assistantName="Jarvis"
        act={vi.fn()}
      />,
    );
    expect(screen.getByTestId('proactive-start-o1')).toBeTruthy();
    view.rerender(
      <ProactiveMessage
        content={CONTENT}
        metadata={meta([item({ offerId: 'o1', status: 'dismissed', revision: 2 })])}
        assistantName="Jarvis"
        act={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('proactive-start-o1')).toBeNull();
    expect(screen.getByTestId('proactive-item-status-o1').textContent).toBe('Not now');
    expect(screen.getByTestId('proactive-item-o1').getAttribute('data-status')).toBe('dismissed');
  });

  it('shows the error and keeps the buttons when an action fails', async () => {
    const act = vi.fn().mockRejectedValue(new Error('Offer is no longer open'));
    render(
      <ProactiveMessage
        content={CONTENT}
        metadata={meta([item({ offerId: 'o1' })])}
        assistantName="Jarvis"
        act={act}
      />,
    );
    fireEvent.click(screen.getByTestId('proactive-snooze-o1'));
    await waitFor(() => expect(screen.getByText('Offer is no longer open')).toBeTruthy());
    expect(screen.getByTestId('proactive-start-o1')).toBeTruthy();
  });

  it('shows Start again when the offer is reopened after an accepted answer', async () => {
    const act = vi.fn().mockResolvedValue({ offer: { status: 'accepted', revision: 2 } });
    const view = render(
      <ProactiveMessage
        content={CONTENT}
        metadata={meta([item({ offerId: 'o1', revision: 1 })])}
        assistantName="Jarvis"
        act={act}
      />,
    );
    fireEvent.click(screen.getByTestId('proactive-start-o1'));
    await waitFor(() =>
      expect(screen.getByTestId('proactive-item-status-o1').textContent).toBe('Started'),
    );
    // The start failed on the server: the offer is reopened with a newer revision.
    view.rerender(
      <ProactiveMessage
        content={CONTENT}
        metadata={meta([item({ offerId: 'o1', status: 'open', revision: 3 })])}
        assistantName="Jarvis"
        act={act}
      />,
    );
    expect(screen.getByTestId('proactive-start-o1')).toBeTruthy();
    expect(screen.getByTestId('proactive-item-o1').getAttribute('data-status')).toBe('open');
  });

  it('holds the answer only until the metadata catches up', () => {
    const answered = { status: 'accepted' as const, base: 1, revision: 2 };
    expect(itemStatus({ status: 'open', revision: 1 }, answered)).toBe('accepted');
    expect(itemStatus({ status: 'accepted', revision: 2 }, answered)).toBe('accepted');
    expect(itemStatus({ status: 'open', revision: 3 }, answered)).toBe('open');
    const noRevision = { status: 'dismissed' as const, base: 4, revision: null };
    expect(itemStatus({ status: 'open', revision: 4 }, noRevision)).toBe('dismissed');
    expect(itemStatus({ status: 'open', revision: 5 }, noRevision)).toBe('open');
    expect(itemStatus({ status: 'expired', revision: 1 }, null)).toBe('expired');
  });
});
