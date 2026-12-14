import { describe, expect, it } from 'vitest';
import { HUB_RELAY_WAKE_HEADING, hubRelayStartAction } from '@shared/utils/hubRelay';
import type { ProactiveMessageItem } from '@shared/utils/proactiveChannelMessage';
import {
  MAIN_CHANNEL_SUBTITLE,
  applyProactiveMessage,
  channelSubtitle,
  channelsForAccount,
  channelsIntentFor,
  initialChannelsIntent,
  isAccountSwitch,
  pushChannelsIntent,
  selectChannelIntent,
  channelsAssistantName,
  eventTouchesChannels,
  hubRelayStartActionOf,
  indexOfMessage,
  itemWithLocalOverride,
  isHiddenChannelMessage,
  markChannelRead,
  parseHubChannels,
  proactiveItemAfterAction,
  proactiveItemButtons,
  proactiveItemStatusText,
  proactiveMetadataOf,
  resolveActiveChannel,
  shouldRebindChannel,
  unreadElsewhere,
  visibleChannelMessages,
  type HubChannel,
} from './channelsShell';

const channel = (over: Partial<HubChannel>): HubChannel => ({
  id: 'c',
  sessionId: 's',
  name: 'Channel',
  focus: null,
  isMain: false,
  unreadCount: 0,
  ...over,
});

const everything = channel({ id: 'main', sessionId: 'hub-1', name: 'Everything', isMain: true });

const item = (over: Partial<ProactiveMessageItem> = {}): ProactiveMessageItem => ({
  offerId: 'o1',
  kind: 'deploy_failed',
  title: 'Staging deploy failed',
  reason: 'Build step exited 1',
  action: 'Look at the logs',
  urgency: 'normal',
  status: 'open',
  revision: 1,
  actionSessionId: null,
  sessionId: null,
  agentId: null,
  ...over,
});

describe('channel list', () => {
  it('puts Everything first, then the most recent, and drops malformed rows', () => {
    const list = parseHubChannels({
      channels: [
        { id: 'old', sessionId: 's-old', name: 'Old', lastMessageAt: '2026-01-01', unreadCount: 2 },
        { id: 'main', sessionId: 'hub-1', name: 'Everything', isMain: true, lastMessageAt: '2025' },
        { id: 'new', sessionId: 's-new', name: 'New', lastMessageAt: '2026-06-01' },
        { id: 'broken', name: 'No session' },
      ],
    });
    expect(list.map((c) => c.id)).toEqual(['main', 'new', 'old']);
    expect(list[2].unreadCount).toBe(2);
    expect(parseHubChannels(null)).toEqual([]);
  });

  it('labels Everything as the main channel and other channels by their focus', () => {
    expect(channelSubtitle(everything)).toBe(MAIN_CHANNEL_SUBTITLE);
    expect(channelSubtitle(channel({ focus: 'Only the mobile app' }))).toBe('Only the mobile app');
    expect(channelSubtitle(channel({ focus: null }))).toBe('');
  });

  it('opens the requested channel, falling back to Everything when it is gone', () => {
    const work = channel({ id: 'work', sessionId: 's-work' });
    expect(resolveActiveChannel([everything, work], 'work')).toBe(work);
    expect(resolveActiveChannel([everything, work], 'archived')).toBe(everything);
    expect(resolveActiveChannel([everything, work], null)).toBe(everything);
    expect(resolveActiveChannel([], null)).toBeNull();
  });

  it('counts unread outside the open channel and clears the open one locally', () => {
    const list = [
      { ...everything, unreadCount: 3 },
      channel({ id: 'work', sessionId: 's-work', unreadCount: 2 }),
    ];
    expect(unreadElsewhere(list, 'main')).toBe(2);
    expect(unreadElsewhere(list, 'work')).toBe(3);
    const read = markChannelRead(list, 'main');
    expect(read[0].unreadCount).toBe(0);
    expect(read[1]).toBe(list[1]);
  });

  it('reloads on activity in a channel session or a proactive message only', () => {
    const list = [everything];
    expect(eventTouchesChannels({ type: 'done', sessionId: 'hub-1' }, list)).toBe(true);
    expect(
      eventTouchesChannels({ type: 'message_added', message: { session_id: 'hub-1' } }, list),
    ).toBe(true);
    expect(eventTouchesChannels({ type: 'server_agent_proactive_message' }, list)).toBe(true);
    expect(eventTouchesChannels({ type: 'done', sessionId: 'project-sess' }, list)).toBe(false);
    expect(eventTouchesChannels(null, list)).toBe(false);
  });

  it('never calls the assistant Server Agent', () => {
    expect(channelsAssistantName({ name: 'Jarvis' })).toBe('Jarvis');
    expect(channelsAssistantName({ name: '  ' })).toBe('Assistant');
    expect(channelsAssistantName(null)).not.toContain('Server Agent');
  });
});

describe('relay wake turns', () => {
  const wake = {
    id: 'w',
    role: 'user',
    content: `${HUB_RELAY_WAKE_HEADING}\n\nA session has news.`,
  };
  const typed = { id: 'u', role: 'user', content: 'What is blocking the deploy?' };
  const reply = { id: 'a', role: 'assistant', content: `${HUB_RELAY_WAKE_HEADING} quoted` };

  it('hides the server-sent wake turn and keeps what the user typed and the answer', () => {
    expect(isHiddenChannelMessage(wake)).toBe(true);
    expect(isHiddenChannelMessage(typed)).toBe(false);
    expect(isHiddenChannelMessage(reply)).toBe(false);
    expect(visibleChannelMessages([typed, wake, reply]).map((m) => m.id)).toEqual(['u', 'a']);
  });
});

describe('proactive items', () => {
  const metadata = { kind: 'proactive_offers', channelId: 'main', items: [item()] };

  it('reads the item list only from an assistant message', () => {
    expect(proactiveMetadataOf({ role: 'assistant', metadata: JSON.stringify(metadata) })).toEqual(
      metadata,
    );
    expect(proactiveMetadataOf({ role: 'user', metadata })).toBeNull();
    expect(proactiveMetadataOf({ role: 'assistant', metadata: null })).toBeNull();
    expect(proactiveMetadataOf({ role: 'assistant', metadata: { kind: 'other' } })).toBeNull();
  });

  it('offers Start, Not now, and the do-not-message action on an open item', () => {
    expect(proactiveItemButtons(item())).toEqual([
      { action: 'accept', label: 'Start' },
      { action: 'snooze', label: 'Not now' },
      { action: 'never', label: "Don't message me about this again" },
    ]);
    expect(proactiveItemStatusText(item())).toBeNull();
  });

  it('shows a status line instead of buttons once the item settles', () => {
    expect(proactiveItemButtons(item({ status: 'accepted' }))).toEqual([]);
    expect(proactiveItemStatusText(item({ status: 'accepted' }))).toBe('Started');
    expect(proactiveItemStatusText(item({ status: 'suppressed' }))).toBe(
      "I won't message you about this again",
    );
  });

  it('settles each action to the status the server moves the offer to', () => {
    expect(proactiveItemAfterAction(item(), 'accept').status).toBe('accepted');
    expect(proactiveItemAfterAction(item(), 'snooze').status).toBe('dismissed');
    expect(proactiveItemAfterAction(item(), 'open').status).toBe('opened');
    expect(proactiveItemAfterAction(item(), 'never').status).toBe('suppressed');
  });

  it('appends a new proactive message and replaces an updated one in place', () => {
    type Row = { id: string; v?: number };
    const a: Row = { id: 'a' };
    const p: Row = { id: 'p', v: 1 };
    expect(applyProactiveMessage([a], p, 'created')).toEqual([a, p]);
    expect(applyProactiveMessage([a, p], { id: 'p', v: 2 }, 'updated')).toEqual([
      a,
      { id: 'p', v: 2 },
    ]);
    expect(applyProactiveMessage([a], { id: 'older' }, 'updated')).toEqual([a]);
  });
});

describe('compact Start and push focus', () => {
  it('reads the hub relay Start action off a forward event', () => {
    const action = hubRelayStartAction({
      forwardId: 'f1',
      projectId: 'app',
      agentId: 'ada',
      name: 'Fix login',
      summary: 'Repair the redirect.',
      mode: 'manual',
    });
    expect(hubRelayStartActionOf({ forwardId: 'f1', inlineAction: action })).toEqual(action);
    expect(hubRelayStartActionOf({ forwardId: 'f1' })).toBeNull();
    expect(hubRelayStartActionOf({ inlineAction: { kind: 'other' } })).toBeNull();
  });

  it('finds the pushed message among the chat rows', () => {
    const rows = [
      { type: 'message', key: 'm1' },
      { type: 'message', key: 'm2' },
      { type: 'thinking', key: 'thinking' },
    ];
    expect(indexOfMessage(rows, 'm2')).toBe(1);
    expect(indexOfMessage(rows, 'missing')).toBe(-1);
    expect(indexOfMessage(rows, null)).toBe(-1);
  });
});

describe('shouldRebindChannel', () => {
  const base = {
    channelSessionId: 'hub-2',
    hubSessionId: 'hub-2',
    activeSessionId: 'hub-1',
    activeAgentId: '__hub_assistant__',
  };
  it('rebinds only when another hub session took over the bound channel', () => {
    expect(shouldRebindChannel(base)).toBe(true);
    expect(shouldRebindChannel({ ...base, activeSessionId: 'hub-2' })).toBe(false);
    expect(shouldRebindChannel({ ...base, hubSessionId: 'hub-fresh' })).toBe(false);
    expect(shouldRebindChannel({ ...base, activeAgentId: 'proj-agent' })).toBe(false);
    expect(shouldRebindChannel({ ...base, activeSessionId: null })).toBe(false);
  });
});

describe('channelsForAccount', () => {
  it('returns a list only for the account it was loaded for', () => {
    const owned = { key: 'account:a', list: [everything], loaded: true };
    expect(channelsForAccount(owned, 'account:a')).toEqual([everything]);
    expect(channelsForAccount(owned, 'account:b')).toEqual([]);
    expect(channelsForAccount(owned, null)).toEqual([]);
  });
});

describe('itemWithLocalOverride', () => {
  it('keeps the local state only until a newer server revision arrives', () => {
    const local = { ...item({ revision: 1 }), status: 'accepted' as const };
    expect(itemWithLocalOverride(item({ revision: 1 }), undefined).status).toBe('open');
    expect(itemWithLocalOverride(item({ revision: 1 }), local).status).toBe('accepted');
    expect(itemWithLocalOverride(item({ revision: 2, status: 'expired' }), local).status).toBe(
      'expired',
    );
    expect(itemWithLocalOverride(item({ revision: 3, status: 'open' }), local).status).toBe('open');
  });
});

describe('channels intent', () => {
  const push = { channelId: 'main', messageId: 'm-7' };

  it('adopts a push made before any account is active', () => {
    const cold = initialChannelsIntent(null, push);
    expect(cold).toEqual({ account: null, channelId: 'main', messageId: 'm-7', request: 1 });
    expect(channelsIntentFor(cold, 'a')).toEqual({ ...cold, account: 'a' });
  });

  it('keeps an intent while no account is active and resets it for another account', () => {
    const owned = initialChannelsIntent('a', push);
    expect(channelsIntentFor(owned, null)).toBe(owned);
    expect(channelsIntentFor(owned, 'a')).toBe(owned);
    expect(channelsIntentFor(owned, 'b')).toEqual({
      account: 'b',
      channelId: null,
      messageId: null,
      request: 1,
    });
  });

  it('counts each push and clears the scroll target when the user picks a channel', () => {
    const first = initialChannelsIntent('a', push);
    const again = pushChannelsIntent(first, 'a', push);
    expect(again.request).toBe(2);
    expect(pushChannelsIntent(first, 'a', {})).toBe(first);
    expect(selectChannelIntent(again, 'a', 'work')).toEqual({
      account: 'a',
      channelId: 'work',
      messageId: null,
      request: 2,
    });
  });

  it('ignores a pick made under another account', () => {
    const late = selectChannelIntent(initialChannelsIntent('b', null), 'a', 'a-channel');
    expect(channelsIntentFor(late, 'b').channelId).toBeNull();
  });

  it('treats only a change between two accounts as a switch', () => {
    expect(isAccountSwitch(null, 'a')).toBe(false);
    expect(isAccountSwitch('a', null)).toBe(false);
    expect(isAccountSwitch('a', 'a')).toBe(false);
    expect(isAccountSwitch('a', 'b')).toBe(true);
  });
});
