/**
 * App integration: the compact Hub panel route (`/panel/<project>/session/<id>`)
 * drops the app sidebar and top bar, puts a Chat / Board / Epic / Wiki tab
 * strip over the normal views, and keeps card links inside the panel.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, waitFor, cleanup, screen, fireEvent } from '@testing-library/react';

const ctl = vi.hoisted(() => ({
  resolveProjects: null as any,
  boardProps: null as any,
  epicProps: null as any,
  wikiProps: null as any,
  session: {
    id: 'sess-1',
    name: 'Panel session',
    engine: 'claude-code',
    agent_id: 'agent-1',
    linked_epic_id: 'epic-9',
  },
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

(vi as any).mock('./components/Sidebar', () => ({
  default: function MockSidebar() {
    return <div data-testid="sidebar" />;
  },
}));

(vi as any).mock('./components/TopBar', () => ({
  default: function MockTopBar() {
    return <div data-testid="topbar" />;
  },
}));

(vi as any).mock('./components/SessionSummarySidebar', () => ({
  default: function MockSessionSummarySidebar() {
    return <div data-testid="session-summary" />;
  },
}));

(vi as any).mock('./components/KanbanBoard', () => ({
  default: function MockKanbanBoard(p: any) {
    ctl.boardProps = p;
    return <div data-testid="kanban-board" />;
  },
}));

(vi as any).mock('./components/EpicView', () => ({
  default: function MockEpicView(p: any) {
    ctl.epicProps = p;
    return <div data-testid="epic-view" />;
  },
}));

(vi as any).mock('./components/WikiBrowser', () => ({
  default: function MockWikiBrowser(p: any) {
    ctl.wikiProps = p;
    return (
      <div data-testid="wiki-browser">
        <a href="/projects/proj-1/board?card=card-7" target="_blank" rel="noreferrer">
          card link
        </a>
      </div>
    );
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
  useKeyboardShortcuts: () => {},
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
      getSessions: vi.fn(() => Promise.resolve([ctl.session])),
      getSession: vi.fn(() => Promise.resolve(ctl.session)),
      getArchivedSessions: vi.fn().mockResolvedValue([]),
      getSkills: vi.fn().mockResolvedValue([]),
      getDesigns: vi.fn().mockResolvedValue([]),
      getMessages: vi.fn().mockResolvedValue([]),
      getSessionHandoffs: vi.fn().mockResolvedValue([]),
      getSessionProgress: vi.fn().mockResolvedValue({ steps: [] }),
      ensureSessionWorkspace: vi.fn().mockResolvedValue({ ok: true, skipped: true } as any),
      getFinalizeStepOutput: vi.fn().mockResolvedValue({ lines: [] }),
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
];

import App from './App';

function mockFetch() {
  (globalThis as any).fetch = vi.fn((url: any) => {
    const u = String(url);
    if (u.includes('/setup/status')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ firstRun: false }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
}

async function bootApp() {
  render(<App />);
  await waitFor(() => expect(typeof ctl.resolveProjects).toBe('function'), { timeout: 3000 });
  await act(async () => {
    ctl.resolveProjects(PROJECT_FIXTURE);
  });
}

async function clickTab(tab: string) {
  await act(async () => {
    fireEvent.click(screen.getByTestId(`hub-panel-tab-${tab}`));
  });
}

describe('App: compact Hub panel route', () => {
  const origElectron = globalThis.window.electronAPI;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    globalThis.window.electronAPI = undefined;
    mockFetch();
    ctl.resolveProjects = null;
    ctl.boardProps = null;
    ctl.epicProps = null;
    ctl.wikiProps = null;
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
    globalThis.window.electronAPI = origElectron;
  });

  it('renders the session panel without the app sidebar or top bar', async () => {
    window.history.replaceState(null, '', '/panel/proj-1/session/sess-1');
    await bootApp();

    await waitFor(() =>
      expect(screen.getByTestId('hub-panel-session-name').textContent).toBe('Panel session'),
    );
    expect(screen.getByTestId('hub-panel-tab-chat').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('sidebar')).toBeNull();
    expect(screen.queryByTestId('topbar')).toBeNull();
    expect(screen.queryByTestId('session-summary')).toBeNull();
    expect(window.location.pathname).toBe('/panel/proj-1/session/sess-1');
  });

  it('switches tabs between the board, the linked epic and the wiki', async () => {
    window.history.replaceState(null, '', '/panel/proj-1/session/sess-1');
    await bootApp();
    await waitFor(() =>
      expect(screen.getByTestId('hub-panel-session-name').textContent).toBe('Panel session'),
    );

    await clickTab('board');
    expect(ctl.boardProps.projectId).toBe('proj-1');
    expect(window.location.pathname).toBe('/panel/proj-1/session/sess-1/board');

    await clickTab('epic');
    expect(ctl.epicProps.projectId).toBe('proj-1');
    expect(ctl.epicProps.epicId).toBe('epic-9');
    expect(window.location.pathname).toBe('/panel/proj-1/session/sess-1/epic');

    await clickTab('wiki');
    expect(ctl.wikiProps.projectId).toBe('proj-1');

    await clickTab('chat');
    expect(screen.queryByTestId('wiki-browser')).toBeNull();
    expect(screen.queryByTestId('sidebar')).toBeNull();
    expect(window.location.pathname).toBe('/panel/proj-1/session/sess-1');
  });

  it('opens the Epic tab from the URL once the session names its epic', async () => {
    window.history.replaceState(null, '', '/panel/proj-1/session/sess-1/epic');
    await bootApp();
    await waitFor(() => expect(ctl.epicProps?.epicId).toBe('epic-9'));
    expect(screen.getByTestId('hub-panel-tab-epic').getAttribute('aria-selected')).toBe('true');
  });

  it('opens the Finalize step log the editor asked for over the chat', async () => {
    window.history.replaceState(null, '', '/panel/proj-1/session/sess-1?log=run-1:3&logName=lint');
    await bootApp();
    const modal = await screen.findByTestId('finalize-step-log-modal');
    expect(modal.textContent).toContain('lint logs');
    const { api } = await import('./utils/api.js');
    await waitFor(() =>
      expect(api.getFinalizeStepOutput).toHaveBeenCalledWith(
        'proj-1',
        'run-1',
        3,
        expect.anything(),
      ),
    );
    expect(screen.getByTestId('hub-panel-tab-chat').getAttribute('aria-selected')).toBe('true');
    // The URL drops the log so a reload does not open it again.
    await waitFor(() => expect(window.location.search).toBe(''));
    await act(async () => {
      fireEvent.click(modal);
    });
    expect(screen.queryByTestId('finalize-step-log-modal')).toBeNull();
  });

  it('keeps a card link inside the panel', async () => {
    window.history.replaceState(null, '', '/panel/proj-1/session/sess-1/wiki');
    await bootApp();
    const link = await screen.findByText('card link');
    let notPrevented = true;
    await act(async () => {
      notPrevented = fireEvent.click(link);
    });
    expect(notPrevented).toBe(false);
    expect(ctl.boardProps.projectId).toBe('proj-1');
    expect(ctl.boardProps.focusCardId).toBe('card-7');
    expect(screen.getByTestId('hub-panel-tab-board').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('sidebar')).toBeNull();
  });

  it('says so when the session cannot be opened', async () => {
    const saved = ctl.session;
    (ctl as any).session = null;
    try {
      window.history.replaceState(null, '', '/panel/proj-1/session/gone');
      await bootApp();
      await waitFor(() =>
        expect(screen.getByTestId('hub-panel-session-missing').textContent).toMatch(
          /could not be opened/,
        ),
      );
    } finally {
      ctl.session = saved;
    }
  });

  it('leaves the normal app layout alone', async () => {
    window.history.replaceState(null, '', '/');
    await bootApp();
    await waitFor(() => expect(screen.getByTestId('sidebar')).toBeTruthy());
    expect(screen.queryByTestId('hub-panel')).toBeNull();
  });
});
