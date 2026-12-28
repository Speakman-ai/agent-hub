/**
 * "Set up QA" in the chat, with the real provider: the setup session opens even
 * when the agent's session list starts with a pinned one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadChatScreen } from './chatScreenTestHarness';

const offer: { onOpenSession?: (session: { sessionId: string; agentId: string }) => void } = {};
const { React, act, TestRenderer, ChatScreen, app } = await loadChatScreen({
  components: {
    QaSetupOffer: {
      default: (props: typeof offer) => {
        offer.onOpenSession = props.onOpenSession;
        return null;
      },
    },
  },
});

const lists: Record<string, { id: string; agent_id: string; pinned?: number }[]> = {
  dev: [
    { id: 'pinned', agent_id: 'dev', pinned: 1 },
    { id: 'setup', agent_id: 'dev' },
  ],
  docs: [{ id: 'docs-1', agent_id: 'docs' }],
};
const agents = [
  { id: 'docs', name: 'Docs', projectId: 'p1' },
  { id: 'dev', name: 'Dev', projectId: 'p1' },
];
const api: Record<string, unknown> = {
  getAgents: async () => agents,
  getProjects: async () => [{ id: 'p1', name: 'Shop' }],
  getSessions: async (agentId: string) => lists[agentId],
  getSession: async (id: string) =>
    Object.values(lists)
      .flat()
      .find((s) => s.id === id),
  getArchivedSessions: async () => [],
  getMessages: async () => [],
};

vi.resetModules();
vi.doUnmock('../context/AppContext');
vi.doMock('../utils/api', () => ({
  api: new Proxy(api, {
    get: (target, key: string) =>
      key === 'then' ? undefined : (target[key] ?? (async () => null)),
  }),
}));
vi.doMock('../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ send: vi.fn(), connected: true, reconnecting: false, reconnect: vi.fn() }),
}));
vi.doMock('../utils/config', () => ({
  loadConnectionConfig: async () => ({}),
  getApiBaseUrl: () => 'http://127.0.0.1/api',
  getServerBaseUrl: () => 'http://127.0.0.1',
  getAuthHeaders: () => ({}),
  saveConnectionConfig: vi.fn(),
}));
vi.doMock('../utils/orgs', () => ({
  loadOrgs: vi.fn(),
  migrateFromLegacy: vi.fn(),
  getOrgs: () => ({ orgs: [] }),
  getActiveOrg: () => null,
}));
vi.doMock('../utils/auth', () => ({
  loadAuthToken: vi.fn(),
  isAuthenticated: () => true,
  getAuthStatus: async () => ({}),
  getAuthRecord: () => null,
  needsEmailUpdate: () => false,
  onDeadSession: () => () => {},
}));
vi.doMock('../utils/setupState', () => ({
  loadSetupDismissed: async () => true,
  saveSetupDismissed: vi.fn(),
  shouldShowWizard: () => false,
  shouldGateLoginAfterSetup: () => false,
  shouldGateAuthFromStatus: () => false,
}));
vi.doMock('../utils/push', () => ({
  registerForPushNotifications: vi.fn(),
  presentLocalNotification: vi.fn(),
}));
vi.doMock('../utils/uploadAttachments', () => ({ uploadAttachments: vi.fn() }));
// The provider must share the React the screen was loaded with.
vi.doMock('react', () => ({ ...React, default: React }));
const { AppProvider, useApp } = await import('../context/AppContext');

let tree: import('react-test-renderer').ReactTestRenderer;
let live: any;
function Chat() {
  live = useApp();
  Object.assign(app, live);
  return React.createElement(ChatScreen, {});
}
const active = () => [live.activeAgentId, live.activeSessionId];
const openSetup = () =>
  act(async () => offer.onOpenSession?.({ sessionId: 'setup', agentId: 'dev' }));

beforeEach(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}')),
  );
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(AppProvider, null, React.createElement(Chat, null)),
    );
  });
  expect(active()).toEqual(['docs', 'docs-1']);
});
afterEach(() => {
  act(() => tree.unmount());
  vi.unstubAllGlobals();
});

describe('Set up QA from the chat', () => {
  it('opens the setup session from another agent, past a pinned one', async () => {
    await openSetup();
    expect(active()).toEqual(['dev', 'setup']);
  });

  it('opens it from the same agent, and does not reopen it on the next agent', async () => {
    await act(async () => live.setActiveAgentId('dev'));
    expect(active()).toEqual(['dev', 'pinned']);
    await openSetup();
    expect(active()).toEqual(['dev', 'setup']);
    await act(async () => live.setActiveAgentId('docs'));
    expect(active()).toEqual(['docs', 'docs-1']);
  });
});

describe('a tapped notification', () => {
  it.each([
    [{ page: 'finalize_settings' }, 'Runners', { projectId: 'p1' }],
    [
      { planId: 'pl', runId: 'r' },
      'Qa',
      { projectId: 'p1', link: { planId: 'pl', runId: 'r', caseId: null } },
    ],
  ])('about QA opens its screen: %j', (data, screen, params) => {
    const navigate = vi.fn();
    live.registerNavigator(navigate);
    act(() => {
      live.openInboxNotification({
        ...{ id: 'n1', category: 'qa_attention', projectId: 'p1', route: null, readAt: 'x' },
        ...{ title: '', body: '', data },
      });
    });
    expect(navigate).toHaveBeenCalledWith(screen, params);
  });
});
