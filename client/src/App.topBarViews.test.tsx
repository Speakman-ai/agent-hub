/**
 * App routing for the top bar: Chat | Code | Board | Repository (clicks and Mod+1/2/3/4),
 * the pick-a-session Code page, per-session view memory, and project switches
 * that keep the view.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, act, screen, within } from '@testing-library/react';

const ctl = vi.hoisted(() => ({
  resolveProjects: null as any,
  resolveSessionsByAgent: {} as Record<string, any>,
  topBar: null as any,
  sidebar: null as any,
  shortcuts: null as any,
  native: null as any,
  pulls: null as any,
}));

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
    ctl.sidebar = p;
    return <div data-testid="sidebar" />;
  },
}));

// The bar's props are the navigation contract: read the view, drive the switch.
(vi as any).mock('./components/AppTopBar.jsx', () => ({
  default: function MockAppTopBar(p: any) {
    ctl.topBar = p;
    return (
      <div data-testid="topbar" data-view={p.view ?? ''} data-project={p.activeProjectId ?? ''} />
    );
  },
}));

(vi as any).mock('./components/WikiBrowser.jsx', () => ({
  default: function MockWikiBrowser(p: any) {
    return <div data-testid="wiki" data-project={p.projectId} />;
  },
}));

(vi as any).mock('./components/ProjectMenuPage.jsx', () => ({
  default: function MockProjectMenuPage(p: any) {
    return <div data-testid="project-menu-page" data-project={p.projectId} />;
  },
}));

(vi as any).mock('./components/SessionTerminalPane', () => ({
  default: () => <div data-testid="session-terminal-pane" />,
}));
(vi as any).mock('./components/KanbanBoard.jsx', () => ({
  default: function MockKanbanBoard(p: any) {
    return <div data-testid="kanban" data-project={p.projectId} />;
  },
}));

(vi as any).mock('./components/EpicView.jsx', () => ({
  default: function MockEpicView(p: any) {
    return <div data-testid="epics" data-project={p.projectId} />;
  },
}));

(vi as any).mock('./components/DeploymentsPage.jsx', () => ({
  default: function MockDeploymentsPage(p: any) {
    return (
      <div data-testid="deployments" data-project={p.projectId} data-embedded={!!p.embedded} />
    );
  },
}));
(vi as any).mock('./components/PullRequestsPage.jsx', () => ({
  default: function MockPullRequestsPage(p: any) {
    ctl.pulls = p;
    return <div data-testid="pulls" data-project={p.projectId} data-pr={p.initialPrNumber ?? ''} />;
  },
}));
(vi as any).mock('./components/RepositoryPage.jsx', () => ({
  default: function MockRepositoryPage(p: any) {
    return <div data-testid="repository" data-project={p.projectId} />;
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
    ctl.shortcuts = handlers;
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

const PROJECT_FIXTURE = [
  {
    id: 'proj-1',
    name: 'Project',
    color: '#3b82f6',
    cwd: '/tmp/w',
    ahw: '/tmp/w',
    agents: [{ id: 'agent-1', name: 'A1', color: '#3b82f6', engine: 'claude-code' }],
  },
  {
    id: 'proj-2',
    name: 'Second',
    color: '#a78bfa',
    cwd: '/tmp/w2',
    ahw: '/tmp/w2',
    agents: [{ id: 'agent-2', name: 'A2', color: '#a78bfa', engine: 'claude-code' }],
  },
  {
    id: 'proj-3',
    name: 'No agents yet',
    color: '#22c55e',
    cwd: '/tmp/w3',
    ahw: '/tmp/w3',
    agents: [{ id: 'agent-3', name: 'Retired', color: '#22c55e', active: false }],
  },
];

import App from './App';
import { readSessionView, sessionViewKey } from './components/codeview/sessionViewStorage';

function mockFetch() {
  (globalThis as any).fetch = vi.fn((url: any) => {
    const u = String(url);
    if (u.includes('/setup/status')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ firstRun: false }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
}

const SESSION = {
  id: 's1',
  agent_id: 'agent-1',
  name: 'Fix login',
  engine: 'claude-code',
  updated_at: '2026-12-01T00:00:00Z',
};

async function boot(sessions: any[] = [], projects: any[] = PROJECT_FIXTURE) {
  render(<App />);
  await waitFor(() => expect(typeof ctl.resolveProjects).toBe('function'), { timeout: 3000 });
  await act(async () => {
    ctl.resolveProjects(projects);
  });
  await waitFor(() => expect(typeof ctl.resolveSessionsByAgent['agent-1']).toBe('function'), {
    timeout: 3000,
  });
  await act(async () => {
    ctl.resolveSessionsByAgent['agent-1'](sessions);
  });
  await waitFor(() => expect(ctl.topBar).not.toBeNull());
}

const bar = () => screen.getByTestId('topbar');
const run = async (fn: () => void) => {
  await act(async () => {
    fn();
  });
};

describe('App — top bar views', () => {
  const origElectron = globalThis.window.electronAPI;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    // The route lives in the URL; a test must not start on the last one's page.
    window.history.replaceState(null, '', '/');
    globalThis.window.electronAPI = undefined;
    mockFetch();
    ctl.resolveProjects = null;
    ctl.resolveSessionsByAgent = {};
    ctl.topBar = null;
    ctl.shortcuts = null;
    ctl.native = null;
  });

  afterEach(() => {
    globalThis.window.electronAPI = origElectron;
  });

  it('opens the pick-a-session page for Code without a session, and Board and Chat by shortcut', async () => {
    await boot([]);
    expect(bar()).toHaveAttribute('data-project', 'proj-1');

    await run(() => ctl.topBar.onViewChange('code'));
    expect(bar()).toHaveAttribute('data-view', 'code');
    expect(screen.getByTestId('code-pick-session')).toBeInTheDocument();

    await run(() => ctl.shortcuts['view-board']());
    expect(bar()).toHaveAttribute('data-view', 'board');
    expect(screen.getByTestId('kanban')).toHaveAttribute('data-project', 'proj-1');

    await run(() => ctl.shortcuts['view-code']());
    expect(screen.getByTestId('code-pick-session')).toBeInTheDocument();
    await run(() => ctl.shortcuts['view-chat']());
    expect(bar()).toHaveAttribute('data-view', 'chat');
    expect(screen.queryByTestId('code-pick-session')).toBeNull();
  });

  it('leaves Hub for Board, Chat and Repository from the switch', async () => {
    await boot([]);
    await run(() => ctl.topBar.onOpenHub());
    expect(ctl.topBar.hubActive).toBe(true);
    await run(() => ctl.topBar.onViewChange('board'));
    expect(ctl.topBar.hubActive).toBe(false);
    expect(screen.getByTestId('kanban')).toHaveAttribute('data-project', 'proj-1');
    await run(() => ctl.topBar.onOpenHub());
    await run(() => ctl.topBar.onViewChange('repo'));
    expect(screen.getByTestId('deployments')).toHaveAttribute('data-project', 'proj-1');
    await run(() => ctl.topBar.onOpenHub());
    await run(() => ctl.topBar.onViewChange('chat'));
    expect(ctl.topBar.hubActive).toBe(false);
    expect(bar()).toHaveAttribute('data-view', 'chat');
  });

  it('keeps Board when switching projects, then opens the other project page from the sidebar', async () => {
    await boot([]);
    await run(() => ctl.topBar.onViewChange('board'));
    await run(() => ctl.topBar.onSelectProject('proj-2'));
    expect(bar()).toHaveAttribute('data-project', 'proj-2');
    expect(bar()).toHaveAttribute('data-view', 'board');
    expect(screen.getByTestId('kanban')).toHaveAttribute('data-project', 'proj-2');

    const wiki = ctl.sidebar.projectPages.groups
      .flatMap((g: any) => g.entries)
      .find((e: any) => e.key === 'wiki');
    expect(
      ctl.sidebar.projectPages.groups.flatMap((g: any) => g.entries).map((e: any) => e.key),
    ).not.toContain('board');
    await run(() => ctl.sidebar.projectPages.onOpen(wiki));
    expect(bar()).toHaveAttribute('data-view', '');
    expect(screen.getByTestId('wiki')).toHaveAttribute('data-project', 'proj-2');
    expect(ctl.sidebar.projectPages.isActive(wiki)).toBe(true);
    expect(bar()).toHaveAttribute('data-project', 'proj-2');
  });

  it('opens Repository from the switch and Mod+4, keeps it across projects, and drops the Git pages from the sidebar', async () => {
    await boot([]);
    await run(() => ctl.topBar.onViewChange('repo'));
    // No hosted repo or GitHub repo: Deployments is the only tab.
    expect(bar()).toHaveAttribute('data-view', 'repo');
    expect(screen.getByTestId('deployments')).toHaveAttribute('data-project', 'proj-1');
    expect(screen.getByTestId('deployments')).toHaveAttribute('data-embedded', 'true');
    expect(screen.getByTestId('repo-tab-deployments')).toHaveAttribute('aria-current', 'page');
    const sidebarKeys = () =>
      ctl.sidebar.projectPages.groups.flatMap((g: any) => g.entries).map((e: any) => e.key);
    expect(ctl.sidebar.projectPages.groups.map((g: any) => g.key)).not.toContain('git');
    expect(sidebarKeys()).not.toContain('deployments');
    expect(sidebarKeys()).toContain('epics');

    await run(() => ctl.topBar.onSelectProject('proj-2'));
    expect(bar()).toHaveAttribute('data-view', 'repo');
    expect(screen.getByTestId('deployments')).toHaveAttribute('data-project', 'proj-2');

    await run(() => ctl.shortcuts['view-board']());
    expect(bar()).toHaveAttribute('data-view', 'board');
    await run(() => ctl.shortcuts['view-repo']());
    expect(bar()).toHaveAttribute('data-view', 'repo');
    expect(screen.getByTestId('deployments')).toHaveAttribute('data-project', 'proj-2');
  });

  it("opens the other project's pull request list, not the PR open in the first", async () => {
    await boot(
      [],
      PROJECT_FIXTURE.map((p) => ({ ...p, githubRepo: `o/${p.id}` })),
    );
    await run(() => ctl.topBar.onViewChange('repo'));
    expect(screen.getByTestId('pulls')).toHaveAttribute('data-project', 'proj-1');
    await run(() => ctl.pulls.onPrNumberChange(12));
    expect(screen.getByTestId('pulls')).toHaveAttribute('data-pr', '12');

    await run(() => ctl.topBar.onSelectProject('proj-2'));
    expect(bar()).toHaveAttribute('data-view', 'repo');
    expect(screen.getByTestId('pulls')).toHaveAttribute('data-project', 'proj-2');
    expect(screen.getByTestId('pulls')).toHaveAttribute('data-pr', '');
  });

  it('opens Epics from the sidebar, with no view marked in the bar', async () => {
    await boot([]);
    const epics = ctl.sidebar.projectPages.groups
      .flatMap((g: any) => g.entries)
      .find((e: any) => e.key === 'epics');
    await run(() => ctl.sidebar.projectPages.onOpen(epics));
    expect(screen.getByTestId('epics')).toHaveAttribute('data-project', 'proj-1');
    expect(bar()).toHaveAttribute('data-view', '');
    expect(ctl.sidebar.projectPages.isActive(epics)).toBe(true);
  });

  it('acts on the selected session and remembers its last view', async () => {
    await boot([SESSION]);
    await run(() => ctl.topBar.onSelectSession(SESSION));
    await waitFor(() => expect(ctl.topBar.activeSessionId).toBe('s1'));
    // Keyed by the Hub the page talks to (the mocked API base).
    const key = sessionViewKey('http://localhost:3051', 'proj-1', 's1');

    await run(() => ctl.topBar.onViewChange('board'));
    expect(bar()).toHaveAttribute('data-view', 'board');
    expect(readSessionView(key)).toBe('board');

    await run(() => ctl.topBar.onViewChange('code'));
    expect(bar()).toHaveAttribute('data-view', 'code');
    expect(readSessionView(key)).toBe('code');
    expect(screen.queryByTestId('code-pick-session')).toBeNull();

    await run(() => ctl.shortcuts['view-chat']());
    expect(bar()).toHaveAttribute('data-view', 'chat');
    expect(readSessionView(key)).toBe('chat');
  });

  it("shows a session's Code beside its chat, with the terminal under the code", async () => {
    await boot([SESSION]);
    await run(() => ctl.topBar.onSelectSession(SESSION));
    await waitFor(() => expect(ctl.topBar.activeSessionId).toBe('s1'));
    expect(screen.getByTestId('session-chat-column')).not.toHaveClass('hidden');
    expect(screen.getByTestId('session-composer-controls')).toBeInTheDocument();

    await run(() => ctl.topBar.onViewChange('code'));
    const changes = await screen.findByTestId('web-code-view');
    // Not the wide-screen side pane: no lg-only visibility.
    expect(changes.className).not.toContain('hidden');
    const main = screen.getByTestId('code-view-main');
    expect(main).toContainElement(changes);
    expect(within(main).getByTestId('code-view-terminal')).toBeInTheDocument();
    // The chat stays on screen to the right of the code, without the actions row.
    const chat = screen.getByTestId('session-chat-column');
    expect(chat).toHaveClass('lg:flex');
    expect(main.compareDocumentPosition(chat) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId('session-composer-controls')).toBeNull();

    await run(() => screen.getByRole('button', { name: 'Back to chat' }).click());
    expect(bar()).toHaveAttribute('data-view', 'chat');
    expect(screen.queryByTestId('web-code-view')).toBeNull();
    expect(screen.getByTestId('session-chat-column')).not.toHaveClass('hidden');
  });

  it("switches from a session's Code view to the other project's Code picker", async () => {
    await boot([SESSION]);
    await run(() => ctl.topBar.onSelectSession(SESSION));
    await waitFor(() => expect(ctl.topBar.activeSessionId).toBe('s1'));
    await run(() => ctl.topBar.onViewChange('code'));
    expect(bar()).toHaveAttribute('data-view', 'code');

    await run(() => ctl.topBar.onSelectProject('proj-2'));
    expect(bar()).toHaveAttribute('data-project', 'proj-2');
    expect(bar()).toHaveAttribute('data-view', 'code');
    expect(screen.getByTestId('code-pick-session')).toBeInTheDocument();
  });

  it('keeps a project with no active agent selected instead of falling back', async () => {
    await boot([SESSION]);
    await run(() => ctl.topBar.onSelectSession(SESSION));
    await waitFor(() => expect(ctl.topBar.activeSessionId).toBe('s1'));

    await run(() => ctl.topBar.onSelectProject('proj-3'));
    expect(bar()).toHaveAttribute('data-project', 'proj-3');
    expect(screen.getByTestId('project-menu-page')).toHaveAttribute('data-project', 'proj-3');
    // Neither proj-1's session nor its pages leak into proj-3.
    expect(ctl.topBar.activeSessionId).toBeNull();
    const wiki = ctl.sidebar.projectPages.groups
      .flatMap((g: any) => g.entries)
      .find((e: any) => e.key === 'wiki');
    await run(() => ctl.sidebar.projectPages.onOpen(wiki));
    expect(screen.getByTestId('wiki')).toHaveAttribute('data-project', 'proj-3');
    expect(bar()).toHaveAttribute('data-project', 'proj-3');

    // Chat for it lands on the same project-scoped page, not proj-1's chat.
    await run(() => ctl.topBar.onViewChange('chat'));
    expect(bar()).toHaveAttribute('data-project', 'proj-3');
    expect(screen.getByTestId('project-menu-page')).toHaveAttribute('data-project', 'proj-3');
  });

  it('loads the Code picker project sessions on a cold load straight onto its route', async () => {
    window.history.replaceState(null, '', '/#/code%3Aproj-2');
    try {
      await boot([SESSION]);
      expect(bar()).toHaveAttribute('data-project', 'proj-2');
      expect(screen.getByTestId('code-pick-session')).toBeInTheDocument();
      // proj-1's agent is the restored one; proj-2's sessions load once projects arrive.
      await waitFor(() => expect(typeof ctl.resolveSessionsByAgent['agent-2']).toBe('function'));
      await act(async () => {
        ctl.resolveSessionsByAgent['agent-2']([
          { id: 's2', agent_id: 'agent-2', name: 'Second project work' },
        ]);
      });
      expect(await screen.findByTestId('session-pick-s2')).toBeInTheDocument();
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });

  // The desktop app prevents Cmd/Ctrl+1/2/3 from reaching the page and sends
  // them over onSessionViewRequest instead.
  it('routes the desktop view keys like the bar with no session and from a More page', async () => {
    globalThis.window.electronAPI = {
      onSessionViewRequest: (cb: any) => {
        ctl.native = cb;
        return () => {};
      },
    } as any;
    await boot([]);
    await waitFor(() => expect(typeof ctl.native).toBe('function'));

    await run(() => ctl.native('code'));
    expect(bar()).toHaveAttribute('data-view', 'code');
    expect(screen.getByTestId('code-pick-session')).toBeInTheDocument();

    await run(() => ctl.native('wiki'));
    expect(screen.getByTestId('wiki')).toHaveAttribute('data-project', 'proj-1');
    expect(bar()).toHaveAttribute('data-view', '');

    await run(() => ctl.native('board'));
    expect(bar()).toHaveAttribute('data-view', 'board');
    expect(screen.getByTestId('kanban')).toHaveAttribute('data-project', 'proj-1');

    await run(() => ctl.native('repo'));
    expect(bar()).toHaveAttribute('data-view', 'repo');
    expect(screen.getByTestId('deployments')).toHaveAttribute('data-project', 'proj-1');

    // A desktop app built before Repository replaced Epics still sends epics.
    await run(() => ctl.native('epics'));
    expect(screen.getByTestId('epics')).toHaveAttribute('data-project', 'proj-1');

    await run(() => ctl.native('chat'));
    expect(bar()).toHaveAttribute('data-view', 'chat');
  });
});
