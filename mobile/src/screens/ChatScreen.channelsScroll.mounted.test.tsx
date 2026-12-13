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
