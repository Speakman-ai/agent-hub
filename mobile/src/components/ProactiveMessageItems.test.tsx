import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));

const actOnServerAgentOffer = vi.hoisted(() => vi.fn());
vi.mock('../utils/api', () => ({ api: { actOnServerAgentOffer } }));

// The production React build has no `act`; load the development one.
const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: ProactiveMessageItems } = await import('./ProactiveMessageItems');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

const item = (offerId: string, title: string, status = 'open', revision = 1) => ({
  offerId,
  kind: 'deploy_failed',
  title,
  reason: 'Build exited 1',
  action: 'Read the logs',
  urgency: 'normal',
  status,
  revision,
  actionSessionId: null,
});

function message(items: unknown[]) {
  return {
    id: 'm-1',
    role: 'assistant',
    content: 'Good morning. 2 things came up',
    metadata: JSON.stringify({ kind: 'proactive_offers', channelId: 'main', items }),
  };
}

function has(renderer: ReactTestRenderer, testID: string) {
  return renderer.root.findAllByProps({ testID }).length > 0;
}

describe('ProactiveMessageItems', () => {
  beforeEach(() => {
    actOnServerAgentOffer.mockReset();
  });

  it('shows the three actions on each open item and nothing for a plain message', async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <ProactiveMessageItems
          message={message([item('o1', 'Staging failed'), item('o2', 'Prod failed', 'accepted')])}
        />,
      );
    });
    for (const action of ['accept', 'snooze', 'never']) {
      expect(has(renderer, `proactive-item-${action}-o1`)).toBe(true);
      expect(has(renderer, `proactive-item-${action}-o2`)).toBe(false);
    }
    expect(
      renderer.root.findByProps({ testID: 'proactive-item-never-o1' }).props.accessibilityLabel,
    ).toBe("Don't message me about this again");
    expect(renderer.root.findByProps({ testID: 'proactive-item-status-o2' }).props.children).toBe(
      'Started',
    );

    await act(async () => {
      renderer.update(
        <ProactiveMessageItems message={{ id: 'x', role: 'assistant', content: 'hi' }} />,
      );
    });
    expect(renderer.toJSON()).toBeNull();
  });

  it('saves the preference and settles the item and the siblings it retired', async () => {
    actOnServerAgentOffer.mockResolvedValue({ offer: {}, retiredOfferIds: ['o1', 'o2'] });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <ProactiveMessageItems
          message={message([
            item('o1', 'Staging failed'),
            item('o2', 'Staging failed again'),
            item('o3', 'Sender wrote'),
          ])}
        />,
      );
    });
    await act(async () => {
      renderer.root.findByProps({ testID: 'proactive-item-never-o1' }).props.onPress();
    });
    expect(actOnServerAgentOffer).toHaveBeenCalledWith('o1', 'never');
    expect(has(renderer, 'proactive-item-status-o1')).toBe(true);
    expect(has(renderer, 'proactive-item-status-o2')).toBe(true);
    expect(has(renderer, 'proactive-item-accept-o3')).toBe(true);
  });

  it('keeps the buttons and shows the error when the action fails', async () => {
    actOnServerAgentOffer.mockRejectedValue(new Error('Offer is no longer open'));
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <ProactiveMessageItems message={message([item('o1', 'Staging failed')])} />,
      );
    });
    await act(async () => {
      renderer.root.findByProps({ testID: 'proactive-item-accept-o1' }).props.onPress();
    });
    expect(actOnServerAgentOffer).toHaveBeenCalledWith('o1', 'accept');
    expect(has(renderer, 'proactive-item-accept-o1')).toBe(true);
    expect(
      renderer.root.findAll((n) => n.props.children === 'Offer is no longer open').length,
    ).toBeGreaterThan(0);
  });

  it('shows the retry buttons again when the server reopens a started item', async () => {
    actOnServerAgentOffer.mockResolvedValue({ offer: {} });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <ProactiveMessageItems message={message([item('o1', 'Staging failed')])} />,
      );
    });
    await act(async () => {
      renderer.root.findByProps({ testID: 'proactive-item-accept-o1' }).props.onPress();
    });
    // Started locally before any broadcast.
    expect(has(renderer, 'proactive-item-status-o1')).toBe(true);
    // The server accepted it, then reopened it after the dispatch failed.
    await act(async () => {
      renderer.update(
        <ProactiveMessageItems message={message([item('o1', 'Staging failed', 'accepted', 2)])} />,
      );
    });
    expect(has(renderer, 'proactive-item-status-o1')).toBe(true);
    await act(async () => {
      renderer.update(
        <ProactiveMessageItems message={message([item('o1', 'Staging failed', 'open', 3)])} />,
      );
    });
    expect(has(renderer, 'proactive-item-status-o1')).toBe(false);
    expect(has(renderer, 'proactive-item-accept-o1')).toBe(true);
  });

  it('shows a reopened item even when the accepted broadcast never arrived', async () => {
    actOnServerAgentOffer.mockResolvedValue({ offer: {} });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <ProactiveMessageItems message={message([item('o1', 'Staging failed')])} />,
      );
    });
    await act(async () => {
      renderer.root.findByProps({ testID: 'proactive-item-accept-o1' }).props.onPress();
    });
    // Same revision, still open on the server: the local Started stays.
    await act(async () => {
      renderer.update(
        <ProactiveMessageItems message={message([item('o1', 'Staging failed', 'open', 1)])} />,
      );
    });
    expect(has(renderer, 'proactive-item-status-o1')).toBe(true);
    await act(async () => {
      renderer.update(
        <ProactiveMessageItems message={message([item('o1', 'Staging failed', 'open', 2)])} />,
      );
    });
    expect(has(renderer, 'proactive-item-accept-o1')).toBe(true);
  });
});
