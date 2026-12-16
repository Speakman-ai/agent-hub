/**
 * The Server Agent's ChatScreen mode, shared by Channels and the Full Hub
 * Server Agent screen: Actions menu, inline forward cards, normal composer.
 */
import { describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({ input: [] as any[], inline: [] as any[], dock: [] as any[] }));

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
vi.mock('../components/MessageInput', () => ({
  default: (props: any) => {
    seen.input.push(props);
    return null;
  },
}));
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
vi.mock('../components/SessionBranchControl', () => ({ default: () => null }));
vi.mock('../components/SpawnedSessionsSheet', () => ({ default: () => null }));
vi.mock('../components/SessionDesignFilesPanel', () => ({ default: () => null }));
vi.mock('../components/SessionArtifactsPanel', async () => {
  const React = await import('react');
  return {
    default: () => React.createElement('View', { testID: 'artifacts-panel-mock' }),
  };
});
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
  SessionForwardDockContext: {
    Provider: ({ value, children }: any) => {
      seen.dock.push(value);
      return children ?? null;
    },
  },
  SessionForwardChatProjectContext: { Provider: ({ children }: any) => children ?? null },
  SessionForwardInlineContext: {
    Provider: ({ value, children }: any) => {
      seen.inline.push(value);
      return children ?? null;
    },
  },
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
const { SERVER_AGENT_CHAT_MODE } = await import('../utils/channelsShell');
process.env.NODE_ENV = originalNodeEnv;

describe('ChatScreen in Server Agent mode', () => {
  it('shows Actions, renders forwards inline and uses the normal composer', async () => {
    const app = appState as any;
    app.sessions = [{ ...session, session_mode: 'hub' }];
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(ChatScreen as any, { ...SERVER_AGENT_CHAT_MODE }),
        { createNodeMock: () => ({ scrollToEnd() {}, scrollToIndex() {}, scrollToOffset() {} }) },
      );
    });
    expect(
      renderer.root.findAll((n: any) => n.props.testID === 'toggle-mobile-actions').length,
    ).toBe(1);
    expect(seen.inline.at(-1)).toBe(true);
    expect(seen.dock.at(-1)).toBe(false);
    expect(seen.input.at(-1)?.consultMode).toBe(false);
    renderer.unmount();
  });
  it('renders no Actions button or sheet in Channels', async () => {
    const app = appState as any;
    app.sessions = [{ ...session, session_mode: 'hub' }];
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(ChatScreen as any, { ...SERVER_AGENT_CHAT_MODE, actionsMenu: false }),
        { createNodeMock: () => ({ scrollToEnd() {}, scrollToIndex() {}, scrollToOffset() {} }) },
      );
    });
    expect(
      renderer.root.findAll((n: any) => n.props.testID === 'toggle-mobile-actions'),
    ).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Actions');
    expect(seen.input.at(-1)?.consultMode).toBe(false);
    renderer.unmount();
  });
  it('opens a presented artifact in Channels without an Actions button', async () => {
    const app = appState as any;
    app.sessions = [{ ...session, session_mode: 'hub' }];
    app.presentedArtifactBySession = { s1: { id: 'art-1', filename: 'report.pdf' } };
    let renderer!: ReturnType<typeof TestRenderer.create>;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(ChatScreen as any, { ...SERVER_AGENT_CHAT_MODE, actionsMenu: false }),
          {
            createNodeMock: () => ({ scrollToEnd() {}, scrollToIndex() {}, scrollToOffset() {} }),
          },
        );
      });
      expect(
        renderer.root.findAll((n: any) => n.props.testID === 'artifacts-panel-mock').length,
      ).toBeGreaterThan(0);
    } finally {
      delete app.presentedArtifactBySession;
      renderer?.unmount();
    }
  });
  it('renders no Clear chat button on the Server Agent chat', async () => {
    const app = appState as any;
    app.sessions = [{ ...session, session_mode: 'hub' }];
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(
        // A stale caller still passing the old prop must not bring the button back.
        React.createElement(ChatScreen as any, { ...SERVER_AGENT_CHAT_MODE, onClearChat: vi.fn() }),
        { createNodeMock: () => ({ scrollToEnd() {}, scrollToIndex() {}, scrollToOffset() {} }) },
      );
    });
    expect(renderer.root.findAll((n: any) => n.props.testID === 'hub-clear-chat')).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('Clear chat');
    renderer.unmount();
  });
});
