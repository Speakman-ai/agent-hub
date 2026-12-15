import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const appState = vi.hoisted(() => {
  const listeners = new Set<(next: string) => void>();
  return {
    currentState: 'active' as string,
    listeners,
    addEventListener: (_type: string, cb: (next: string) => void) => {
      listeners.add(cb);
      return { remove: () => listeners.delete(cb) };
    },
  };
});
vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  TextInput: 'TextInput',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Modal: 'Modal',
  Alert: { alert: vi.fn() },
  AppState: appState,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
vi.mock('../components/BrandLogo', () => ({ default: 'BrandLogo' }));
vi.mock('../components/ChannelsServerPicker', () => ({ default: 'ChannelsServerPicker' }));

const nav = vi.hoisted(() => ({
  params: {} as Record<string, unknown>,
  navigate: vi.fn(),
  setParams: vi.fn(),
}));
vi.mock('@react-navigation/native', async () => {
  const React = await import('react');
  return {
    useFocusEffect: (effect: () => void | (() => void)) => React.useEffect(effect, [effect]),
    useIsFocused: () => true,
    useNavigation: () => nav,
    useRoute: () => ({ params: nav.params }),
  };
});

const chatProps = vi.hoisted(() => ({ last: null as any }));
vi.mock('./ChatScreen', () => ({
  default: (props: any) => {
    chatProps.last = props;
    return null;
  },
}));

const app = vi.hoisted(() => ({
  activeAgentId: 'proj-agent',
  activeSessionId: null as string | null,
  hubSessionId: null as string | null,
  clearHubChat: vi.fn(),
  handleOpenHandoffSession: vi.fn(),
  openSpawnedSession: vi.fn(async (_row: unknown) => undefined),
  setActiveSessionId: vi.fn(),
  setHubFocused: vi.fn(),
  setHubSessionId: vi.fn(),
  setSessionEngine: vi.fn(),
  setSessionModel: vi.fn(),
  listeners: new Set<(e: any) => void>(),
  subscribeChannelActivity: (l: (e: any) => void) => {
    app.listeners.add(l);
    return () => app.listeners.delete(l);
  },
}));
vi.mock('../context/AppContext', () => ({ useApp: () => app }));
const account = vi.hoisted(() => ({ key: 'account:a' as string | null }));
vi.mock('../utils/serverAgentInstance', () => ({
  useServerAgentSettings: () => ({ name: 'Jarvis' }),
  useServerAgentAccountKey: () => account.key,
}));
vi.mock('../utils/simpleShell', () => ({
  writeShellMode: vi.fn(async () => undefined),
  takePreSimpleTarget: vi.fn(async () => null),
}));

const hubChannels = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  archive: vi.fn(),
  markRead: vi.fn(),
}));
vi.mock('../utils/api', () => ({
  api: {
    hubChannels,
    getHubSession: vi.fn(async () => ({ session: { engine: 'claude-code', model: 'opus' } })),
  },
}));

// The production React build has no `act`; load the development one.
const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: ChannelsScreen } = await import('./ChannelsScreen');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

const EVERYTHING = {
  id: 'main',
  sessionId: 'hub-1',
  name: 'Everything',
  focus: null,
  isMain: true,
  unreadCount: 0,
  lastMessageAt: '2026-12-13T10:00:00Z',
};
const WORK = {
  id: 'work',
  sessionId: 'hub-2',
  name: 'Work',
  focus: 'Only the mobile app',
  isMain: false,
  unreadCount: 3,
  lastMessageAt: '2026-12-13T11:00:00Z',
};

function byId(renderer: ReactTestRenderer, testID: string) {
  return renderer.root.findByProps({ testID });
}
function has(renderer: ReactTestRenderer, testID: string) {
  return renderer.root.findAllByProps({ testID }).length > 0;
}
function allText(renderer: ReactTestRenderer): string {
  return JSON.stringify(renderer.toJSON());
}

async function mount() {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(<ChannelsScreen />);
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return renderer;
}

describe('ChannelsScreen', () => {
  beforeEach(() => {
    vi.useRealTimers();
    nav.params = {};
    account.key = 'account:a';
    appState.currentState = 'active';
    nav.navigate.mockReset();
    nav.setParams.mockReset();
    chatProps.last = null;
    app.listeners.clear();
    for (const fn of Object.values(hubChannels)) fn.mockReset();
    hubChannels.list.mockResolvedValue({ channels: [WORK, EVERYTHING] });
    hubChannels.markRead.mockResolvedValue({});
    app.handleOpenHandoffSession.mockReset();
    app.openSpawnedSession.mockClear();
    app.setHubSessionId.mockReset();
    app.setActiveSessionId.mockReset();
    app.activeAgentId = 'proj-agent';
    app.activeSessionId = null;
    app.hubSessionId = null;
  });

  it("lands in Everything's stream under the assistant's own name", async () => {
    const renderer = await mount();
    expect(byId(renderer, 'channels-title').props.children).toBe('Jarvis');
    expect(byId(renderer, 'channels-channel-name').props.children).toBe('Everything');
    expect(app.setHubSessionId).toHaveBeenCalledWith('hub-1');
    expect(app.handleOpenHandoffSession).toHaveBeenCalledWith('__hub_assistant__', 'hub-1');
    expect(chatProps.last).toMatchObject({ channels: true, simpleServer: true });
    expect(chatProps.last.onClearChat).toBeTypeOf('function');
    expect(allText(renderer)).not.toContain('Server Agent');
    // Work has unread, so the hamburger shows it.
    expect(has(renderer, 'channels-menu-unread')).toBe(true);
    renderer.unmount();
  });

  it('lists Everything first as the main channel, then the rest, and New channel', async () => {
    const renderer = await mount();
    await act(async () => {
      byId(renderer, 'channels-menu').props.onPress();
    });
    const rows = renderer.root
      .findAll(
        (n) => typeof n.props.testID === 'string' && n.props.testID.startsWith('channel-row-'),
      )
      .map((n) => n.props.testID);
    expect(rows).toEqual(['channel-row-main', 'channel-row-work']);
    expect(allText(renderer)).toContain('Your main channel');
    expect(byId(renderer, 'channel-unread-work')).toBeTruthy();
    expect(byId(renderer, 'channel-row-main').props.onLongPress).toBeUndefined();
    expect(byId(renderer, 'channel-row-work').props.onLongPress).toBeTypeOf('function');
    expect(has(renderer, 'channels-new')).toBe(true);
    renderer.unmount();
  });

  it('switches channels and marks the opened one read', async () => {
    const renderer = await mount();
    await act(async () => {
      byId(renderer, 'channel-row-work').props.onPress();
    });
    expect(byId(renderer, 'channels-channel-name').props.children).toBe('Work');
    expect(app.setHubSessionId).toHaveBeenLastCalledWith('hub-2');
    expect(hubChannels.markRead).toHaveBeenCalledWith('work');
    // Only Everything can be cleared.
    expect(chatProps.last.onClearChat).toBeUndefined();
    renderer.unmount();
  });

  it('opens the channel and message a push names', async () => {
    nav.params = { channelId: 'main', messageId: 'm-7' };
    const renderer = await mount();
    expect(chatProps.last.focusMessageId).toBe('m-7');
    expect(nav.setParams).toHaveBeenCalledWith({ channelId: undefined, messageId: undefined });
    renderer.unmount();
  });

  it('reloads unread counts on activity in a channel session', async () => {
    const renderer = await mount();
    expect(hubChannels.list).toHaveBeenCalledTimes(1);
    hubChannels.list.mockResolvedValue({ channels: [{ ...WORK, unreadCount: 4 }, EVERYTHING] });
    vi.useFakeTimers();
    await act(async () => {
      for (const l of app.listeners) l({ type: 'done', sessionId: 'project-session' });
      vi.advanceTimersByTime(500);
    });
    expect(hubChannels.list).toHaveBeenCalledTimes(1);
    await act(async () => {
      for (const l of app.listeners) l({ type: 'done', sessionId: 'hub-2' });
      vi.advanceTimersByTime(500);
    });
    vi.useRealTimers();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(hubChannels.list).toHaveBeenCalledTimes(2);
    await act(async () => {
      byId(renderer, 'channels-menu').props.onPress();
    });
    expect(byId(renderer, 'channel-unread-work').findByType('Text' as any).props.children).toBe(4);
    renderer.unmount();
  });

  it('takes the chosen channel back when a sessions load started earlier lands on Everything', async () => {
    const renderer = await mount();
    // The hub agent is now active; the loader for it is still in flight.
    app.activeAgentId = '__hub_assistant__';
    await act(async () => {
      byId(renderer, 'channel-row-work').props.onPress();
    });
    expect(app.setHubSessionId).toHaveBeenLastCalledWith('hub-2');
    app.hubSessionId = 'hub-2';
    app.activeSessionId = 'hub-2';
    app.setActiveSessionId.mockClear();
    // The pending load resolves and selects the session it was asked for.
    app.activeSessionId = 'hub-1';
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    expect(app.setActiveSessionId).toHaveBeenCalledWith('hub-2');
    renderer.unmount();
  });

  it('leaves the chat alone after Clear and after opening a project session', async () => {
    const renderer = await mount();
    app.activeAgentId = '__hub_assistant__';
    app.hubSessionId = 'hub-1';
    app.activeSessionId = 'hub-1';
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    app.setActiveSessionId.mockClear();
    // Clear binds a fresh hub session before the channel list reloads.
    app.hubSessionId = 'hub-fresh';
    app.activeSessionId = 'hub-fresh';
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    expect(app.setActiveSessionId).not.toHaveBeenCalled();
    // A session link switches to its project agent on the way to Full Hub.
    app.hubSessionId = 'hub-1';
    app.activeAgentId = 'proj-agent';
    app.activeSessionId = 'project-sess';
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    expect(app.setActiveSessionId).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('opens a background run picked in the sessions sheet in Full Hub, not in the channel', async () => {
    const renderer = await mount();
    app.activeAgentId = '__hub_assistant__';
    app.hubSessionId = 'hub-1';
    app.activeSessionId = 'hub-1';
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    app.setActiveSessionId.mockClear();
    const run = { id: 'bg-run', agent_id: '__hub_assistant__', name: 'Add dark mode' };
    const order: string[] = [];
    nav.navigate.mockImplementation(() => order.push('navigate'));
    app.openSpawnedSession.mockImplementation(async () => {
      order.push('open');
    });
    await act(async () => {
      chatProps.last.onOpenSpawnedSession(run);
    });
    expect(nav.navigate).toHaveBeenCalledWith('Chat');
    expect(app.openSpawnedSession).toHaveBeenCalledWith(run);
    // Channels is left before the run becomes the active session, so its
    // rebind (the run shares the channel's agent) cannot take the chat back.
    expect(order).toEqual(['navigate', 'open']);
    expect(app.setActiveSessionId).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('asks for a new scroll when the same push is tapped twice', async () => {
    nav.params = { channelId: 'main', messageId: 'm-7' };
    const renderer = await mount();
    const first = chatProps.last.focusRequest;
    // The screen consumed the params; a second tap sets them again.
    nav.params = {};
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    nav.params = { channelId: 'main', messageId: 'm-7' };
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    expect(chatProps.last.focusMessageId).toBe('m-7');
    expect(chatProps.last.focusRequest).toBe(first + 1);
    renderer.unmount();
  });

  it("drops the previous account's channels and binds only the new account's list", async () => {
    const renderer = await mount();
    await act(async () => {
      byId(renderer, 'channel-row-work').props.onPress();
    });
    expect(app.setHubSessionId).toHaveBeenLastCalledWith('hub-2');
    app.setHubSessionId.mockClear();
    app.handleOpenHandoffSession.mockClear();
    app.setActiveSessionId.mockClear();

    // Switch server in Settings; the new server's list request fails.
    let resolveOld!: (v: unknown) => void;
    hubChannels.list.mockReset().mockRejectedValue(new Error('offline'));
    account.key = 'account:b';
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(has(renderer, 'channels-channel-name')).toBe(false);
    expect(allText(renderer)).toContain('Could not load your channels.');
    expect(app.setHubSessionId).not.toHaveBeenCalled();
    expect(app.setActiveSessionId).not.toHaveBeenCalled();

    // A response that arrives for the old account is ignored.
    hubChannels.list.mockReset().mockReturnValue(new Promise((r) => (resolveOld = r)));
    account.key = 'account:a';
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    account.key = 'account:b';
    hubChannels.list.mockResolvedValue({
      channels: [{ ...EVERYTHING, id: 'b-main', sessionId: 'b-hub' }],
    });
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    await act(async () => {
      resolveOld({ channels: [WORK, EVERYTHING] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(byId(renderer, 'channels-channel-name').props.children).toBe('Everything');
    expect(app.setHubSessionId).toHaveBeenLastCalledWith('b-hub');
    expect(app.setHubSessionId).not.toHaveBeenCalledWith('hub-1');
    expect(app.setHubSessionId).not.toHaveBeenCalledWith('hub-2');
    renderer.unmount();
  });

  it('leaves messages that arrive while the phone is locked unread until the app is back', async () => {
    const renderer = await mount();
    hubChannels.markRead.mockClear();
    // Lock the phone: navigation focus stays true, AppState does not.
    appState.currentState = 'background';
    await act(async () => {
      for (const l of appState.listeners) l('background');
    });
    // A new message lands in Everything while JS and the socket still run.
    hubChannels.list.mockResolvedValue({
      channels: [WORK, { ...EVERYTHING, unreadCount: 2 }],
    });
    vi.useFakeTimers();
    await act(async () => {
      for (const l of app.listeners) l({ type: 'done', sessionId: 'hub-1' });
      vi.advanceTimersByTime(500);
    });
    vi.useRealTimers();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(hubChannels.markRead).not.toHaveBeenCalled();

    const listCalls = hubChannels.list.mock.calls.length;
    appState.currentState = 'active';
    await act(async () => {
      for (const l of appState.listeners) l('active');
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(hubChannels.list.mock.calls.length).toBe(listCalls + 1);
    expect(hubChannels.markRead).toHaveBeenCalledWith('main');
    renderer.unmount();
  });

  it('keeps a cold-start push target when the first account activates', async () => {
    // The app opens from the push before the socket connects: no account yet.
    account.key = null;
    nav.params = { channelId: 'work', messageId: 'm-7' };
    const renderer = await mount();
    expect(nav.setParams).toHaveBeenCalledWith({ channelId: undefined, messageId: undefined });
    expect(hubChannels.list).not.toHaveBeenCalled();
    nav.params = {};

    account.key = 'account:a';
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(hubChannels.list).toHaveBeenCalled();
    expect(byId(renderer, 'channels-channel-name').props.children).toBe('Work');
    expect(chatProps.last.focusMessageId).toBe('m-7');
    expect(chatProps.last.focusRequest).toBe(1);
    renderer.unmount();
  });

  it('keeps the target through a gap with no account, and drops it on a real switch', async () => {
    nav.params = { channelId: 'work', messageId: 'm-7' };
    const renderer = await mount();
    nav.params = {};
    account.key = null;
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    account.key = 'account:a';
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(byId(renderer, 'channels-channel-name').props.children).toBe('Work');
    expect(chatProps.last.focusMessageId).toBe('m-7');

    hubChannels.list.mockResolvedValue({
      channels: [{ ...EVERYTHING, id: 'b-main', sessionId: 'b-hub' }, { ...WORK }],
    });
    account.key = 'account:b';
    await act(async () => {
      renderer.update(<ChannelsScreen />);
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    // Even though account B also lists a channel with the id 'work'.
    expect(byId(renderer, 'channels-channel-name').props.children).toBe('Everything');
    expect(chatProps.last.focusMessageId).toBeNull();
    renderer.unmount();
  });
});
