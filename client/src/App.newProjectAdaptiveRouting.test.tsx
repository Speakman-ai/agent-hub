/**
 * App integration: New project, chosen from the top bar's Add project dialog,
 * must route to the adaptive (prompt-first) wizard, not the legacy
 * folder-picker wizard.
 *
 * This test mocks the top bar, the dialog, Sidebar and NewProjectAdaptiveFlow
 * so it can drive the choice through App's callbacks, and assert that the flow
 * unmounts when `onClose` fires.
 */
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

// Surface the current view via a data attribute so assertions stay
// deterministic.
(vi as any).mock('./components/Sidebar.jsx', () => ({
  default: function MockSidebar(p: any) {
    return (
      <div
        data-testid="sidebar-mock"
        data-current-view={p.currentView || ''}
        data-active-session-id={p.activeSessionId || ''}
        data-active-agent-id={p.activeAgentId || ''}
      />
    );
  },
}));

// The top bar's Add project opens the dialog; the dialog mock picks New
// project the way its button does.
(vi as any).mock('./components/AppTopBar.jsx', () => ({
  default: function MockAppTopBar(p: any) {
    if (typeof globalThis !== 'undefined' && p.onAddProject) {
      (globalThis as any).__ahNewProjectCTA = p.onAddProject;
    }
    return <div data-testid="topbar-mock" />;
  },
}));
(vi as any).mock('./components/AddProjectDialog.jsx', async (importOriginal: any) => {
  const React = await import('react');
  const actual = await importOriginal();
  return {
    ...actual,
    default: function MockAddProjectDialog(p: any) {
      React.useEffect(() => {
        p.onNewProject?.();
        p.onClose?.();
      }, []);
      return null;
    },
  };
});

// Intercept NewProjectAdaptiveFlow so we can (a) assert it mounts when
// the adaptive view is active, (b) trigger `onClose` to verify the
// unmount path, and (c) trigger `onProjectCreated` to verify action routing.
(vi as any).mock('./components/NewProjectAdaptiveFlow.jsx', () => ({
  default: function MockAdaptiveFlow(p: any) {
    if (typeof globalThis !== 'undefined') {
      (globalThis as any).__ahAdaptiveOnClose = p.onClose;
      (globalThis as any).__ahAdaptiveOnProjectCreated = p.onProjectCreated;
    }
    return <div data-testid="adaptive-flow-mock" />;
  },
}));

(vi as any).mock('./components/KanbanBoard.jsx', () => ({
  default: function MockKanbanBoard() {
    return <div data-testid="kanban-board-mock" />;
  },
}));

(vi as any).mock('./components/CustomerSupportPage.jsx', () => ({
  default: function MockCustomerSupportPage(p: any) {
    return <div data-testid="support-page-mock" data-project-id={p.projectId || ''} />;
  },
}));

(vi as any).mock('./components/OpenProjectWizard.jsx', () => ({
  default: function MockLegacyWizard() {
    return <div data-testid="legacy-wizard-mock" />;
  },
  NEW_PROJECT_WIZARD_DRAFT_KEY: 'agentHub:v1:newProjectWizardDraft',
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
  const empty = { engineDefaultModels: { 'claude-code': 'claude-opus-4-8' } };
  return {
    ...mod,
    api: {
      ...mod.api,
      getModelConfig: vi.fn().mockResolvedValue(empty),
      getProjects: vi.fn().mockResolvedValue([]),
      // The first-build session is owned by the caller, so it shows up in the
      // agent's session list once focusAgentSession switches to that agent.
      getSessions: vi.fn(async (agentId: string) =>
        agentId === 'proj-3-dev'
          ? [{ id: 'sess-build-1', agent_id: 'proj-3-dev', engine: 'claude-code' }]
          : [],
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

import App from './App';

describe('App — "+ New Project" CTA routes to adaptive flow', () => {
  const origElectron = globalThis.window?.electronAPI;

  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/');
    localStorage.clear();
    delete (globalThis as any).__ahNewProjectCTA;
    delete (globalThis as any).__ahAdaptiveOnClose;
    delete (globalThis as any).__ahAdaptiveOnProjectCreated;
    if (globalThis.window) globalThis.window.electronAPI = undefined;
    (globalThis as any).fetch = vi.fn((url: any) => {
      const u = String(url);
      if (u.includes('/setup/status')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ firstRun: false }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
  });

  afterEach(() => {
    cleanup();
    if (globalThis.window) globalThis.window.electronAPI = origElectron;
  });

  it('mounts NewProjectAdaptiveFlow when the CTA fires, and unmounts on onClose', async () => {
    render(<App />);

    // Wait for the top bar mock to have received the Add project callback
    await waitFor(
      () => {
        expect(typeof (globalThis as any).__ahNewProjectCTA).toBe('function');
      },
      { timeout: 3000 },
    );

    // Before click: adaptive flow must not be mounted; legacy wizard
    // must also not be mounted.
    expect(screen.queryByTestId('adaptive-flow-mock')).not.toBeInTheDocument();
    expect(screen.queryByTestId('legacy-wizard-mock')).not.toBeInTheDocument();

    // Add project, then New project.
    await act(async () => {
      (globalThis as any).__ahNewProjectCTA();
    });

    // Adaptive flow mounts; legacy wizard stays hidden.
    await waitFor(() => {
      expect(screen.getByTestId('adaptive-flow-mock')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('legacy-wizard-mock')).not.toBeInTheDocument();
    expect(typeof (globalThis as any).__ahAdaptiveOnClose).toBe('function');

    // Fire the flow's onClose — the adaptive mount should come down.
    await act(async () => {
      (globalThis as any).__ahAdaptiveOnClose();
    });

    await waitFor(() => {
      expect(screen.queryByTestId('adaptive-flow-mock')).not.toBeInTheDocument();
    });
  });

  it('routes to kanban view when onProjectCreated fires with action:"task"', async () => {
    render(<App />);

    await waitFor(() => expect(typeof (globalThis as any).__ahNewProjectCTA).toBe('function'), {
      timeout: 3000,
    });

    // Open the adaptive flow
    await act(async () => {
      (globalThis as any).__ahNewProjectCTA();
    });
    await waitFor(() => {
      expect(screen.getByTestId('adaptive-flow-mock')).toBeInTheDocument();
    });

    // Fire onProjectCreated with action:'task'
    await act(async () => {
      (globalThis as any).__ahAdaptiveOnProjectCreated({
        action: 'task',
        projectId: 'proj-2',
      });
    });

    // The adaptive flow should unmount (view is now 'kanban:proj-2')
    await waitFor(() => {
      expect(screen.queryByTestId('adaptive-flow-mock')).not.toBeInTheDocument();
    });
    // Sidebar should reflect the kanban view
    expect(screen.getByTestId('sidebar-mock').dataset.currentView).toBe('kanban:proj-2');
    expect(window.location.hash).toBe('#/kanban%3Aproj-2');
  });

  it('routes to chat when onProjectCreated fires with action:"session"', async () => {
    render(<App />);

    await waitFor(() => expect(typeof (globalThis as any).__ahNewProjectCTA).toBe('function'), {
      timeout: 3000,
    });

    await act(async () => {
      (globalThis as any).__ahNewProjectCTA();
    });
    await waitFor(() => {
      expect(screen.getByTestId('adaptive-flow-mock')).toBeInTheDocument();
    });

    await act(async () => {
      (globalThis as any).__ahAdaptiveOnProjectCreated({
        action: 'session',
        projectId: 'proj-3',
        sessionId: 'sess-build-1',
        agentId: 'proj-3-dev',
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('adaptive-flow-mock')).not.toBeInTheDocument();
    });
    // The view must be chat AND the freshly provisioned session must be the
    // active one — a bare view check is a false positive because the default
    // view is already 'chat'. focusAgentSession must set the session + agent.
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-mock').dataset.activeSessionId).toBe('sess-build-1');
    });
    expect(screen.getByTestId('sidebar-mock').dataset.currentView).toBe('chat');
    expect(screen.getByTestId('sidebar-mock').dataset.activeAgentId).toBe('proj-3-dev');
  });

  it('mounts the URL hash view on cold load instead of falling back to dashboard', async () => {
    window.history.replaceState(null, '', '/#/support/proj-9');

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('sidebar-mock').dataset.currentView).toBe('support');
    });
    expect(screen.getByTestId('support-page-mock').dataset.projectId).toBe('proj-9');
  });

  it('routes to import wizard when onProjectCreated fires with action:"import"', async () => {
    render(<App />);

    await waitFor(() => expect(typeof (globalThis as any).__ahNewProjectCTA).toBe('function'), {
      timeout: 3000,
    });

    await act(async () => {
      (globalThis as any).__ahNewProjectCTA();
    });
    await waitFor(() => {
      expect(screen.getByTestId('adaptive-flow-mock')).toBeInTheDocument();
    });

    await act(async () => {
      (globalThis as any).__ahAdaptiveOnProjectCreated({
        action: 'import',
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('adaptive-flow-mock')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('legacy-wizard-mock')).toBeInTheDocument();
  });
});
