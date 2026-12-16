import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';

/**
 * Channels (stored and linked as `simple`) shows only the hub assistant: the
 * channel list and the open channel's transcript. Any project session opens
 * in Full Hub.
 */

const ctl: any = { resolveProjects: null, resolveSessionsByAgent: {}, openRef: null, list: null };

// Capture the chip-open handler the Server Agent transcript hands its chips.
(vi as any).mock('./components/HubChatRefs', async (importOriginal: any) => {
  const actual = await importOriginal();
  const Real = actual.HubChatRefOpenContext;
  return {
    ...actual,
    HubChatRefOpenContext: {
      ...Real,
      Provider: ({ value, children }: any) => {
        ctl.openRef = value;
        return <Real.Provider value={value}>{children}</Real.Provider>;
      },
    },
  };
});

(vi as any).mock('./utils/orgs.js', () => ({
  migrateFromLegacy: () => Promise.resolve(),
  fetchOrgs: () => Promise.resolve(),
  getActiveOrg: () => null,
  getOrgs: () => ({ orgs: [] }),
  getActiveOrgApiId: () => 'default',
  switchOrg: () => Promise.resolve(),
  reloadForOrgSwitch: () => {},
}));
(vi as any).mock('./utils/connection.js', () => ({
  getApiBase: () => 'http://localhost:3051',
  getAuthHeaders: () => ({}),
  getServerBase: () => 'http://localhost:3051',
}));
(vi as any).mock('./components/Sidebar.jsx', () => ({
  default: (props: any) => {
    ctl.sidebar = props;
    return <div data-testid="sidebar-mock" />;
  },
}));
(vi as any).mock('./components/channels/ChannelList.jsx', () => ({
  default: (props: any) => {
    ctl.list = props;
    return <div data-testid="channel-list-mock" />;
  },
}));
(vi as any).mock('./components/SessionSummarySidebar.jsx', () => ({
  default: () => <div data-testid="session-summary-mock" />,
}));
(vi as any).mock('./hooks/useWebSocket.js', () => ({
  useWebSocket: () => ({
    send: vi.fn(),
    connected: true,
    reconnecting: false,
    wsRef: { current: null },
  }),
}));
(vi as any).mock('./hooks/useDesktopNotifications.js', () => ({
  useDesktopNotifications: () => ({ notify: vi.fn() }),
}));
(vi as any).mock('./hooks/useKeyboardShortcuts.js', () => ({ useKeyboardShortcuts: () => {} }));
(vi as any).mock('./hooks/useVersionCheck.js', () => ({
  useVersionCheck: () => ({
    updateAvailable: false,
    serverVersion: null,
    clientVersion: '0',
    downloadUrl: '',
    dismiss: vi.fn(),
  }),
}));
(vi as any).mock('./utils/api.js', async (importOriginal: any) => {
  const mod = await importOriginal();
  return {
    ...mod,
    api: {
      ...mod.api,
      getModelConfig: vi
        .fn()
        .mockResolvedValue({ engineDefaultModels: { 'claude-code': 'claude-opus-4-8' } }),
      getProjects: vi.fn(
        () =>
          new Promise((resolve: any) => {
            ctl.resolveProjects = resolve;
          }),
      ),
      getSessions: vi.fn(
        (agentId: any) =>
          new Promise((resolve: any) => {
            ctl.resolveSessionsByAgent[agentId] = resolve;
          }),
      ),
      createSession: vi.fn(
        () =>
          new Promise((resolve: any) => {
            ctl.resolveCreates.push(resolve);
          }),
      ),
      getArchivedSessions: vi.fn().mockResolvedValue([]),
      getSkills: vi.fn().mockResolvedValue([]),
      getDesigns: vi.fn().mockResolvedValue([]),
      getMessages: vi.fn().mockResolvedValue([]),
      getSessionHandoffs: vi.fn().mockResolvedValue([]),
      getSessionProgress: vi.fn().mockResolvedValue({ steps: [] }),
      ensureSessionWorkspace: vi.fn().mockResolvedValue({ ok: true, skipped: true }),
      getMeDashboard: vi.fn().mockResolvedValue({}),
      getHubSession: vi.fn().mockResolvedValue({
        session: { id: 'sess-everything', engine: 'claude-code' },
        agent: { id: '__hub_assistant__', name: 'Hub' },
      }),
      listHubChannels: vi.fn(() => Promise.resolve({ channels: ctl.channels })),
      markHubChannelRead: vi.fn((id: string) =>
        Promise.resolve({ channel: ctl.channels.find((c: any) => c.id === id) }),
      ),
    },
  };
});

import App from './App';
import { api } from './utils/api';

const PROJECTS = [
  {
    id: 'proj-1',
    name: 'Project',
    color: '#3b82f6',
    cwd: '/tmp/w',
    ahw: '/tmp/w',
    agents: [{ id: 'agent-1', name: 'Frontend', color: '#3b82f6', engine: 'claude-code' }],
  },
];

function channel(over: Record<string, unknown>) {
  return {
    focus: null,
    isMain: false,
    createdAt: '2026-12-01T00:00:00Z',
    lastMessageAt: '2026-12-01T00:00:00Z',
    unreadCount: 0,
    needsInput: false,
    needsInputKind: null,
    ...over,
  };
}

const CHANNELS = [
  channel({
    id: 'ch-ideas',
    sessionId: 'sess-ideas',
    name: 'Ideas',
    lastMessageAt: '2026-12-10T00:00:00Z',
  }),
  channel({ id: 'ch-main', sessionId: 'sess-everything', name: 'Everything', isMain: true }),
];

function shellMode(container: HTMLElement) {
  return container.querySelector('[data-shell-mode]')?.getAttribute('data-shell-mode');
}

async function mount(hash: string) {
  window.location.hash = hash;
  const view = render(<App />);
  await waitFor(() => expect(typeof ctl.resolveProjects).toBe('function'), { timeout: 3000 });
  await act(async () => {
    ctl.resolveProjects(PROJECTS);
  });
  return view;
}

describe('App — Channels shell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ctl.resolveProjects = null;
    ctl.resolveSessionsByAgent = {};
    ctl.openRef = null;
    ctl.list = null;
    ctl.sidebar = null;
    ctl.resolveCreates = [];
    ctl.channels = CHANNELS;
    (api.getMessages as any).mockImplementation(() => Promise.resolve([]));
    localStorage.clear();
    (globalThis as any).window.electronAPI = undefined;
    (globalThis as any).fetch = vi.fn((url: any) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(String(url).includes('/setup/status') ? { firstRun: false } : {}),
      }),
    );
  });

  it('opens a shell=simple link as Channels on the assistant pane with Everything first', async () => {
    const { container } = await mount('#/chat?shell=simple');
    expect(shellMode(container)).toBe('simple');
    await waitFor(() => expect(ctl.list?.channels?.length).toBe(2));
    expect(ctl.list.channels.map((c: any) => c.id)).toEqual(['ch-main', 'ch-ideas']);
    expect(ctl.list.activeChannelId).toBe('ch-main');
    expect(window.location.hash).toMatch(/^#\/hub/);
    expect(container.querySelector('[data-testid="channel-header"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Server Agent');
  });

  it('renders no Clear chat button in the Channels assistant', async () => {
    const { container } = await mount('#/hub?shell=simple');
    await waitFor(() => expect(ctl.list?.activeChannelId).toBe('ch-main'));
    await waitFor(() => expect(container.querySelector('textarea')).not.toBeNull());
    expect(container.querySelector('[data-testid="hub-clear-chat"]')).toBeNull();
  });

  it('renders no Actions menu in the Channels assistant', async () => {
    const { container } = await mount('#/hub?shell=simple');
    await waitFor(() => expect(ctl.list?.activeChannelId).toBe('ch-main'));
    await waitFor(() => expect(container.querySelector('textarea')).not.toBeNull());
    expect(container.querySelector('[data-testid="session-actions-menu"]')).toBeNull();
    expect(container.querySelector('[data-testid="session-actions-trigger"]')).toBeNull();
    expect(container.querySelector('[data-testid="toggle-artifacts-pane"]')).toBeNull();
  });

  it('keeps the Actions menu on the Full Hub Server Agent chat', async () => {
    const { container } = await mount('#/hub');
    expect(shellMode(container)).toBe('hub');
    await waitFor(() =>
      expect(container.querySelector('[data-testid="session-actions-menu"]')).not.toBeNull(),
    );
  });

  it('hides relay wake turns and renders proactive findings as bullets with actions', async () => {
    (api.getMessages as any).mockImplementation((sessionId: string) =>
      Promise.resolve(
        sessionId === 'sess-everything'
          ? [
              {
                id: 'm-wake',
                session_id: 'sess-everything',
                role: 'user',
                content: '## Relay update\n\nA project session you relayed has news.',
              },
              {
                id: 'm-proactive',
                session_id: 'sess-everything',
                role: 'assistant',
                content:
                  'Morning. One thing came up that I can take care of:\n\n- **Deploy failed**',
                metadata: JSON.stringify({
                  kind: 'proactive_offers',
                  channelId: 'ch-main',
                  items: [
                    {
                      offerId: 'offer-1',
                      kind: 'deploy_failed',
                      title: 'Deploy failed on staging',
                      reason: 'Exit 1',
                      action: 'Open a fix session',
                      urgency: 'normal',
                      status: 'open',
                      revision: 1,
                      actionSessionId: null,
                    },
                  ],
                }),
              },
            ]
          : [],
      ),
    );
    const { container } = await mount('#/hub?shell=simple');
    await waitFor(() =>
      expect(container.querySelector('[data-testid="proactive-start-offer-1"]')).not.toBeNull(),
    );
    expect(container.textContent).toContain('Deploy failed on staging');
    expect(container.textContent).not.toContain('Relay update');
  });

  it('names stored assistant replies by the Channels name, not the built-in label', async () => {
    (api.getMessages as any).mockImplementation((sessionId: string) =>
      Promise.resolve(
        sessionId === 'sess-everything'
          ? [
              {
                id: 'm-old',
                session_id: 'sess-everything',
                role: 'assistant',
                agent_name: 'Server Agent',
                content: 'Here is the deploy status.',
              },
            ]
          : [],
      ),
    );
    const { container } = await mount('#/hub?shell=simple');
    await waitFor(() => expect(container.textContent).toContain('Here is the deploy status.'));
    expect(container.textContent).not.toContain('Server Agent');
    expect(container.textContent).toContain('Assistant');
  });

  it('opens Channels from the stored shell mode on a launch with no destination', async () => {
    localStorage.setItem('agenthub.shellMode', 'simple');
    const { container } = await mount('');
    expect(shellMode(container)).toBe('simple');
    await waitFor(() => expect(ctl.list).not.toBeNull());
  });

  it('opens an explicit session link in Full Hub despite the stored Channels choice', async () => {
    localStorage.setItem('agenthub.shellMode', 'simple');
    const { container } = await mount('#/chat?agent=agent-1&session=build-9');
    expect(shellMode(container)).toBe('hub');
    expect(ctl.list).toBeNull();
    await waitFor(() => expect(localStorage.getItem('activeSessionId:agent-1')).toBe('build-9'));
    expect(window.location.hash).toMatch(/^#\/chat/);
  });

  it('binds the transcript to the selected channel session and marks it read once loaded', async () => {
    ctl.channels = [CHANNELS[1], { ...CHANNELS[0], unreadCount: 2 }];
    await mount('#/hub?shell=simple');
    await waitFor(() => expect(typeof ctl.list?.onSelect).toBe('function'));
    await act(async () => {
      ctl.list.onSelect('ch-ideas');
    });
    await waitFor(() =>
      expect((api.getMessages as any).mock.calls.some((c: any[]) => c[0] === 'sess-ideas')).toBe(
        true,
      ),
    );
    expect(localStorage.getItem('agenthub.activeChannel')).toBe('ch-ideas');
    await waitFor(() => expect(api.markHubChannelRead).toHaveBeenCalledWith('ch-ideas'));
  });

  it('leaves a channel unread when its transcript fails to load', async () => {
    ctl.channels = [CHANNELS[1], { ...CHANNELS[0], unreadCount: 2 }];
    (api.getMessages as any).mockImplementation((sessionId: string) =>
      sessionId === 'sess-ideas' ? Promise.reject(new Error('offline')) : Promise.resolve([]),
    );
    await mount('#/hub?shell=simple');
    await waitFor(() => expect(typeof ctl.list?.onSelect).toBe('function'));
    await act(async () => {
      ctl.list.onSelect('ch-ideas');
    });
    await waitFor(() =>
      expect((api.getMessages as any).mock.calls.some((c: any[]) => c[0] === 'sess-ideas')).toBe(
        true,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(api.markHubChannelRead).not.toHaveBeenCalledWith('ch-ideas');
  });

  it('opens a relay result session link in Full Hub', async () => {
    const { container } = await mount('#/hub?shell=simple');
    await waitFor(() => expect(typeof ctl.openRef).toBe('function'), { timeout: 3000 });
    await act(async () => {
      ctl.openRef({
        kind: 'session',
        targetId: 'build-9',
        agentId: 'agent-1',
        visible: true,
      });
    });
    await waitFor(() => expect(shellMode(container)).toBe('hub'));
    await waitFor(() => expect(window.location.hash).toMatch(/^#\/chat/));
  });

  it('leaves Channels for Full Hub from the list', async () => {
    const { container } = await mount('#/hub?shell=simple');
    await waitFor(() => expect(typeof ctl.list?.onOpenFullHub).toBe('function'));
    await act(async () => {
      ctl.list.onOpenFullHub();
    });
    await waitFor(() => expect(shellMode(container)).toBe('hub'));
    expect(localStorage.getItem('agenthub.shellMode')).toBe('hub');
  });
});
