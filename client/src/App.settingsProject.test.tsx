import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor, cleanup, screen } from '@testing-library/react';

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
  default: function MockSidebar(p: any) {
    (globalThis as any).__ahSidebarProps = p;
    return <div data-testid="sidebar-mock" data-current-view={p.currentView || ''} />;
  },
}));

(vi as any).mock('./components/KanbanBoard.jsx', () => ({
  default: function MockKanbanBoard(p: any) {
    (globalThis as any).__ahKanbanBoardProps = p;
    return (
      <div
        data-testid="kanban-board-mock"
        data-project-id={p.projectId || ''}
        data-pending-template-id={p.pendingCreateTemplate?.id || ''}
      />
    );
  },
}));

vi.mock('./components/DeploymentsPage', () => ({
  default: ({ projectId }: { projectId: string }) => (
    <div data-testid="project-page" data-project-id={projectId} />
  ),
}));

vi.mock('./components/SkillsPage', () => ({
  default: ({ initialProjectId }: { initialProjectId: string }) => (
    <div data-testid="project-page" data-project-id={initialProjectId} />
  ),
}));

vi.mock('./components/CustomerSupportPage', () => ({
  default: ({ projectId }: { projectId: string }) => (
    <div data-testid="project-page" data-project-id={projectId} />
  ),
}));

vi.mock('./components/SettingsPage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./components/SettingsPage')>()),
  default: function MockSettingsPage(props: any) {
    (globalThis as any).__ahSettingsProps = props;
    return <div data-testid="settings" data-project-id={props.projectId || ''} />;
  },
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
(vi as any).mock('./hooks/useKeyboardShortcuts.js', () => ({
  useKeyboardShortcuts: ({ handlers }: any) => {
    (globalThis as any).__ahShortcuts = handlers;
  },
}));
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
  const empty = { engineDefaultModels: { 'claude-code': 'claude-opus-4-8' } };
  return {
    ...mod,
    api: {
      ...mod.api,
      getModelConfig: vi.fn().mockResolvedValue(empty),
      getProjects: vi.fn().mockResolvedValue([
        { id: 'local-a', name: 'Local A', agents: [{ id: 'agent-a', name: 'Agent A' }] },
        {
          id: 'linked-b',
          name: 'Linked B',
          agents: [],
          remoteLink: { gateway: true, hubUrl: 'https://hub.example', projectId: 'hub-b' },
        },
      ]),
      getSessions: vi.fn().mockResolvedValue([]),
      getArchivedSessions: vi.fn().mockResolvedValue([]),
      getSkills: vi.fn().mockResolvedValue([]),
      getDesigns: vi.fn().mockResolvedValue([]),
      getMessages: vi.fn().mockResolvedValue([]),
      getSessionHandoffs: vi.fn().mockResolvedValue([]),
      getSessionProgress: vi.fn().mockResolvedValue({ steps: [] }),
      ensureSessionWorkspace: vi.fn().mockResolvedValue({ ok: true, skipped: true } as any),
    },
  };
});

import App from './App';

describe('App Settings project context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/');
    localStorage.clear();
    localStorage.setItem('activeAgentId', 'agent-a');
    vi.stubGlobal(
      'fetch',
      vi.fn((url: unknown) =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(String(url).includes('/setup/status') ? { firstRun: false } : {}),
        }),
      ),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (globalThis as any).__ahSidebarProps;
    delete (globalThis as any).__ahKanbanBoardProps;
    delete (globalThis as any).__ahShortcuts;
    delete (globalThis as any).__ahSettingsProps;
  });

  async function navigate(view: string, projectId?: string) {
    await act(async () => (globalThis as any).__ahSidebarProps.onNavigate(view, projectId));
  }

  it.each(['sidebar', 'shortcut'])(
    'preserves the displayed project entering Settings via %s',
    async (entry) => {
      render(<App initialView="kanban:local-a" />);
      await waitFor(() =>
        expect((globalThis as any).__ahSidebarProps.activeAgentId).toBe('agent-a'),
      );
      await navigate('kanban:linked-b');
      expect(screen.getByTestId('kanban-board-mock')).toHaveAttribute(
        'data-project-id',
        'linked-b',
      );

      if (entry === 'sidebar') await navigate('settings');
      else await act(async () => (globalThis as any).__ahShortcuts['go-to-settings']());
      expect(screen.getByTestId('settings')).toHaveAttribute('data-project-id', 'linked-b');
      // Settings tabs must keep the same context, while chat stays on local A.
      await navigate('settings:projects');
      expect(screen.getByTestId('settings')).toHaveAttribute('data-project-id', 'linked-b');
      expect((globalThis as any).__ahSidebarProps.activeAgentId).toBe('agent-a');

      // Leaving Settings and selecting another project replaces the retained context.
      await navigate('kanban:local-a');
      await navigate('settings');
      expect(screen.getByTestId('settings')).toHaveAttribute('data-project-id', 'local-a');
    },
  );

  it.each([
    ['deployments', 'linked-b'],
    ['skills:linked-b', undefined],
  ])(
    'preserves project B when opening Settings from %s with chat on A',
    async (view, projectId) => {
      render(<App initialView="kanban:local-a" />);
      await waitFor(() => expect((globalThis as any).__ahSidebarProps.projects).toHaveLength(2));
      await navigate(view!, projectId);
      expect(screen.getByTestId('project-page')).toHaveAttribute('data-project-id', 'linked-b');
      await navigate('settings');
      expect(screen.getByTestId('settings')).toHaveAttribute('data-project-id', 'linked-b');
      expect((globalThis as any).__ahSidebarProps.activeAgentId).toBe('agent-a');
      await navigate('settings:projects');
      expect(screen.getByTestId('settings')).toHaveAttribute('data-project-id', 'linked-b');
    },
  );

  it('opens Customer Issues of the project named by a link in Settings', async () => {
    render(<App initialView="settings:projects" />);
    await waitFor(() => expect((globalThis as any).__ahSidebarProps.projects).toHaveLength(2));
    // Another project's page was open before, and must not be shown again.
    await navigate('support', 'local-a');
    await navigate('settings:projects');
    await act(async () => (globalThis as any).__ahSettingsProps.onNavigate('support', 'linked-b'));
    expect(screen.getByTestId('project-page')).toHaveAttribute('data-project-id', 'linked-b');
  });

  it('falls back to the active agent project when Settings is the initial view', async () => {
    render(<App initialView="settings:projects" />);
    await waitFor(() =>
      expect(screen.getByTestId('settings')).toHaveAttribute('data-project-id', 'local-a'),
    );
  });
});
