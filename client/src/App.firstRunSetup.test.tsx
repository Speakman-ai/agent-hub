/**
 * App integration: first-run setup wizard gating.
 *
 * Verifies that the SetupWizard is shown on a truly fresh install — even
 * when the host already has Claude/Cursor/Codex authenticated and the
 * server auto-seeded a `default` org — because the authoritative signal
 * is whether an Agent Hub Owner record exists.
 *
 * Regression test for "first-run wizard skipped when host has
 * Claude/Cursor authed (or default org auto-seeds)" — the previous gate
 * checked `getOrgs()`, which is always truthy after `initOrgsDb()` seeds
 * the default org, so the wizard never fired on a real fresh clone.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, cleanup, screen, fireEvent } from '@testing-library/react';

// Default-org cached locally — mirrors what `fetchOrgs()` does on a
// fresh install after `initOrgsDb()` seeds the default row server-side.
(vi as any).mock('./utils/orgs.js', () => ({
  migrateFromLegacy: () => Promise.resolve(),
  fetchOrgs: () => Promise.resolve(),
  getActiveOrg: () => ({ id: 'default', name: 'Default', mode: 'local' }),
  getOrgs: () => ({ orgs: [{ id: 'default', name: 'Default' }], activeOrgId: 'default' }),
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
  default: function MockSidebar(props: any) {
    return <div data-testid="sidebar-mock" data-guide={String(props.showAiSignInGuide)} />;
  },
}));

(vi as any).mock('./components/NewProjectAdaptiveFlow.jsx', () => ({
  default: function MockAdaptiveFlow() {
    return <div data-testid="adaptive-flow-mock" />;
  },
}));

(vi as any).mock('./components/KanbanBoard.jsx', () => ({
  default: function MockKanbanBoard() {
    return <div data-testid="kanban-board-mock" />;
  },
}));

(vi as any).mock('./components/OpenProjectWizard.jsx', () => ({
  default: function MockLegacyWizard(props: any) {
    return <div data-testid="legacy-wizard-mock" data-initial-path={props.initialPath ?? ''} />;
  },
  NEW_PROJECT_WIZARD_DRAFT_KEY: 'agentHub:v1:newProjectWizardDraft',
}));

// Capture the props handed to the SetupWizard so we can assert which
// step it starts on without having to render the real implementation.
(vi as any).mock('./components/SetupWizard.jsx', async () => {
  const actual = await vi.importActual('./components/SetupWizard.jsx');
  return {
    ...actual,
    default: function MockSetupWizard(p: any) {
      if (typeof globalThis !== 'undefined') {
        (globalThis as any).__ahSetupWizardProps = p;
      }
      return (
        <div
          data-testid="setup-wizard-mock"
          data-initial-step={String(p.initialStep)}
          data-include-first-project={p.includeFirstProject === false ? 'false' : 'true'}
        />
      );
    },
  };
});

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
      completeSetup: vi.fn().mockResolvedValue({ ok: true }),
      getModelConfig: vi.fn().mockResolvedValue(empty),
      getProjects: vi.fn().mockResolvedValue([]),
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
import { api } from './utils/api';
import { setActiveOrgIsLocal, setToken } from './utils/auth';

function mockFetchWithSetupStatus(status: any) {
  return vi.fn((url: any) => {
    const u = String(url);
    if (u.includes('/setup/status')) {
      return Promise.resolve(Response.json(status));
    }
    return Promise.resolve(Response.json({}));
  });
}

describe('App — first-run SetupWizard gating', () => {
  const origElectron = globalThis.window?.electronAPI;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    setActiveOrgIsLocal(false);
    delete (globalThis as any).__ahSetupWizardProps;
    if (globalThis.window) {
      globalThis.window.electronAPI = undefined;
      // Prior tests may leave `#/new-project-adaptive` via App's hash sync.
      globalThis.window.history.replaceState(null, '', '/');
    }
    document.body.innerHTML = '';
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
    if (globalThis.window) globalThis.window.electronAPI = origElectron;
  });

  it('shows the full wizard from step 1 on a fresh clone (Owner not created, default org seeded, host Claude authed)', async () => {
    // This is the regression scenario. Before the fix, the gate keyed on
    // `getOrgs()` which is truthy from the auto-seeded default org, so the
    // wizard was skipped and `NewProjectAdaptiveFlow` mounted instead.
    (globalThis as any).fetch = mockFetchWithSetupStatus({
      firstRun: true,
      authConfigured: false,
      hasAnyAiCredentials: true,
      engineAuth: { 'claude-code': true, 'cursor-agent': false, 'codex-cli': false },
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('setup-wizard-mock')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('adaptive-flow-mock')).not.toBeInTheDocument();
  });

  it('asks only for a username in local mode, then posts it with no password', async () => {
    const fetchMock = vi.fn((url: any, init?: any) => {
      const u = String(url);
      if (u.includes('/setup/status')) {
        return Promise.resolve(
          Response.json({
            firstRun: true,
            authConfigured: false,
            localMode: true,
            hasAnyAiCredentials: true,
          }),
        );
      }
      if (u.includes('/auth/local-setup')) {
        return Promise.resolve(
          Response.json({ ok: true, username: JSON.parse(init.body).username }),
        );
      }
      return Promise.resolve(Response.json({}));
    });
    globalThis.fetch = fetchMock as any;

    render(<App />);

    const input = await screen.findByTestId('local-username');
    expect(screen.queryByTestId('setup-wizard-mock')).not.toBeInTheDocument();
    expect(document.querySelector('input[type="password"]')).toBeNull();

    fireEvent.change(input, { target: { value: 'ryan' } });
    fireEvent.click(screen.getByTestId('local-username-continue'));

    await waitFor(() => expect(screen.queryByTestId('local-username')).not.toBeInTheDocument());
    const setupCall = fetchMock.mock.calls.find(([u]) => String(u).includes('/auth/local-setup'));
    expect(JSON.parse((setupCall as any)[1].body)).toEqual({ username: 'ryan' });
    expect(api.completeSetup).toHaveBeenCalled();
  });

  it('skips the wizard for a returning user with no projects yet (Owner exists, orgs cached)', async () => {
    // Existing behavior: once the Owner is set up AND onboarding is marked
    // complete, "firstRun:true" should open the adaptive project wizard,
    // not the SetupWizard.
    (globalThis as any).fetch = mockFetchWithSetupStatus({
      firstRun: true,
      authConfigured: true,
      onboardingComplete: true,
      hasAnyAiCredentials: true,
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('adaptive-flow-mock')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('setup-wizard-mock')).not.toBeInTheDocument();
  });

  it('opens on the project that was active in the retired remote mode, once', async () => {
    (globalThis as any).fetch = mockFetchWithSetupStatus({
      firstRun: false,
      authConfigured: true,
      onboardingComplete: true,
      hasAnyAiCredentials: true,
    });
    localStorage.setItem('activeAgentId', 'local-dev');
    vi.mocked(api.getProjects).mockResolvedValueOnce([
      { id: 'local', name: 'Local', agents: [{ id: 'local-dev', name: 'Dev' }] },
      { id: 'web', name: 'Web', agents: [{ id: 'web-dev', name: 'Web Dev' }] },
    ] as any);
    let pending: string | null = 'web';
    const acknowledgeStartupProjectId = vi.fn((id: string) => {
      pending = null;
      return id === 'web';
    });
    (globalThis.window as any).electronAPI = {
      peekStartupProjectId: () => pending,
      acknowledgeStartupProjectId,
    };

    render(<App />);

    // The project's chat is shown, not the default Server Agent page.
    expect(await screen.findByText(/Talk to Web Dev/i)).toBeInTheDocument();
    expect(screen.queryByTestId('server-agent-page')).not.toBeInTheDocument();
    expect(localStorage.getItem('activeAgentId')).toBe('web-dev');
    expect(acknowledgeStartupProjectId).toHaveBeenCalledTimes(1);
  });

  it('keeps owner setup on an unconfigured local server, then shows the migrated project', async () => {
    const fetchMock = vi.fn((url: any, init?: any) => {
      const u = String(url);
      if (u.includes('/setup/status')) {
        return Promise.resolve(
          Response.json({
            firstRun: false,
            authConfigured: false,
            localMode: true,
            hasAnyAiCredentials: true,
          }),
        );
      }
      if (u.includes('/auth/local-setup')) {
        return Promise.resolve(
          Response.json({ ok: true, username: JSON.parse(init.body).username }),
        );
      }
      return Promise.resolve(Response.json({}));
    });
    globalThis.fetch = fetchMock as any;
    vi.mocked(api.getProjects).mockResolvedValueOnce([
      { id: 'web', name: 'Web', agents: [{ id: 'web-dev', name: 'Web Dev' }] },
    ] as any);
    (globalThis.window as any).electronAPI = {
      peekStartupProjectId: () => 'web',
      acknowledgeStartupProjectId: vi.fn(() => true),
    };

    render(<App />);

    const input = await screen.findByTestId('local-username');
    fireEvent.change(input, { target: { value: 'ryan' } });
    fireEvent.click(screen.getByTestId('local-username-continue'));

    await waitFor(() => expect(screen.queryByTestId('local-username')).not.toBeInTheDocument());
    expect(await screen.findByText(/Talk to Web Dev/i)).toBeInTheDocument();
    expect(screen.queryByTestId('server-agent-page')).not.toBeInTheDocument();
  });

  it('opens on the remote-mode project when a slow migration finishes after launch', async () => {
    (globalThis as any).fetch = mockFetchWithSetupStatus({
      firstRun: false,
      authConfigured: true,
      onboardingComplete: true,
      hasAnyAiCredentials: true,
    });
    localStorage.setItem('activeAgentId', 'local-dev');
    const local = [{ id: 'local', name: 'Local', agents: [{ id: 'local-dev', name: 'Dev' }] }];
    vi.mocked(api.getProjects)
      .mockResolvedValueOnce(local as any)
      .mockResolvedValueOnce([
        ...local,
        { id: 'web', name: 'Web', agents: [{ id: 'web-dev', name: 'Web Dev' }] },
      ] as any);
    let pending: string | null = null;
    let ready = () => {};
    (globalThis.window as any).electronAPI = {
      peekStartupProjectId: () => pending,
      acknowledgeStartupProjectId: vi.fn(() => {
        pending = null;
        return true;
      }),
      onStartupProjectReady: (cb: () => void) => {
        ready = cb;
        return () => {};
      },
    };

    render(<App />);
    await waitFor(() => expect(localStorage.getItem('activeAgentId')).toBe('local-dev'));
    await waitFor(() => expect(api.getProjects).toHaveBeenCalledTimes(1));

    pending = 'web';
    ready();
    await waitFor(() => expect(localStorage.getItem('activeAgentId')).toBe('web-dev'));
  });

  it('leaves the first-run wizard for the migrated project when a slow migration finishes', async () => {
    (globalThis as any).fetch = mockFetchWithSetupStatus({
      firstRun: true,
      authConfigured: true,
      onboardingComplete: true,
      hasAnyAiCredentials: true,
    });
    vi.mocked(api.getProjects)
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([
        { id: 'web', name: 'Web', agents: [{ id: 'web-dev', name: 'Web Dev' }] },
      ] as any);
    let pending: string | null = null;
    let ready = () => {};
    (globalThis.window as any).electronAPI = {
      peekStartupProjectId: () => pending,
      acknowledgeStartupProjectId: vi.fn(() => {
        pending = null;
        return true;
      }),
      onStartupProjectReady: (cb: () => void) => {
        ready = cb;
        return () => {};
      },
    };

    render(<App />);
    await screen.findByTestId('adaptive-flow-mock');

    pending = 'web';
    ready();
    await waitFor(() => {
      expect(screen.queryByTestId('adaptive-flow-mock')).not.toBeInTheDocument();
    });
    expect(localStorage.getItem('activeAgentId')).toBe('web-dev');
    expect(await screen.findByText(/Talk to Web Dev/i)).toBeInTheDocument();
  });

  it('opens project creation for an authenticated owner whose onboarding was interrupted', async () => {
    globalThis.fetch = mockFetchWithSetupStatus({
      firstRun: true,
      authConfigured: true,
      onboardingComplete: false,
      hasAnyAiCredentials: true,
    });
    render(<App />);
    await screen.findByTestId('adaptive-flow-mock');
    expect(screen.queryByTestId('setup-wizard-mock')).not.toBeInTheDocument();
  });

  it.each([true, false, undefined])(
    'guides credential-free users without blocking entry (onboarding=%s)',
    async (onboardingComplete) => {
      globalThis.fetch = mockFetchWithSetupStatus({
        firstRun: true,
        authConfigured: true,
        onboardingComplete,
        hasAnyAiCredentials: false,
      });
      render(<App />);
      await waitFor(() =>
        expect(screen.getByTestId('sidebar-mock')).toHaveAttribute('data-guide', 'true'),
      );
      expect(screen.queryByTestId('setup-wizard-mock')).not.toBeInTheDocument();
      expect(screen.queryByTestId('adaptive-flow-mock')).not.toBeInTheDocument();
    },
  );

  function seedRole(role: 'Owner' | 'Admin' | 'User') {
    setToken({
      token: 'test-jwt',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      user: { username: 'member@example.com', role },
    });
  }

  it('does not trap an invited User in instance onboarding when the Owner has not finished setup', async () => {
    seedRole('User');
    (globalThis as any).fetch = mockFetchWithSetupStatus({
      firstRun: false,
      authConfigured: true,
      onboardingComplete: false,
      hasAnyAiCredentials: true,
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId('sidebar-mock')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('setup-wizard-mock')).not.toBeInTheDocument();
  });

  it('guides invited users to their Account without calling owner-only completion', async () => {
    seedRole('User');
    globalThis.fetch = mockFetchWithSetupStatus({
      firstRun: false,
      authConfigured: true,
      onboardingComplete: false,
      canCompleteOnboarding: false,
      hasAnyAiCredentials: false,
    });
    render(<App />);
    await waitFor(() =>
      expect(screen.getByTestId('sidebar-mock')).toHaveAttribute('data-guide', 'true'),
    );
    expect(screen.queryByTestId('setup-wizard-mock')).not.toBeInTheDocument();
    expect(api.completeSetup).not.toHaveBeenCalled();
  });
});
