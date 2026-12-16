/**
 * A push scroll in Channels keeps the pushed message in view, and a switch to
 * another channel (even one with as many messages) scrolls that channel to
 * its latest message as usual.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const branchControls = vi.hoisted(() => [] as any[]);

vi.mock('react-native', () => {
  const passthrough = (name: string) => name;
  return {
    View: passthrough('View'),
    Text: passthrough('Text'),
    FlatList: passthrough('FlatList'),
    ActivityIndicator: passthrough('ActivityIndicator'),
    ScrollView: passthrough('ScrollView'),
    TouchableOpacity: passthrough('TouchableOpacity'),
    StyleSheet: { create: (s: any) => s, hairlineWidth: 1 },
    Alert: { alert: vi.fn() },
    Platform: { OS: 'ios', select: (o: any) => o.ios },
    Keyboard: { addListener: () => ({ remove() {} }), dismiss() {} },
  };
});
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
vi.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: vi.fn(), setOptions: vi.fn(), addListener: () => () => {} }),
  useFocusEffect: () => {},
}));
vi.mock('lucide-react-native', () => {
  const icon = () => null;
  return {
    ChevronDown: icon,
    Files: icon,
    Gauge: icon,
    Globe: icon,
    History: icon,
    MessageCircleQuestion: icon,
    Monitor: icon,
    SquareTerminal: icon,
  };
});
vi.mock('../components/ProjectViewTabs', () => ({ default: () => null }));
vi.mock('../components/TopBar', () => ({ default: () => null }));
vi.mock('../components/ChatMessage', () => ({ default: () => null }));
vi.mock('../components/StreamingMessage', () => ({ default: () => null }));
vi.mock('../components/ThinkingIndicator', () => ({ default: () => null }));
vi.mock('../components/MessageInput', () => ({ default: () => null }));
vi.mock('../components/SessionApprovalCard', () => ({ default: () => null }));
vi.mock('../components/ChromeConnectCard', () => ({ default: () => null }));
vi.mock('../components/SessionPollerBanner', () => ({ default: () => null }));
vi.mock('../components/SessionEngineModelSheet', () => ({ default: () => null }));
vi.mock('../components/AgentSwitcher', () => ({ default: () => null }));
vi.mock('../components/DelegationPanel', () => ({ default: () => null }));
vi.mock('../components/SessionTail', () => ({ default: () => null }));
vi.mock('../components/SessionAgentsPanel', () => ({ default: () => null }));
vi.mock('../components/SessionActionsMenuSheet', () => ({ default: () => null }));
vi.mock('../components/FinalizeBar', () => ({ default: () => null }));
vi.mock('../components/SessionBranchControl', () => ({
  default: (props: any) => {
    branchControls.push(props);
    return null;
  },
}));
vi.mock('../components/SpawnedSessionsSheet', () => ({ default: () => null }));
vi.mock('../components/SessionDesignFilesPanel', () => ({ default: () => null }));
vi.mock('../components/SessionArtifactsPanel', () => ({ default: () => null }));
vi.mock('../components/SessionChatDraftsPanel', () => ({ default: () => null }));
vi.mock('../components/SessionTimelinePanel', () => ({ default: () => null }));
vi.mock('../components/MobileTerminalPane', () => ({ default: () => null }));
vi.mock('../components/MobileBrowserPane', () => ({ default: () => null }));
vi.mock('../components/MobilePreviewPane', () => ({ default: () => null }));
vi.mock('../components/PreviewChatLayout', () => ({
  default: ({ children }: any) => children ?? null,
}));
vi.mock('../components/MobileContextUsagePanel', () => ({ default: () => null }));
vi.mock('../components/SessionSideBarSheet', () => ({ default: () => null }));
vi.mock('../components/ResolveSessionPrBanner', () => ({ default: () => null }));
vi.mock('../components/WindowKeyboardAvoidingView', () => ({
  default: ({ children }: any) => children ?? null,
}));
vi.mock('../components/SessionForwardCard', () => ({
  SessionForwardDock: () => null,
  SessionForwardDockContext: { Provider: ({ children }: any) => children ?? null },
  SessionForwardChatProjectContext: { Provider: ({ children }: any) => children ?? null },
  SessionForwardInlineContext: { Provider: ({ children }: any) => children ?? null },
  createOpenForwardScanner: () => ({ scan: async () => [], reset: () => {} }),
  useDockedForwards: () => [],
}));
vi.mock('../components/OnDemandReview', () => ({
  OnDemandReviewAction: () => null,
  onDemandAskAgent: vi.fn(),
}));
vi.mock('../hooks/useFinalizeRunPoll', () => ({
  useFinalizeRunPoll: () => ({
    status: null,
    phase: null,
    phases: null,
    run: null,
    refresh: vi.fn(),
  }),
}));
vi.mock('../hooks/useSessionCommittable', () => ({ useSessionCommittable: () => true }));
vi.mock('../utils/api', () => {
  const api = new Proxy(
    {},
    { get: (_t, key) => (key === 'then' ? undefined : vi.fn(async () => ({}))) },
  );
  return { api };
});
vi.mock('../utils/auth', () => ({
  getAuthRecord: () => null,
  isHostedTerminalEnabled: () => true,
  subscribeHostedTerminal: () => () => {},
}));

const session = {
  id: 's1',
  agent_id: 'a1',
  name: 'Fix PET warning',
  use_worktree: 1,
  worktree_path: '/wt/s1',
  worktree_branch: 'feature/pet',
  session_mode: 'chat',
};
const appState: Record<string, unknown> = {
  agents: [{ id: 'a1', name: 'Dev', project_id: 'p1' }],
  activeAgent: { id: 'a1', name: 'Dev', projectId: 'p1' },
  activeAgentId: 'a1',
  activeSessionId: 's1',
  sessions: [session],
  projects: [{ id: 'p1', name: 'Proj', gitHost: 'agenthub' }],
  messages: [] as any[],
  isProcessing: false,
  connected: true,
};
vi.mock('../context/AppContext', () => ({
  useApp: () =>
    new Proxy(appState, {
      get: (target, key: string) => {
        if (key in target) return target[key];
        if (key.startsWith('handle') || key.startsWith('set') || key.startsWith('dismiss')) {
          return vi.fn();
        }
        if (/Nonce|Tick/.test(key)) return 0;
        if (/^(thinking|streaming|sessionRoundProcessing)/.test(key)) return null;
        return {};
      },
    }),
}));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const { act, default: TestRenderer } = await import('react-test-renderer');
const ChatScreen = (await import('./ChatScreen')).default;
process.env.NODE_ENV = originalNodeEnv;

const list = {
  scrollToEnd: vi.fn(),
  scrollToIndex: vi.fn(),
  scrollToOffset: vi.fn(),
};
const msg = (id: string, session: string) => ({
  id,
  session_id: session,
  role: 'assistant',
  content: id,
});

describe('ChatScreen push scroll in Channels', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('scrolls a newly opened channel to its end after a push scroll in another one', async () => {
    vi.useFakeTimers();
    const app = appState as any;
    app.activeSessionId = 'hub-1';
    app.messages = [msg('a', 'hub-1'), msg('p', 'hub-1')];
    let renderer!: ReturnType<typeof TestRenderer.create>;
    const view = (props: Record<string, unknown>) =>
      React.createElement(ChatScreen as any, {
        embedded: true,
        simple: true,
        channels: true,
        ...props,
      });
    await act(async () => {
      renderer = TestRenderer.create(view({ focusMessageId: 'p', focusRequest: 1 }), {
        createNodeMock: (el: any) => (el.type === 'FlatList' ? list : null),
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));

    // Held: a same-count update in the pushed channel does not scroll away.
    list.scrollToEnd.mockClear();
    app.messages = [msg('a', 'hub-1'), { ...msg('p', 'hub-1'), metadata: '{}' }];
    await act(async () => {
      renderer.update(view({ focusMessageId: 'p', focusRequest: 1 }));
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    const flatList = renderer.root.find((n: any) => n.type === 'FlatList');
    flatList.props.onContentSizeChange();
    expect(list.scrollToEnd).not.toHaveBeenCalled();

    // Switch channels: same number of messages, target cleared.
    app.activeSessionId = 'hub-2';
    app.messages = [msg('x', 'hub-2'), msg('y', 'hub-2')];
    await act(async () => {
      renderer.update(view({ focusMessageId: null, focusRequest: 1 }));
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(list.scrollToEnd).toHaveBeenCalled();
    list.scrollToEnd.mockClear();
    renderer.root.find((n: any) => n.type === 'FlatList').props.onContentSizeChange();
    expect(list.scrollToEnd).toHaveBeenCalled();
    renderer.unmount();
  });

  it('jumps a switched-to session to its end even if the old transcript showed under it first', async () => {
    vi.useFakeTimers();
    const app = appState as any;
    app.activeSessionId = 'hub-a';
    app.messages = [msg('a1', 'hub-a'), msg('a2', 'hub-a')];
    const view = () =>
      React.createElement(ChatScreen as any, { embedded: true, simple: true, channels: true });
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(view(), {
        createNodeMock: (el: any) => (el.type === 'FlatList' ? list : null),
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    const step = async (sessionId: string, messages: any[]) => {
      app.activeSessionId = sessionId;
      app.messages = messages;
      await act(async () => {
        renderer.update(view());
      });
      await act(async () => {
        vi.advanceTimersByTime(400);
      });
    };
    list.scrollToEnd.mockClear();
    // One render with the previous session's rows under the new id, then the
    // cleared transcript, then the new session's newest page.
    await step('hub-b', [msg('a1', 'hub-a'), msg('a2', 'hub-a')]);
    await step('hub-b', []);
    list.scrollToEnd.mockClear();
    await step('hub-b', [msg('b1', 'hub-b'), msg('b2', 'hub-b'), msg('b3', 'hub-b')]);
    expect(list.scrollToEnd).toHaveBeenCalled();
    for (const [arg] of list.scrollToEnd.mock.calls) expect(arg).toEqual({ animated: false });
    // A new message after that animates in.
    list.scrollToEnd.mockClear();
    await step('hub-b', [
      msg('b1', 'hub-b'),
      msg('b2', 'hub-b'),
      msg('b3', 'hub-b'),
      msg('b4', 'hub-b'),
    ]);
    expect(list.scrollToEnd).toHaveBeenCalledWith({ animated: true });
    renderer.unmount();
  });

  it('loads back to a pushed message outside the loaded page, then jumps to it', async () => {
    vi.useFakeTimers();
    const app = appState as any;
    app.activeSessionId = 'hub-p';
    app.messages = [msg('n1', 'hub-p'), msg('n2', 'hub-p')];
    app.olderMessages = { hasMore: true, loading: false };
    const loadMessagesThrough = vi.fn(async () => {
      app.messages = [msg('old', 'hub-p'), msg('target', 'hub-p'), ...app.messages];
      return true;
    });
    app.loadMessagesThrough = loadMessagesThrough;
    list.scrollToIndex.mockClear();
    const view = () =>
      React.createElement(ChatScreen as any, {
        embedded: true,
        simple: true,
        channels: true,
        focusMessageId: 'target',
        focusRequest: 7,
      });
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(view(), {
        createNodeMock: (el: any) => (el.type === 'FlatList' ? list : null),
      });
    });
    expect(loadMessagesThrough).toHaveBeenCalledWith('target');
    await act(async () => {
      renderer.update(view());
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
    expect(loadMessagesThrough).toHaveBeenCalledTimes(1);
    delete app.olderMessages;
    delete app.loadMessagesThrough;
    renderer.unmount();
  });

  it('looks up a pushed message once, without retrying after a failure', async () => {
    const app = appState as any;
    app.activeSessionId = 'hub-r';
    app.messages = [msg('n1', 'hub-r')];
    app.olderMessages = { hasMore: true, loading: false };
    const loadMessagesThrough = vi.fn(async () => 'failed');
    app.loadMessagesThrough = loadMessagesThrough;
    const view = (focusRequest: number) =>
      React.createElement(ChatScreen as any, {
        embedded: true,
        simple: true,
        channels: true,
        focusMessageId: 'gone',
        focusRequest,
      });
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(view(9), {
        createNodeMock: (el: any) => (el.type === 'FlatList' ? list : null),
      });
    });
    // Loading state flips and new messages arrive: still one lookup.
    for (let i = 0; i < 4; i += 1) {
      app.olderMessages = { hasMore: true, loading: i % 2 === 0 };
      app.messages = [...app.messages, msg(`x${i}`, 'hub-r')];
      await act(async () => {
        renderer.update(view(9));
      });
    }
    expect(loadMessagesThrough).toHaveBeenCalledTimes(1);
    // The same message pushed again is a new lookup.
    await act(async () => {
      renderer.update(view(10));
    });
    expect(loadMessagesThrough).toHaveBeenCalledTimes(2);
    delete app.olderMessages;
    delete app.loadMessagesThrough;
    renderer.unmount();
  });

  it('keeps the reading position for older pages and loads them on a scroll to the top', async () => {
    vi.useFakeTimers();
    const app = appState as any;
    const loadOlderMessages = vi.fn();
    app.activeSessionId = 'hub-3';
    app.messages = [msg('a', 'hub-3'), msg('b', 'hub-3')];
    app.olderMessages = { hasMore: true, loading: false };
    app.loadOlderMessages = loadOlderMessages;
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(ChatScreen as any, { embedded: true, simple: true, channels: true }),
        { createNodeMock: (el: any) => (el.type === 'FlatList' ? list : null) },
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    const flatList = renderer.root.find((n: any) => n.type === 'FlatList');
    expect(flatList.props.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 });
    expect(typeof flatList.props.onLayout).toBe('function');
    // No list header: iOS would anchor a prepend to it instead of the message being read.
    expect(flatList.props.ListHeaderComponent).toBeUndefined();
    expect(renderer.root.findAll((n: any) => n.props.testID === 'chat-older-messages')).toEqual([]);
    const at = (y: number) => ({
      nativeEvent: {
        contentOffset: { y },
        contentSize: { height: 3000 },
        layoutMeasurement: { height: 800 },
      },
    });
    await act(async () => {
      flatList.props.onScrollBeginDrag();
      flatList.props.onScroll(at(100));
    });
    expect(loadOlderMessages).toHaveBeenCalled();
    app.olderMessages = { hasMore: true, loading: true };
    await act(async () => {
      renderer.update(
        React.createElement(ChatScreen as any, { embedded: true, simple: true, channels: true }),
      );
    });
    const spinner = renderer.root.find((n: any) => n.props.testID === 'chat-older-messages');
    expect(spinner.props.pointerEvents).toBe('none');
    expect(renderer.root.find((n: any) => n.type === 'FlatList').props.ListHeaderComponent).toBe(
      undefined,
    );
    delete app.olderMessages;
    delete app.loadOlderMessages;
    renderer.unmount();
  });

  it('keeps the pushed message in view when it is updated just before the first scroll', async () => {
    vi.useFakeTimers();
    list.scrollToEnd.mockClear();
    list.scrollToIndex.mockClear();
    const app = appState as any;
    app.activeSessionId = 'hub-1';
    app.messages = [msg('a', 'hub-1'), msg('p', 'hub-1')];
    let renderer!: ReturnType<typeof TestRenderer.create>;
    const view = (props: Record<string, unknown>) =>
      React.createElement(ChatScreen as any, {
        embedded: true,
        simple: true,
        channels: true,
        ...props,
      });
    await act(async () => {
      renderer = TestRenderer.create(view({ focusMessageId: 'p', focusRequest: 1 }), {
        createNodeMock: (el: any) => (el.type === 'FlatList' ? list : null),
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(30);
    });
    // Acting on a proactive item rewrites the pushed message: same count.
    app.messages = [msg('a', 'hub-1'), { ...msg('p', 'hub-1'), metadata: '{"v":2}' }];
    await act(async () => {
      renderer.update(view({ focusMessageId: 'p', focusRequest: 1 }));
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    renderer.root.find((n: any) => n.type === 'FlatList').props.onContentSizeChange();
    expect(list.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
    expect(list.scrollToEnd).not.toHaveBeenCalled();
    renderer.unmount();
  });
});
