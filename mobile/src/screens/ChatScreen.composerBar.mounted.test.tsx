/**
 * The composer chip row (Sessions and the panel chips) sits in the same column
 * as the transcript. With the keyboard open and a long transcript, the row must
 * keep its height: only the transcript gives up space.
 */
import { describe, expect, it, vi } from 'vitest';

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

const flatten = (style: any): Record<string, unknown> =>
  Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : (style ?? {});

describe('ChatScreen composer chip row', () => {
  it('never shrinks the Sessions row in the Server Agent chat', async () => {
    const app = appState as any;
    app.activeSessionId = 's1';
    app.sessions = [{ ...session, session_mode: 'hub' }];
    app.messages = Array.from({ length: 40 }, (_, i) => ({
      id: `m${i}`,
      session_id: 's1',
      role: 'assistant',
      content: `m${i}`,
    }));
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(ChatScreen as any, { embedded: true, simple: true, channels: true }),
        { createNodeMock: () => ({ scrollToEnd() {}, scrollToIndex() {}, scrollToOffset() {} }) },
      );
    });
    const bar = renderer.root.find((n: any) => n.props.testID === 'composer-panels-bar');
    expect(bar.findAll((n: any) => n.props.testID === 'open-spawned-sessions').length).toBe(1);
    // ScrollView's own default is flexShrink: 1, which let Yoga clip this row.
    expect(flatten(bar.props.style)).toMatchObject({ flexGrow: 0, flexShrink: 0 });
    renderer.unmount();
  });
});
