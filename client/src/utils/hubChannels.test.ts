import { beforeEach, describe, expect, it } from 'vitest';
import {
  ACTIVE_CHANNEL_KEY,
  channelSubtitle,
  channelUnread,
  channelsAssistantName,
  isChannelActivityEvent,
  markChannelReadLocally,
  orderHubChannels,
  pickActiveChannel,
  readActiveChannelId,
  unreadBadgeText,
  upsertHubChannel,
  writeActiveChannelId,
  type HubChannel,
} from './hubChannels';

function ch(over: Partial<HubChannel> & { id: string }): HubChannel {
  return {
    sessionId: `s-${over.id}`,
    name: over.id,
    focus: null,
    isMain: false,
    createdAt: '2026-12-01T00:00:00Z',
    lastMessageAt: '2026-12-01T00:00:00Z',
    unreadCount: 0,
    needsInput: false,
    ...over,
  };
}

describe('hubChannels', () => {
  beforeEach(() => localStorage.clear());

  it('puts Everything first, then the most recently active', () => {
    const list = orderHubChannels([
      ch({ id: 'old', lastMessageAt: '2026-12-02T00:00:00Z' }),
      ch({ id: 'new', lastMessageAt: '2026-12-09T00:00:00Z' }),
      ch({ id: 'main', isMain: true, lastMessageAt: '2026-11-01T00:00:00Z' }),
    ]);
    expect(list.map((c) => c.id)).toEqual(['main', 'new', 'old']);
  });

  it('keeps the order rules when a channel is created or updated', () => {
    const list = orderHubChannels([ch({ id: 'main', isMain: true }), ch({ id: 'a' })]);
    const next = upsertHubChannel(list, ch({ id: 'b', lastMessageAt: '2026-12-05T00:00:00Z' }));
    expect(next.map((c) => c.id)).toEqual(['main', 'b', 'a']);
  });

  it('subtitles Everything as the main channel and others by their focus', () => {
    expect(channelSubtitle({ isMain: true, focus: 'ignored' })).toBe('Your main channel');
    expect(channelSubtitle({ isMain: false, focus: ' Releases ' })).toBe('Releases');
    expect(channelSubtitle({ isMain: false, focus: null })).toBe('');
  });

  it('shows no unread on the open channel and caps the badge', () => {
    const c = ch({ id: 'a', unreadCount: 4 });
    expect(channelUnread(c, 'a')).toBe(0);
    expect(channelUnread(c, 'b')).toBe(4);
    expect(unreadBadgeText(0)).toBeNull();
    expect(unreadBadgeText(7)).toBe('7');
    expect(unreadBadgeText(150)).toBe('99+');
  });

  it('clears one channel unread locally and leaves the list alone when nothing changes', () => {
    const list = [ch({ id: 'a', unreadCount: 2 }), ch({ id: 'b', unreadCount: 1 })];
    const next = markChannelReadLocally(list, 'a');
    expect(next.map((c) => c.unreadCount)).toEqual([0, 1]);
    expect(markChannelReadLocally(next, 'a')).toBe(next);
  });

  it('reopens the saved channel, else Everything', () => {
    const list = [ch({ id: 'main', isMain: true }), ch({ id: 'a' })];
    expect(pickActiveChannel(list, 'a')?.id).toBe('a');
    expect(pickActiveChannel(list, 'gone')?.id).toBe('main');
    expect(pickActiveChannel([], 'a')).toBeNull();
    writeActiveChannelId('a');
    expect(readActiveChannelId()).toBe('a');
    expect(localStorage.getItem(ACTIVE_CHANNEL_KEY)).toBe('a');
  });

  it('refreshes on chat events for a channel session only', () => {
    const ids = new Set(['s-a']);
    expect(isChannelActivityEvent({ type: 'done', sessionId: 's-a' }, ids)).toBe(true);
    expect(isChannelActivityEvent({ type: 'message', message: { session_id: 's-a' } }, ids)).toBe(
      true,
    );
    expect(
      isChannelActivityEvent({ type: 'server_agent_proactive_message', sessionId: 's-a' }, ids),
    ).toBe(true);
    expect(isChannelActivityEvent({ type: 'done', sessionId: 's-other' }, ids)).toBe(false);
    expect(isChannelActivityEvent({ type: 'stream', sessionId: 's-a' }, ids)).toBe(false);
    expect(isChannelActivityEvent(null, ids)).toBe(false);
  });

  it('never names the assistant by the built-in label', () => {
    expect(channelsAssistantName('Server Agent')).toBe('Assistant');
    expect(channelsAssistantName('  ')).toBe('Assistant');
    expect(channelsAssistantName('Jarvis')).toBe('Jarvis');
  });
});
