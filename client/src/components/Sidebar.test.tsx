import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import Sidebar from './Sidebar';
import { api } from '../utils/api';
import { saveConnectionConfig } from '../utils/connection';
import { HUB_WORKSPACE_PANES, type HubWorkspacePane } from '@shared/utils/hub';

const codeModeFlags = vi.hoisted(() => ({ localUi: false }));
vi.mock('../utils/codeMode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/codeMode')>()),
  isDesktopLocalUi: () => codeModeFlags.localUi,
}));

(vi as any).mock('./KanbanSidebarEpicsPanel.jsx', () => ({
  default: () => <div data-testid="kanban-sidebar-epics-panel" />,
}));

// getServerBase is invoked from a useEffect that fetches /api/health. Stub fetch.
beforeEach(() => {
  codeModeFlags.localUi = false;
  localStorage.clear();
  (globalThis as any).fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ version: 'test', gitHash: 'abc' }) as any,
  });
});

const PROJECT_ID = 'proj-1';
const AGENT_ID = 'agent-1';
const OTHER_AGENT_ID = 'agent-2';

const buildProps = (overrides: any = {}) => {
  const sessions = overrides.sessions || [
    { id: 's-running', name: 'Running task' },
    { id: 's-pr', name: 'PR ready session' },
    { id: 's-idle', name: 'Idle session' },
  ];

  // Two agents so the project offers a collapse chevron
  const projects = overrides.projects || [
    {
      id: PROJECT_ID,
      name: 'Test Project',
      color: '#22d3ee',
      agents: [
        { id: AGENT_ID, name: 'Primary Agent', color: '#22d3ee', active: true },
        { id: OTHER_AGENT_ID, name: 'Secondary Agent', color: '#a78bfa', active: true },
      ],
    },
  ];

  const onSelectAgent = overrides.onSelectAgent || vi.fn();
  const onExpandAgent = overrides.onExpandAgent || vi.fn();
  const onSelectSession = overrides.onSelectSession || vi.fn();
  const onNavigate = overrides.onNavigate || vi.fn();
  const sessionsByAgentId = overrides.sessionsByAgentId || {
    [AGENT_ID]: sessions,
  };
  return {
    projects,
    agents: [],
    activeAgentId: AGENT_ID,
    // Steady state: the live `sessions`/`archivedSessions` arrays were loaded for
    // the active agent. Tests simulating a mid-switch override loadedSessionsAgentId.
    loadedSessionsAgentId: AGENT_ID,
    loadedArchivedAgentId: AGENT_ID,
    onSelectAgent,
    onExpandAgent,
    sessionsByAgentId,
    archivedSessionsByAgentId: overrides.archivedSessionsByAgentId || {},
    onFocusSession:
      overrides.onFocusSession ||
      ((agentId: any, sessionId: any) => {
        onSelectAgent(agentId);
        onSelectSession(sessionId);
        onNavigate('chat');
      }),
    sessions,
    activeSessionId: null,
    onSelectSession,
    onNewSession: vi.fn(),
    onDeleteSession: vi.fn(),
    onClearAllSessions: vi.fn(),
    onClearMergedSessions: vi.fn(),
    onRenameSession: vi.fn(),
    onNavigate,
    currentView: 'chat',
    activeTaskSessionIds: { 's-running': true },
    changesReadyBySession: { 's-pr': { branch: 'feat/foo' } },
    ...overrides,
  };
};

describe('Sidebar — loading overlay', () => {
  it('renders a loading indicator when isLoading is true', () => {
    render(<Sidebar {...buildProps({ isLoading: true })} />);
    expect(screen.getByTestId('sidebar-loading')).toBeInTheDocument();
  });

  it('does not show the loading overlay when isLoading is false', () => {
    render(<Sidebar {...buildProps({ isLoading: false })} />);
    expect(screen.queryByTestId('sidebar-loading')).not.toBeInTheDocument();
  });
});

describe('Sidebar — notification bell', () => {
  it('renders the bell in the header row when inbox handlers are provided', () => {
    render(
      <Sidebar
        {...buildProps({
          onOpenNotificationTarget: vi.fn(),
          onOpenNotificationSettings: vi.fn(),
        })}
      />,
    );
    const bell = screen.getByTestId('notification-bell');
    const status = screen.getByTestId('sidebar-connection-status');
    expect(bell.parentElement).toBe(status.parentElement);
  });

  it('drops the status row when the app top bar draws it', () => {
    render(
      <Sidebar
        {...buildProps({
          onOpenNotificationTarget: vi.fn(),
          onOpenNotificationSettings: vi.fn(),
          statusInTopBar: true,
        })}
      />,
    );
    expect(screen.queryByTestId('notification-bell')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-connection-status')).not.toBeInTheDocument();
  });

  it('omits the bell without handlers', () => {
    render(<Sidebar {...buildProps()} />);
    expect(screen.queryByTestId('notification-bell')).not.toBeInTheDocument();
  });
});

describe('Sidebar — Hub nav (global home)', () => {
  it('keeps the logo and lists the personal destinations under Hub', () => {
    render(<Sidebar {...buildProps({ content: 'hub' })} />);
    expect(screen.getByTestId('sidebar-global-hub')).toBeInTheDocument();
    const brandLogo = within(screen.getByTestId('sidebar-global-hub')).getByTestId('brand-logo');
    expect(brandLogo).toBeInTheDocument();
    expect(brandLogo).toHaveClass('h-7');
    expect(
      within(screen.getByTestId('sidebar-global-hub')).queryByText('Hub'),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId('sidebar-home-heading')).toHaveTextContent('Hub');
    expect(screen.getByRole('button', { name: 'Server Agent' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dashboard' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Todos' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Calendar' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mail' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reminders' })).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-home-support')).not.toBeInTheDocument();
    expect(screen.getByTestId('sidebar-home-server')).toHaveTextContent('Server');
    expect(screen.queryByTestId('sidebar-global-home')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-global-todos')).not.toBeInTheDocument();
    const hub = screen.getByTestId('sidebar-global-hub');
    const connected = screen.getByTestId('sidebar-connection-status');
    expect(hub.compareDocumentPosition(connected) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('reaches every Hub pane from the sidebar', () => {
    // Keyed by pane so adding a pane without a sidebar destination fails typecheck.
    // Support has no sidebar shortcut; per-project Support links cover it.
    // Server Agent settings opens from the Server Agent page, and the personal
    // dashboard is only reachable by link.
    const offSidebar = new Set<HubWorkspacePane>(['support', 'agent-settings', 'today']);
    const destinations: Record<
      Exclude<HubWorkspacePane, 'support' | 'agent-settings' | 'today'>,
      string
    > = {
      agent: 'sidebar-home-server-agent',
      chat: 'sidebar-chat',
      'google-chat': 'sidebar-google-chat',
      todos: 'sidebar-home-todos',
      reminders: 'sidebar-home-reminders',
      calendar: 'sidebar-home-calendar',
      mail: 'sidebar-home-mail',
      org: 'sidebar-home-server',
    };
    const onNavigate = vi.fn();
    const onOpenChat = vi.fn();
    render(
      <Sidebar
        {...buildProps({ content: 'hub', onNavigate, onOpenChat, googleChatAvailable: true })}
      />,
    );
    for (const pane of HUB_WORKSPACE_PANES) {
      if (offSidebar.has(pane)) continue;
      fireEvent.click(screen.getByTestId(destinations[pane as keyof typeof destinations]));
      if (pane === 'chat') expect(onOpenChat).toHaveBeenCalled();
      else expect(onNavigate).toHaveBeenLastCalledWith('hub', pane);
    }
  });

  it('has no Organizations or Support buttons in the footer', () => {
    render(<Sidebar {...buildProps({ content: 'hub' })} />);
    expect(screen.queryByRole('button', { name: /^Organizations$/ })).toBeNull();
    expect(screen.queryByTestId('sidebar-support-overview')).toBeNull();
  });

  it('opens the Server Agent from the logo and its Home entry', () => {
    const onNavigate = vi.fn();
    render(<Sidebar {...buildProps({ content: 'hub', onNavigate })} />);
    fireEvent.click(screen.getByTestId('sidebar-global-hub'));
    expect(onNavigate).toHaveBeenCalledWith('hub', 'agent');
    fireEvent.click(screen.getByRole('button', { name: 'Server Agent' }));
    expect(onNavigate).toHaveBeenLastCalledWith('hub', 'agent');
  });

  it('shows the custom Server Agent name, its unread badge, and stays active on its settings', () => {
    render(
      <Sidebar
        {...buildProps({
          content: 'hub',
          serverAgentName: 'Jarvis',
          serverAgentUnread: 3,
          currentView: 'hub',
          hubPane: 'agent-settings',
        })}
      />,
    );
    const link = screen.getByTestId('sidebar-home-server-agent');
    expect(link).toHaveTextContent('Jarvis');
    expect(screen.getByTestId('sidebar-home-server-agent-badge')).toHaveTextContent('3');
    expect(link.className).toContain('bg-gray-800');
  });
});

describe('Sidebar — no Sheets/Drive pages', () => {
  it('does not expose Sheets or Drive navigation in the Dashboard tier', () => {
    const onNavigate = vi.fn();
    render(<Sidebar {...buildProps({ onNavigate })} />);

    expect(screen.queryByTestId('sidebar-global-sheets')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-global-drive')).not.toBeInTheDocument();
    expect(screen.queryByText('Sheets', { selector: 'button' })).not.toBeInTheDocument();
    expect(screen.queryByText('Drive', { selector: 'button' })).not.toBeInTheDocument();
  });
});

describe('Sidebar — session action icon row', () => {
  it('keeps machine sessions in their section and opens them through the existing chat handler', async () => {
    const machines = vi.spyOn(api, 'getProjectDesktopRunners').mockResolvedValue({
      runners: [{ machineId: 'mac', machineName: 'Ryan Mac', linked: true }],
    });
    const onFocusSession = vi.fn();
    const props = buildProps({
      onFocusSession,
      sessions: [
        { id: 'hub', name: 'Cloud conversation' },
        {
          id: 'mac-chat',
          name: 'Local conversation',
          runner_kind: 'desktop',
          runner_machine_id: 'mac',
          runner_machine_name: 'Ryan Mac',
        },
      ],
    });
    try {
      render(<Sidebar {...props} />);
      const local = await screen.findByRole('region', { name: 'Ryan Mac' });
      expect(
        within(screen.getByRole('region', { name: 'Cloud' })).queryByText('Local conversation'),
      ).not.toBeInTheDocument();
      fireEvent.click(within(local).getByText('Local conversation'));
      expect(onFocusSession).toHaveBeenCalledWith(AGENT_ID, 'mac-chat');
    } finally {
      machines.mockRestore();
    }
  });
  it('lists a local-only project agent sessions under Local', async () => {
    codeModeFlags.localUi = true;
    render(<Sidebar {...buildProps()} />);
    const local = await screen.findByRole('region', { name: 'Local' });
    expect(within(local).getByText('Idle session')).toBeInTheDocument();
  });

  it('lists a linked project local agent without a Hub pair under Local', async () => {
    codeModeFlags.localUi = true;
    const props = buildProps({
      projects: [
        {
          id: PROJECT_ID,
          name: 'Test Project',
          color: '#22d3ee',
          remoteLink: { gateway: true },
          agents: [
            { id: AGENT_ID, name: 'Local Agent', color: '#22d3ee', active: true, local: true },
          ],
        },
      ],
    });
    render(<Sidebar {...props} />);
    const local = await screen.findByRole('region', { name: 'Local' });
    expect(within(local).getByText('Idle session')).toBeInTheDocument();
  });

  it('draws a Hub session run on this computer once, with its Hub name', async () => {
    codeModeFlags.localUi = true;
    const hubAgentId = 'hub~abcdefabcdef~dev';
    const props = buildProps({
      activeAgentId: hubAgentId,
      loadedSessionsAgentId: hubAgentId,
      sessions: [],
      projects: [
        {
          id: PROJECT_ID,
          name: 'Test Project',
          color: '#22d3ee',
          remoteLink: { gateway: true },
          agents: [
            { id: hubAgentId, name: 'Dev', color: '#22d3ee', active: true },
            { id: 'dev', name: 'Dev', color: '#22d3ee', active: true, local: true },
          ],
        },
      ],
      sessionsByAgentId: {
        [hubAgentId]: [{ id: 'shared', name: 'Fix login' }],
        dev: [
          { id: 'shared', name: 'Cloud session', hub_runner_session: true },
          { id: 'mine', name: 'Local work' },
        ],
      },
    });
    render(<Sidebar {...props} />);
    const local = await screen.findByRole('region', { name: 'Local' });
    expect(within(local).getByText('Local work')).toBeInTheDocument();
    expect(screen.getAllByText('Fix login')).toHaveLength(1);
    expect(screen.queryByText('Cloud session')).not.toBeInTheDocument();
  });

  it('renders icon buttons whose accessible names match their tooltips', () => {
    render(<Sidebar {...buildProps({ onCreateSessionFolder: vi.fn() })} />);
    const expected: Array<[string, string]> = [
      [`session-new-${AGENT_ID}`, 'New session'],
      [`session-folder-new-${AGENT_ID}`, 'New folder'],
      [`session-clear-pushed-${AGENT_ID}`, 'Clear pushed sessions'],
      [`session-clear-all-${AGENT_ID}`, 'Clear all sessions'],
    ];
    for (const [testId, label] of expected) {
      const btn = screen.getByTestId(testId);
      expect(btn).toHaveAttribute('aria-label', label);
      expect(btn.textContent).toBe('');
    }
  });

  it('gives each button exactly one hover text colour, amber and red for the clear actions', () => {
    render(<Sidebar {...buildProps({ onCreateSessionFolder: vi.fn() })} />);
    const hoverColour = (testId: string) =>
      screen
        .getByTestId(testId)
        .className.split(/\s+/)
        .filter((c) => c.startsWith('hover:text-'));
    expect(hoverColour(`session-new-${AGENT_ID}`)).toEqual(['hover:text-gray-300']);
    expect(hoverColour(`session-folder-new-${AGENT_ID}`)).toEqual(['hover:text-gray-300']);
    expect(hoverColour(`session-clear-pushed-${AGENT_ID}`)).toEqual(['hover:text-amber-400']);
    expect(hoverColour(`session-clear-all-${AGENT_ID}`)).toEqual(['hover:text-red-400']);
  });

  it('New session calls onNewSession for the agent', () => {
    const onNewSession = vi.fn();
    render(<Sidebar {...buildProps({ onNewSession })} />);
    fireEvent.click(screen.getByTestId(`session-new-${AGENT_ID}`));
    expect(onNewSession).toHaveBeenCalledWith(AGENT_ID);
  });

  it('Clear all sessions still asks for confirmation before clearing', async () => {
    const onClearAllSessions = vi.fn();
    render(<Sidebar {...buildProps({ onClearAllSessions })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear all sessions' }));
    expect(onClearAllSessions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete All' }));
    await waitFor(() => expect(onClearAllSessions).toHaveBeenCalledWith(AGENT_ID));
  });

  it('has no New local session button next to New session', () => {
    render(<Sidebar {...buildProps()} />);
    expect(screen.queryByTestId(`session-action-slot-${AGENT_ID}`)).toBeNull();
    expect(screen.queryByRole('button', { name: /New local session/ })).toBeNull();
  });
});

describe('Sidebar — bulk clear affordance', () => {
  it('renders a single "Clear pushed sessions" button and no "Clear merged" button', () => {
    render(<Sidebar {...buildProps()} />);
    expect(screen.getByRole('button', { name: 'Clear pushed sessions' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear merged' })).not.toBeInTheDocument();
  });

  it('"Clear pushed" confirms then runs the merged-clear action (the correct action)', async () => {
    const onClearMergedSessions = vi.fn();
    const onClearPushedSessions = vi.fn();
    render(<Sidebar {...buildProps({ onClearMergedSessions, onClearPushedSessions })} />);

    fireEvent.click(screen.getByRole('button', { name: 'Clear pushed sessions' } as any) as any);
    // Confirmation dialog uses pushed wording.
    expect(screen.getByText(/Delete all sessions with pushed changes\?/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Pushed' } as any) as any);
    await waitFor(() => expect(onClearMergedSessions!).toHaveBeenCalledTimes(1));
    // The abandoned pushed-clear action must never fire from this button.
    expect(onClearPushedSessions!).not.toHaveBeenCalled();
  });

  it('scopes the confirm dialog to the triggering agent when two agents are expanded', async () => {
    // Regression: the confirm state is global. Without a `confirmAgentId === agent.id`
    // guard the dialog renders under EVERY expanded agent, and confirming under the
    // wrong one would clear the other agent's sessions.
    const onClearMergedSessions = vi.fn();
    render(
      <Sidebar
        {...buildProps({
          onClearMergedSessions,
          sessionsByAgentId: {
            [AGENT_ID]: [{ id: 'a-s1', name: 'A session' }],
            [OTHER_AGENT_ID]: [{ id: 'b-s1', name: 'B session' }],
          },
        })}
      />,
    );

    // The active agent (A) is expanded by default; expand the second agent (B)
    // via its chevron control (the row click now selects/navigates instead).
    fireEvent.click(
      screen.getByRole('button', { name: /Expand Secondary Agent sessions/i } as any) as any,
    );

    // Both expanded agents now offer a "Clear pushed" button.
    const clearButtons = screen.getAllByRole('button', { name: 'Clear pushed sessions' });
    expect(clearButtons.length).toBe(2);

    // Trigger the bulk-clear under agent A (first in DOM order).
    fireEvent.click(clearButtons[0] as any);

    // The confirmation must render exactly once — only under agent A.
    expect(screen.getAllByText(/Delete all sessions with pushed changes\?/i)).toHaveLength(1);

    // Confirming clears A's sessions, not B's.
    fireEvent.click(screen.getByRole('button', { name: 'Delete Pushed' } as any) as any);
    await waitFor(() => expect(onClearMergedSessions!).toHaveBeenCalledTimes(1));
    expect(onClearMergedSessions!).toHaveBeenCalledWith(AGENT_ID);
  });
});

describe('Sidebar — agent row select vs expand', () => {
  it('clicking the agent row selects the agent and navigates to chat', () => {
    const onSelectAgent = vi.fn();
    const onNavigate = vi.fn();
    render(<Sidebar {...buildProps({ onSelectAgent, onNavigate })} />);

    // The row (named exactly after the agent) is the primary switch affordance;
    // the chevron's accessible name ("Expand …") is excluded by the exact match.
    fireEvent.click(screen.getByRole('button', { name: 'Secondary Agent' } as any) as any);
    expect(onSelectAgent).toHaveBeenCalledWith(OTHER_AGENT_ID);
    expect(onNavigate).toHaveBeenCalledWith('chat');
  });

  it('the expand chevron toggles the session list without selecting the agent', () => {
    const onSelectAgent = vi.fn();
    const onNavigate = vi.fn();
    const onExpandAgent = vi.fn();
    render(
      <Sidebar
        {...buildProps({
          onSelectAgent,
          onNavigate,
          onExpandAgent,
          sessionsByAgentId: {
            [AGENT_ID]: [{ id: 'a-s1', name: 'A session' }],
            [OTHER_AGENT_ID]: [{ id: 'b-only', name: 'B only session' }],
          },
        })}
      />,
    );

    // B is not active and collapsed; its session is hidden initially.
    expect(screen.queryByText('B only session')).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: /Expand Secondary Agent sessions/i } as any) as any,
    );

    // Expanding reveals B's sessions and warms its cache, but does NOT switch.
    expect(screen.getByText('B only session')).toBeInTheDocument();
    expect(onExpandAgent).toHaveBeenCalledWith(OTHER_AGENT_ID);
    expect(onSelectAgent).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalledWith('chat');
  });
});

describe('Sidebar — live sessions fallback keyed by loaded agent', () => {
  it('does NOT show the live `sessions` for the active agent when those rows belong to another agent (mid-switch)', () => {
    // Mid-switch: agent A is active, but `sessions` still holds the rows fetched
    // for agent B (its fetch hasn't resolved). The active agent must not render
    // B's stale rows via the fallback, or they could feed the clear controls.
    render(
      <Sidebar
        {...buildProps({
          activeAgentId: AGENT_ID,
          loadedSessionsAgentId: OTHER_AGENT_ID,
          sessions: [{ id: 'stale-b', name: 'Stale B session' }],
          sessionsByAgentId: {}, // no per-agent cache yet for the active agent
        })}
      />,
    );

    // Active agent (auto-expanded) shows nothing — the stale rows belong to B.
    expect(screen.queryByText('Stale B session')).not.toBeInTheDocument();
  });

  it('shows the live `sessions` for the active agent when they were loaded for it', () => {
    render(
      <Sidebar
        {...buildProps({
          activeAgentId: AGENT_ID,
          loadedSessionsAgentId: AGENT_ID,
          sessions: [{ id: 'live-a', name: 'Live A session' }],
          sessionsByAgentId: {}, // fallback to `sessions` for the loaded agent
        })}
      />,
    );

    expect(screen.getByText('Live A session')).toBeInTheDocument();
  });
});

describe('Sidebar — actionable session visibility', () => {
  it('shows all sessions (running, PR-ready, idle) when the agent is expanded', () => {
    render(<Sidebar {...buildProps()} />);
    // Default state: active agent is expanded, so all three sessions render.
    expect(screen.getByText('Running task')).toBeInTheDocument();
    expect(screen.getByText('PR ready session')).toBeInTheDocument();
    expect(screen.getByText('Idle session')).toBeInTheDocument();
  });

  it('does not render the legacy purple PR-ready glyph for changes-ready sessions', () => {
    render(<Sidebar {...buildProps()} />);

    expect(screen.getByText('PR ready session')).toBeInTheDocument();
    expect(screen.queryByTestId('pr-ready-indicator')).not.toBeInTheDocument();
  });

  it('invokes onFocusSession with agent and session id when a session row is clicked', () => {
    const onFocusSession = vi.fn();
    render(<Sidebar {...buildProps({ onFocusSession })} />);
    fireEvent.click(screen.getByText('PR ready session' as any) as any);
    expect(onFocusSession!).toHaveBeenCalledWith(AGENT_ID, 's-pr');
  });

  it('hides idle sessions but keeps running and PR-ready ones when the agent is collapsed', () => {
    render(<Sidebar {...buildProps()} />);

    // Collapse to actionable-only via the filter toggle (not the agent expand chevron).
    fireEvent.click(screen.getByTitle('Show actionable only') as any);

    // Actionable sessions remain visible.
    expect(screen.getByText('Running task')).toBeInTheDocument();
    expect(screen.getByText('PR ready session')).toBeInTheDocument();
    // Idle session is hidden.
    expect(screen.queryByText('Idle session')).not.toBeInTheDocument();
    // "New session" utility row is also hidden.
    expect(screen.queryByRole('button', { name: 'New session' })).not.toBeInTheDocument();
  });

  it('hides the session panel entirely when the agent is collapsed and no sessions are actionable', () => {
    const props = buildProps({
      sessions: [{ id: 's-idle-only', name: 'Only idle session' }],
      activeTaskSessionIds: {},
      changesReadyBySession: {},
    });
    render(<Sidebar {...props} />);

    // Before collapse — session is visible.
    expect(screen.getByText('Only idle session')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Show actionable only') as any);

    expect(screen.queryByText('Only idle session')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-sessions-list')).not.toBeInTheDocument();
  });

  it('keeps Resolve PR sessions with changes_ready visible when the agent is collapsed', () => {
    // Reviewer feedback (PR #839): Resolve-PR sessions that only have
    // `changes_ready` must stay visible in the collapsed sidebar so users can
    // reopen them without expanding. The misleading "create PR" purple glyph
    // is suppressed independently (see other tests) — visibility and glyph
    // semantics are decoupled.
    const props = buildProps({
      sessions: [{ id: 's-resolve', name: '[Resolve PR #77] Fix thing' }],
      activeTaskSessionIds: {},
      changesReadyBySession: { 's-resolve': { branch: 'fix/77' } },
    });
    render(<Sidebar {...props} />);

    expect(screen.getByText('[Resolve PR #77] Fix thing')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Show actionable only') as any);

    // Session row remains rendered after collapse.
    expect(screen.getByText('[Resolve PR #77] Fix thing')).toBeInTheDocument();
    expect(screen.getByTestId('agent-sessions-list')).toBeInTheDocument();
    // But the misleading "create PR" pulse must not appear for the Resolve PR title.
    expect(screen.queryByTestId('pr-ready-indicator')).not.toBeInTheDocument();
  });

  it('shows external-link control for Resolve PR sessions with changes_ready when githubRepo is set', () => {
    const props = buildProps({
      sessions: [{ id: 's-resolve', name: '[Resolve PR #77] Fix thing' }],
      activeTaskSessionIds: {},
      changesReadyBySession: { 's-resolve': { branch: 'fix/77' } },
      projects: [
        {
          id: PROJECT_ID,
          name: 'Test Project',
          color: '#22d3ee',
          githubRepo: 'acme/widgets',
          agents: [
            { id: AGENT_ID, name: 'Primary Agent', color: '#22d3ee', active: true },
            { id: OTHER_AGENT_ID, name: 'Secondary Agent', color: '#a78bfa', active: true },
          ],
        },
      ],
    });
    render(<Sidebar {...props} />);

    expect(screen.getByTestId('resolve-pr-external-link')).toBeInTheDocument();
    expect(screen.queryByTestId('pr-ready-indicator')).not.toBeInTheDocument();
  });

  it('omits the create-PR pulse for Resolve PR titles when githubRepo is missing and no URL is embedded', () => {
    const props = buildProps({
      sessions: [{ id: 's-resolve', name: '[Resolve PR #88] Fix thing' }],
      activeTaskSessionIds: {},
      changesReadyBySession: { 's-resolve': { branch: 'fix/88' } },
    });
    render(<Sidebar {...props} />);

    const list = screen.getByTestId('agent-sessions-list');
    expect(within(list).getByText('[Resolve PR #88] Fix thing')).toBeInTheDocument();
    expect(within(list).queryByTestId('pr-ready-indicator')).not.toBeInTheDocument();
    expect(within(list).queryByTestId('resolve-pr-external-link')).not.toBeInTheDocument();
  });
});

describe('Sidebar — always-on session state icon', () => {
  it('renders a state icon on every session row (idle and awaiting both resolve to waiting)', () => {
    const props = buildProps({
      sessions: [
        { id: 's-ask', name: 'Picker session' },
        { id: 's-idle', name: 'Idle session' },
      ],
      activeTaskSessionIds: {},
      changesReadyBySession: {},
      awaitingInputBySession: { 's-ask': { askIds: ['ask-1'] } },
    });
    render(<Sidebar {...props} />);

    // The icon is ALWAYS present now — idle and awaiting collapse into the
    // single "Waiting for user input" state.
    const askIcon = screen.getByTestId('session-state-icon-s-ask');
    const idleIcon = screen.getByTestId('session-state-icon-s-idle');
    expect(askIcon!).toHaveAttribute('data-session-state', 'waiting_for_user_input');
    expect(idleIcon!).toHaveAttribute('data-session-state', 'waiting_for_user_input');
    expect(askIcon!).toHaveAttribute('aria-label', 'Waiting for user input');
  });

  it('shows the working state for sessions with an active task', () => {
    const props = buildProps({
      sessions: [{ id: 's-running', name: 'Running session' }],
      activeTaskSessionIds: { 's-running': true },
      changesReadyBySession: {},
      awaitingInputBySession: {},
    });
    render(<Sidebar {...props} />);

    expect(screen.getByTestId('session-state-icon-s-running')).toHaveAttribute(
      'data-session-state',
      'working',
    );
  });

  it('prefers working over waiting when an active task and a stale ask overlap', () => {
    const props = buildProps({
      sessions: [{ id: 's-overlap', name: 'Resuming session' }],
      activeTaskSessionIds: { 's-overlap': true },
      changesReadyBySession: {},
      awaitingInputBySession: { 's-overlap': { askIds: ['ask-stale'] } },
    });
    render(<Sidebar {...props} />);

    expect(screen.getByTestId('session-state-icon-s-overlap')).toHaveAttribute(
      'data-session-state',
      'working',
    );
  });

  it('keeps awaiting-input sessions visible when the agent row is collapsed', () => {
    const props = buildProps({
      sessions: [
        { id: 's-ask', name: 'Awaiting input' },
        { id: 's-idle', name: 'Idle session' },
      ],
      activeTaskSessionIds: {},
      changesReadyBySession: {},
      awaitingInputBySession: { 's-ask': { askIds: ['ask-1'] } },
    });
    render(<Sidebar {...props} />);

    // Collapse the active agent.
    fireEvent.click(screen.getByTitle('Show actionable only') as any);

    // The awaiting-input session must remain visible, idle one is hidden.
    expect(screen.getByText('Awaiting input')).toBeInTheDocument();
    expect(screen.queryByText('Idle session')).not.toBeInTheDocument();
  });
});

describe('Sidebar — finalize-driven session states', () => {
  it('maps finalize statuses to the right state icon per row', () => {
    const props = buildProps({
      sessions: [
        { id: 's-ready', name: 'Finalized session' },
        { id: 's-review', name: 'Reviewing session' },
      ],
      activeTaskSessionIds: {},
      changesReadyBySession: {},
      finalizeStatusBySession: { 's-ready': 'ready_to_push', 's-review': 'reviewing' },
    });
    render(<Sidebar {...props} />);

    // ready_to_push collapses into the "pending push" state.
    expect(screen.getByTestId('session-state-icon-s-ready')).toHaveAttribute(
      'data-session-state',
      'pending_push',
    );
    expect(screen.getByTestId('session-state-icon-s-review')).toHaveAttribute(
      'data-session-state',
      'reviewing',
    );
  });

  it('falls back to waiting when finalizeStatusBySession is empty', () => {
    const props = buildProps({
      sessions: [{ id: 's-1', name: 'Plain session' }],
      activeTaskSessionIds: {},
      changesReadyBySession: {},
      finalizeStatusBySession: {},
    });
    render(<Sidebar {...props} />);
    expect(screen.getByTestId('session-state-icon-s-1')).toHaveAttribute(
      'data-session-state',
      'waiting_for_user_input',
    );
  });
});

describe('Sidebar footer', () => {
  it('has no project or Settings buttons; the top bar holds them', () => {
    render(<Sidebar {...buildProps()} />);
    const footer = screen.getByTestId('sidebar-footer');
    for (const id of [
      'sidebar-open-folder-cta',
      'sidebar-new-project-cta',
      'sidebar-import-project-cta',
    ])
      expect(screen.queryByTestId(id)).toBeNull();
    expect(within(footer).queryByRole('button', { name: 'Settings' })).toBeNull();
  });
});

describe('Sidebar — archived sessions', () => {
  it('omits the Archived section when the list is empty', () => {
    render(<Sidebar {...buildProps({ archivedSessions: [] })} />);
    expect(screen.queryByTestId('archived-sessions-section')).not.toBeInTheDocument();
  });

  it('shows the collapsed Archived header with a count and hides rows until expanded', () => {
    const archived = [
      {
        id: 'arch-1',
        name: 'Deleted yesterday',
        deleted_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        message_count: 4,
      },
    ];
    render(<Sidebar {...buildProps({ archivedSessions: archived })} />);

    const section = screen.getByTestId('archived-sessions-section');
    expect(within(section).getByText(/Archived \(1\)/)).toBeInTheDocument();
    // Rows are hidden behind the chevron.
    expect(screen.queryByTestId('archived-sessions-list')).not.toBeInTheDocument();

    fireEvent.click(within(section as any).getByText(/Archived \(1\)/));
    expect(screen.getByTestId('archived-sessions-list')).toBeInTheDocument();
    expect(screen.getByText('Deleted yesterday')).toBeInTheDocument();
    // "purges in Nd" countdown should be visible.
    expect(screen.getByText(/purges in/i)).toBeInTheDocument();
  });

  it('invokes onRestoreSession when the Restore button is clicked', () => {
    const onRestoreSession = vi.fn();
    const archived = [
      {
        id: 'arch-1',
        name: 'Deleted yesterday',
        deleted_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        message_count: 4,
      },
    ];
    render(<Sidebar {...buildProps({ archivedSessions: archived, onRestoreSession })} />);
    // Expand the section first.
    fireEvent.click(screen.getByText(/Archived \(1\)/) as any);
    fireEvent.click(screen.getByRole('button', { name: /Restore/i }) as any);
    expect(onRestoreSession!).toHaveBeenCalledWith('arch-1');
  });

  it('disables the Restore button while the row is being restored', () => {
    const archived = [
      {
        id: 'arch-1',
        name: 'Deleted yesterday',
        deleted_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        message_count: 4,
      },
    ];
    render(
      <Sidebar
        {...buildProps({
          archivedSessions: archived,
          restoringSessionIds: new Set(['arch-1']),
        })}
      />,
    );
    fireEvent.click(screen.getByText(/Archived \(1\)/) as any);
    const btn = screen.getByRole('button', { name: /Restore/i });
    expect(btn!).toBeDisabled();
  });
});

describe('Sidebar — version footer (server-only in browser)', () => {
  // /api/health is mocked in the global beforeEach to return
  //   { version: 'test', gitHash: 'abc' }
  // In Electron the footer shows v{clientVersion} as primary with a
  // server-mismatch chip; in a plain browser the client and server are
  // the same artifact, so only the server version renders.

  it('opens the releases page when the version label is clicked', async () => {
    const onNavigate = vi.fn();
    render(<Sidebar {...buildProps({ onNavigate })} />);
    const serverVersion = await screen.findByRole('button', { name: 'vtest' });
    fireEvent.click(serverVersion as any);
    expect(onNavigate!).toHaveBeenCalledWith('releases');
  });

  it('shows ONLY the server version in a plain browser (no client v-prefix, no mismatch chip)', async () => {
    render(<Sidebar {...buildProps()} />);
    // Wait for the /api/health useEffect to land.
    const serverVersion = await screen.findByRole('button', { name: 'vtest' });
    expect(serverVersion!).toBeInTheDocument();
    // The mismatch chip is the only other place the literal "server v…"
    // appears — it MUST NOT render in the browser path.
    expect(screen.queryByText(/server v/)).not.toBeInTheDocument();
  });

  it('renders the build hash (server hash) as plain text in the browser', async () => {
    render(<Sidebar {...buildProps()} />);
    await waitFor(() => {
      expect(screen.getByText('abc')).toBeInTheDocument();
    });
    // No mismatch-style "server abc" chip should appear.
    expect(screen.queryByText(/server abc/)).not.toBeInTheDocument();
  });

  it('in Electron, keeps the client-primary line with the server-mismatch chip', async () => {
    const origElectronAPI = globalThis.window.electronAPI;
    globalThis.window.electronAPI = { isElectron: true };
    try {
      render(<Sidebar {...buildProps()} />);
      // useClientBuildVersion() returns 'unknown' in the test bundle (no
      // VITE_APP_VERSION baked in), so the primary line reads "vunknown".
      // The server returned "test" via the mocked fetch, so the chip
      // appears because the two values differ.
      await screen.findByText('vunknown');
      await screen.findByText(/server vtest/);
    } finally {
      if (origElectronAPI === undefined) {
        delete (globalThis as any).window.electronAPI;
      } else {
        globalThis.window.electronAPI = origElectronAPI;
      }
    }
  });
});

describe('Sidebar — reviewer agents are hidden from the agent list', () => {
  it('does not render the reviewer agent row', () => {
    const reviewerId = 'reviewer-agent';
    const props = buildProps({
      projects: [
        {
          id: PROJECT_ID,
          name: 'Test Project',
          color: '#22d3ee',
          agents: [
            { id: AGENT_ID, name: 'Primary Agent', color: '#22d3ee', role: 'lead', active: true },
            {
              id: reviewerId,
              name: 'PR Reviewer Bot',
              color: '#a78bfa',
              role: 'reviewer',
              active: true,
            },
          ],
        },
      ],
    });
    render(<Sidebar {...props} />);
    // Non-reviewer agent still renders.
    expect(screen.getByText('Primary Agent')).toBeInTheDocument();
    // The reviewer agent row is suppressed entirely (it runs as an in-session advisor).
    expect(screen.queryByText('PR Reviewer Bot')).not.toBeInTheDocument();
  });

  it('still shows "New session" for a non-reviewer agent in the same project', () => {
    const props = buildProps({
      projects: [
        {
          id: PROJECT_ID,
          name: 'Test Project',
          color: '#22d3ee',
          agents: [
            { id: AGENT_ID, name: 'Primary Agent', color: '#22d3ee', role: 'lead', active: true },
          ],
        },
      ],
    });
    render(<Sidebar {...props} />);
    expect(screen.getByRole('button', { name: 'New session' })).toBeInTheDocument();
  });
});

describe('Sidebar — project pages', () => {
  const projectPages = {
    projectId: PROJECT_ID,
    groups: [
      {
        key: 'planning',
        label: 'Planning',
        entries: [
          {
            key: 'qa',
            label: 'QA',
            icon: 'ClipboardCheck',
            screen: 'Qa',
            web: { view: 'qa', scoped: false },
          },
        ],
      },
    ],
    isActive: () => false,
    onOpen: vi.fn(),
  };

  it('lists the project pages below the agents in the sessions sidebar, not in Hub', () => {
    const { unmount } = render(<Sidebar {...buildProps({ content: 'sessions', projectPages })} />);
    expect(screen.getByTestId(`sidebar-project-pages-${PROJECT_ID}`)).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-nav-group-planning')).toHaveTextContent('Planning');
    // Below the agents.
    expect(
      screen
        .getByTestId(`sidebar-project-row-${PROJECT_ID}`)
        .compareDocumentPosition(screen.getByTestId(`sidebar-project-pages-${PROJECT_ID}`)) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    unmount();
    render(<Sidebar {...buildProps({ content: 'hub', projectPages })} />);
    expect(screen.queryByTestId(`sidebar-project-pages-${PROJECT_ID}`)).toBeNull();
  });

  it('lists no project page links or project switcher without pages', () => {
    render(
      <Sidebar
        {...buildProps({
          projects: buildProps().projects.map((p: any) => ({
            ...p,
            githubRepo: 'acme/test-project',
            awsEnabled: true,
          })),
        })}
      />,
    );
    for (const name of [
      'Board',
      'Epics',
      'QA',
      'Wiki',
      'Pulls',
      'Skills',
      'AWS',
      'Project Configuration',
      'Workflows',
      'Autopilot',
    ])
      expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByTestId(`sidebar-project-menu-${PROJECT_ID}`)).toBeNull();
    expect(screen.queryByTestId('sidebar-project-switcher')).toBeNull();
  });
});

describe('Sidebar follows the view', () => {
  const boardProps = {
    kanbanProjectId: PROJECT_ID,
    kanbanProjectName: 'Test Project',
    onKanbanSearchChange: vi.fn(),
    onKanbanSelectedEpicIdsChange: vi.fn(),
  };
  const expectNoSessions = () => {
    expect(screen.queryByTestId(`sidebar-project-row-${PROJECT_ID}`)).toBeNull();
    expect(screen.queryByTestId('sidebar-home-heading')).toBeNull();
    expect(screen.queryByText('Running task')).toBeNull();
  };

  it('Hub lists the personal destinations and no sessions', () => {
    render(<Sidebar {...buildProps({ content: 'hub', onOpenChat: vi.fn() })} />);
    expect(screen.getByTestId('sidebar-hub-panel')).toBeInTheDocument();
    for (const id of [
      'sidebar-home-server-agent',
      'sidebar-chat',
      'sidebar-home-todos',
      'sidebar-home-reminders',
      'sidebar-home-calendar',
      'sidebar-home-mail',
      'sidebar-home-server',
    ])
      expect(screen.getByTestId(id)).toBeInTheDocument();
    expect(screen.queryByTestId(`sidebar-project-row-${PROJECT_ID}`)).toBeNull();
  });

  it('Chat lists sessions without the Hub destinations', () => {
    render(<Sidebar {...buildProps({ content: 'sessions', onOpenChat: vi.fn() })} />);
    expect(screen.getByTestId(`sidebar-project-row-${PROJECT_ID}`)).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-home-heading')).toBeNull();
    expect(screen.queryByTestId('sidebar-home-todos')).toBeNull();
    expect(screen.queryByTestId('sidebar-chat')).toBeNull();
  });

  it('Chat lists sessions and no board or Changes panel', () => {
    render(<Sidebar {...buildProps({ content: 'sessions', ...boardProps })} />);
    expect(screen.getByTestId(`sidebar-project-row-${PROJECT_ID}`)).toBeInTheDocument();
    expect(screen.queryByTestId('kanban-sidebar-epics-panel')).toBeNull();
    expect(screen.queryByTestId('sidebar-code-changes')).toBeNull();
    expect(screen.queryByTestId('sidebar-code-rail')).toBeNull();
  });

  it('Board shows only the board panel', () => {
    render(<Sidebar {...buildProps({ content: 'board', ...boardProps })} />);
    expect(screen.getByTestId('kanban-sidebar-epics-panel')).toBeInTheDocument();
    expectNoSessions();
    expect(screen.getByTestId('sidebar-footer')).toBeInTheDocument();
  });

  it('Code with a desktop session shows only its Changes, Commits and All files', () => {
    const codeApi = {
      getState: vi.fn(async () => ({ shown: null, loaded: [], visible: true })),
      onState: vi.fn(() => () => {}),
      files: vi.fn(async () => ({ ok: true, entries: [], changes: 0 })),
      onFilesChanged: vi.fn(() => () => {}),
      onEditorState: vi.fn(() => () => {}),
      openFile: vi.fn(async () => ({ ok: true })),
    };
    render(
      <Sidebar
        {...buildProps({
          content: 'code-changes',
          codeFiles: {
            api: codeApi,
            session: { hubUrl: 'http://hub', projectId: PROJECT_ID, sessionId: 's-running' },
            reloadToken: 0,
            baseHint: null,
          },
        })}
      />,
    );
    const panel = screen.getByTestId('sidebar-code-changes');
    expect(within(panel).getByLabelText('Session changes')).toBeInTheDocument();
    expectNoSessions();
  });

  it('Code on the web gives the diff viewer a slot for its rail', () => {
    const codeRailRef = vi.fn();
    render(<Sidebar {...buildProps({ content: 'code-changes', codeRailRef })} />);
    const slot = screen.getByTestId('sidebar-code-rail');
    expect(codeRailRef).toHaveBeenCalledWith(slot);
    expectNoSessions();
  });

  it('Code with no session asks for one', () => {
    render(<Sidebar {...buildProps({ content: 'code-pick' })} />);
    expect(screen.getByTestId('sidebar-code-pick')).toHaveTextContent(
      'Pick a session from the top bar',
    );
    expectNoSessions();
  });
});

describe('Sidebar — retired Designs and outer-orchestration chrome', () => {
  it('does not render the standalone Designs module even when designs exist', () => {
    render(
      <Sidebar
        {...buildProps({
          designs: [{ id: 'd1', name: 'Landing mock' }],
          activeDesignId: 'd1',
          onSelectDesign: vi.fn(),
        })}
      />,
    );
    expect(screen.queryByText('Designs')).not.toBeInTheDocument();
    expect(screen.queryByText('Landing mock')).not.toBeInTheDocument();
  });

  it('does not render outer orchestration controls for an active chat session', () => {
    render(
      <Sidebar
        {...buildProps({
          currentView: 'chat',
          activeSessionId: 's-running',
          onOrchestrationSave: vi.fn(),
        })}
      />,
    );
    expect(screen.queryByText('Outer orchestration')).not.toBeInTheDocument();
  });
});

describe('Sidebar Chat link', () => {
  it('is hidden when chat is not available', () => {
    render(<Sidebar {...buildProps({ content: 'hub' })} />);
    expect(screen.queryByTestId('sidebar-chat')).toBeNull();
  });

  it('renders in Hub, opens the pane, and shows the unread badge', () => {
    const onOpenChat = vi.fn();
    render(<Sidebar {...buildProps({ content: 'hub', onOpenChat, chatUnread: 120 })} />);
    const link = screen.getByTestId('sidebar-chat');
    expect(link).toHaveTextContent(/^Chat/);
    expect(link).not.toHaveTextContent('Google');
    expect(link.previousElementSibling).toHaveTextContent('Server Agent');
    expect(screen.getByTestId('sidebar-chat-badge')).toHaveTextContent('99+');
    fireEvent.click(link);
    expect(onOpenChat).toHaveBeenCalledTimes(1);
  });

  it('omits the badge when nothing is unread', () => {
    render(<Sidebar {...buildProps({ content: 'hub', onOpenChat: vi.fn(), chatUnread: 0 })} />);
    expect(screen.getByTestId('sidebar-chat')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-chat-badge')).toBeNull();
  });
});

describe('Sidebar Google Chat link', () => {
  it('is hidden when Google Chat is not available', () => {
    render(
      <Sidebar {...buildProps({ content: 'hub', onOpenChat: vi.fn(), googleChatUnread: 4 })} />,
    );
    expect(screen.queryByTestId('sidebar-google-chat')).toBeNull();
  });

  it('sits right after Chat, opens its own page, and keeps its own badge', () => {
    const onNavigate = vi.fn();
    render(
      <Sidebar
        {...buildProps({
          content: 'hub',
          onOpenChat: vi.fn(),
          onNavigate,
          chatUnread: 2,
          googleChatAvailable: true,
          googleChatUnread: 7,
        })}
      />,
    );
    const link = screen.getByTestId('sidebar-google-chat');
    expect(link).toHaveTextContent(/^Google Chat/);
    expect(link.previousElementSibling).toBe(screen.getByTestId('sidebar-chat'));
    expect(screen.getByTestId('sidebar-chat-badge')).toHaveTextContent('2');
    expect(screen.getByTestId('sidebar-google-chat-badge')).toHaveTextContent('7');
    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledWith('hub', 'google-chat');
  });

  it('is the active row on the Google Chat page, not Chat', () => {
    render(
      <Sidebar
        {...buildProps({
          content: 'hub',
          onOpenChat: vi.fn(),
          googleChatAvailable: true,
          currentView: 'hub',
          hubPane: 'google-chat',
        })}
      />,
    );
    expect(screen.getByTestId('sidebar-google-chat').className).toContain('bg-gray-800 text-white');
    expect(screen.getByTestId('sidebar-chat').className).not.toContain('bg-gray-800 text-white');
  });
});

describe('Sidebar organization sections', () => {
  const org = {
    id: 'org-1',
    serverId: 'server-1',
    name: 'Acme',
    role: 'Owner' as const,
    canManage: true,
  };

  beforeEach(() => {
    vi.spyOn(api.organizations, 'list').mockResolvedValue({ organizations: [org] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists the active project only and scopes the organization to it', async () => {
    const other = {
      id: 'org-2',
      serverId: 'server-1',
      name: 'Beta',
      role: 'Owner' as const,
      canManage: true,
    };
    vi.spyOn(api.organizations, 'list').mockResolvedValue({ organizations: [other, org] });
    vi.spyOn(api.organizations, 'linked').mockImplementation(async (id: string) => ({
      projects: id === 'org-1' ? [{ id: PROJECT_ID, name: 'Test Project' }] : [],
    }));
    const projects = [
      ...buildProps().projects,
      {
        id: 'proj-2',
        name: 'Other Project',
        color: '#a78bfa',
        agents: [{ id: 'agent-3', name: 'Other Agent', color: '#a78bfa', active: true }],
      },
    ];
    const onSelectOrganization = vi.fn();
    const view = render(<Sidebar {...buildProps({ projects, onSelectOrganization })} />);

    await waitFor(() => expect(onSelectOrganization).toHaveBeenCalledWith('org-1'));
    expect(localStorage.getItem('sidebarSelectedOrganization')).toBe('org-1');
    expect(await screen.findByTestId('sidebar-org-agents-heading')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-org-switch')).not.toBeInTheDocument();
    expect(screen.getByTestId(`sidebar-project-row-${PROJECT_ID}`)).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-project-row-proj-2')).not.toBeInTheDocument();

    // Switching projects in the top bar makes another agent active.
    view.rerender(
      <Sidebar {...buildProps({ projects, onSelectOrganization, activeAgentId: 'agent-3' })} />,
    );
    await waitFor(() => expect(onSelectOrganization).toHaveBeenLastCalledWith('independent'));
    expect(screen.getByTestId('sidebar-project-row-proj-2')).toBeInTheDocument();
    expect(screen.queryByTestId(`sidebar-project-row-${PROJECT_ID}`)).not.toBeInTheDocument();
  });

  it('has no standalone Organization Settings footer button', async () => {
    vi.spyOn(api.organizations, 'linked').mockResolvedValue({
      projects: [{ id: PROJECT_ID, name: 'Test Project' }],
    });
    render(<Sidebar {...buildProps()} />);

    expect(await screen.findByTestId('sidebar-org-agents-heading')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-org-settings-org-1')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Organization Settings' })).not.toBeInTheDocument();
  });

  it('shows an unlinked project without organization agents', async () => {
    vi.spyOn(api.organizations, 'linked').mockResolvedValue({ projects: [] });
    render(<Sidebar {...buildProps()} />);

    await waitFor(() =>
      expect(localStorage.getItem('sidebarSelectedOrganization')).toBe('independent'),
    );
    expect(screen.getByTestId(`sidebar-project-row-${PROJECT_ID}`)).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-org-agents-heading')).not.toBeInTheDocument();
  });

  it('opens the latest chat for an organization agent', async () => {
    vi.spyOn(api.organizations, 'linked').mockResolvedValue({
      projects: [{ id: PROJECT_ID, name: 'Test Project' }],
    });
    vi.spyOn(api.organizationAgents, 'list').mockResolvedValue({
      agents: [
        {
          id: 'oa-1',
          name: 'Dispatch',
          engine: 'claude-code',
          organizationScope: { enabled: true, projects: 'all-linked', tools: ['projects:read'] },
        },
      ],
    });
    const startChat = vi.spyOn(api.organizationAgents, 'startChat');
    vi.spyOn(api.organizationAgents, 'chats').mockResolvedValue({
      sessions: [
        {
          id: 'chat-1',
          name: 'Earlier',
          agentId: 'oa-1',
          agentName: 'Dispatch',
          agentAvailable: true,
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
        {
          id: 'chat-2',
          name: 'Latest',
          agentId: 'oa-1',
          agentName: 'Dispatch',
          agentAvailable: true,
          createdAt: '2026-10-02T00:00:00.000Z',
          updatedAt: '2026-10-02T00:00:00.000Z',
        },
      ],
    });
    const onOpenOrganizationChat = vi.fn();
    render(<Sidebar {...buildProps({ onOpenOrganizationChat })} />);

    const agent = await screen.findByTestId('sidebar-org-agent-oa-1');
    expect(agent).toHaveTextContent('Dispatch');
    expect(agent.compareDocumentPosition(screen.getByTestId('sidebar-org-projects-heading'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    fireEvent.click(agent);
    await waitFor(() =>
      expect(onOpenOrganizationChat).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-1',
          organizationName: 'Acme',
          agentId: 'oa-1',
          sessionId: 'chat-2',
        }),
      ),
    );
    expect(startChat).not.toHaveBeenCalled();
  });

  function pendingOrganizationHistory() {
    vi.spyOn(api.organizations, 'linked').mockResolvedValue({
      projects: [{ id: PROJECT_ID, name: 'Test Project' }],
    });
    vi.spyOn(api.organizationAgents, 'list').mockResolvedValue({
      agents: [
        {
          id: 'oa-1',
          name: 'Dispatch',
          engine: 'claude-code',
          organizationScope: { enabled: true, projects: 'all-linked', tools: ['projects:read'] },
        },
      ],
    });
    const startChat = vi
      .spyOn(api.organizationAgents, 'startChat')
      .mockResolvedValue({ session: { id: 'fresh' } } as any);
    let resolveHistory: (value: any) => void = () => {};
    vi.spyOn(api.organizationAgents, 'chats').mockReturnValue(
      new Promise((resolve) => {
        resolveHistory = resolve;
      }) as any,
    );
    return { startChat, resolveHistory: (v: any) => resolveHistory(v) };
  }

  it('does not open or start an organization chat after the Sidebar unmounts', async () => {
    const { startChat, resolveHistory } = pendingOrganizationHistory();
    const onOpenOrganizationChat = vi.fn();
    const { unmount } = render(<Sidebar {...buildProps({ onOpenOrganizationChat })} />);
    fireEvent.click(await screen.findByTestId('sidebar-org-agent-oa-1'));
    unmount();
    resolveHistory({ sessions: [] });
    await new Promise((r) => setTimeout(r, 20));
    expect(startChat).not.toHaveBeenCalled();
    expect(onOpenOrganizationChat).not.toHaveBeenCalled();
  });

  it('does not open or start an organization chat after the connection changes', async () => {
    const { startChat, resolveHistory } = pendingOrganizationHistory();
    const onOpenOrganizationChat = vi.fn();
    render(<Sidebar {...buildProps({ onOpenOrganizationChat })} />);
    fireEvent.click(await screen.findByTestId('sidebar-org-agent-oa-1'));
    saveConnectionConfig({ mode: 'remote', remoteUrl: 'https://other.example.com' });
    resolveHistory({ sessions: [] });
    await new Promise((r) => setTimeout(r, 20));
    expect(startChat).not.toHaveBeenCalled();
    expect(onOpenOrganizationChat).not.toHaveBeenCalled();
  });
});

describe('Sidebar — pinned sessions', () => {
  const rows = [
    { id: 's-new', name: 'Newest' },
    { id: 's-mid', name: 'Middle' },
    { id: 's-old', name: 'Oldest', pinned_at: '2026-01-01 00:00:00' },
  ];

  it('lists pinned sessions first with a pin marker', () => {
    render(<Sidebar {...buildProps({ sessions: rows, activeTaskSessionIds: {} })} />);
    const list = screen.getByTestId('agent-sessions-list');
    const names = within(list)
      .getAllByText(/Newest|Middle|Oldest/)
      .map((el) => el.textContent);
    expect(names).toEqual(['Oldest', 'Newest', 'Middle']);
    expect(within(list).getByTestId('session-pinned-icon-s-old')).toBeInTheDocument();
    expect(within(list).queryByTestId('session-pinned-icon-s-new')).not.toBeInTheDocument();
  });

  it('drops a live-unpinned session back to its recency slot', () => {
    const serverOrdered = [
      {
        id: 's-old',
        name: 'Oldest',
        updated_at: '2026-01-01 00:00:00',
        pinned_at: '2026-01-05 00:00:00',
      },
      { id: 's-new', name: 'Newest', updated_at: '2026-01-03 00:00:00' },
      { id: 's-mid', name: 'Middle', updated_at: '2026-01-02 00:00:00' },
    ];
    const { rerender } = render(
      <Sidebar {...buildProps({ sessions: serverOrdered, activeTaskSessionIds: {} })} />,
    );
    const unpinned = serverOrdered.map((r) => (r.id === 's-old' ? { ...r, pinned_at: null } : r));
    rerender(<Sidebar {...buildProps({ sessions: unpinned, activeTaskSessionIds: {} })} />);
    const names = within(screen.getByTestId('agent-sessions-list'))
      .getAllByText(/Newest|Middle|Oldest/)
      .map((el) => el.textContent);
    expect(names).toEqual(['Newest', 'Middle', 'Oldest']);
  });

  it('toggles the pin from the hover control', () => {
    const onTogglePinSession = vi.fn();
    render(
      <Sidebar {...buildProps({ sessions: rows, activeTaskSessionIds: {}, onTogglePinSession })} />,
    );
    const list = screen.getByTestId('agent-sessions-list');
    fireEvent.mouseEnter(within(list).getByText('Newest').closest('.group') as Element);
    fireEvent.click(screen.getByTestId('session-pin-toggle-s-new'));
    expect(onTogglePinSession).toHaveBeenCalledWith('s-new', true);

    fireEvent.mouseEnter(within(list).getByText('Oldest').closest('.group') as Element);
    const unpin = screen.getByTestId('session-pin-toggle-s-old');
    expect(unpin).toHaveAttribute('title', 'Unpin session');
    fireEvent.click(unpin);
    expect(onTogglePinSession).toHaveBeenCalledWith('s-old', false);
  });
});

describe('Sidebar session folders', () => {
  const rows = [
    { id: 's-a', name: 'Alpha' },
    { id: 's-b', name: 'Bravo' },
    { id: 's-c', name: 'Charlie' },
  ];
  const folder = (id: string, name: string, position: number) => ({
    id,
    agentId: AGENT_ID,
    name,
    position,
    createdAt: '2026-01-01 00:00:00',
  });
  const listing = {
    folders: [folder('f-infra', 'Infra', 0), folder('f-empty', 'Empty', 1)],
    assignments: { 's-b': 'f-infra' },
  };
  const folderHandlers = () => ({
    onLoadSessionFolders: vi.fn(),
    onCreateSessionFolder: vi.fn().mockResolvedValue(folder('f-new', 'New', 2)),
    onRenameSessionFolder: vi.fn(),
    onDeleteSessionFolder: vi.fn(),
    onMoveSessionToFolder: vi.fn(),
  });

  beforeEach(() => localStorage.clear());

  it('renders filed sessions inside their folder and the rest below', () => {
    render(
      <Sidebar
        {...buildProps({
          sessions: rows,
          activeTaskSessionIds: {},
          sessionFoldersByAgentId: { [AGENT_ID]: listing },
          ...folderHandlers(),
        })}
      />,
    );
    const infra = screen.getByTestId('session-folder-f-infra');
    expect(within(infra).getByText('Bravo')).toBeInTheDocument();
    expect(within(infra).queryByText('Alpha')).toBeNull();
    expect(screen.getByTestId('session-folder-f-empty')).toBeInTheDocument();
    const list = screen.getByTestId('agent-sessions-list');
    const names = within(list)
      .getAllByText(/Alpha|Bravo|Charlie/)
      .map((el) => el.textContent);
    expect(names).toEqual(['Bravo', 'Alpha', 'Charlie']);
  });

  it('collapses a folder and hides folder controls without handlers', () => {
    const { unmount } = render(
      <Sidebar
        {...buildProps({
          sessions: rows,
          activeTaskSessionIds: {},
          sessionFoldersByAgentId: { [AGENT_ID]: listing },
          ...folderHandlers(),
        })}
      />,
    );
    fireEvent.click(screen.getByTestId('session-folder-toggle-f-infra'));
    expect(screen.queryByText('Bravo')).toBeNull();
    unmount();

    render(
      <Sidebar
        {...buildProps({
          sessions: rows,
          activeTaskSessionIds: {},
          sessionFoldersByAgentId: { [AGENT_ID]: listing },
        })}
      />,
    );
    expect(screen.queryByTestId('session-folder-f-infra')).toBeNull();
    expect(screen.getByText('Bravo')).toBeInTheDocument();
    expect(screen.queryByTestId(`session-folder-new-${AGENT_ID}`)).toBeNull();
  });

  it('moves a session through the hover menu and creates folders', async () => {
    const handlers = folderHandlers();
    render(
      <Sidebar
        {...buildProps({
          sessions: rows,
          activeTaskSessionIds: {},
          sessionFoldersByAgentId: { [AGENT_ID]: listing },
          ...handlers,
        })}
      />,
    );
    expect(handlers.onLoadSessionFolders).toHaveBeenCalledWith(AGENT_ID);

    const list = screen.getByTestId('agent-sessions-list');
    fireEvent.mouseEnter(within(list).getByText('Alpha').closest('.group') as Element);
    fireEvent.click(screen.getByTestId('session-folder-move-s-a'));
    const menu = screen.getByTestId('session-folder-menu-s-a');
    fireEvent.click(within(menu).getByText('Infra'));
    expect(handlers.onMoveSessionToFolder).toHaveBeenCalledWith(AGENT_ID, 's-a', 'f-infra');

    // Filed session offers "Remove from folder".
    fireEvent.mouseEnter(within(list).getByText('Bravo').closest('.group') as Element);
    fireEvent.click(screen.getByTestId('session-folder-move-s-b'));
    fireEvent.click(
      within(screen.getByTestId('session-folder-menu-s-b')).getByText('Remove from folder'),
    );
    expect(handlers.onMoveSessionToFolder).toHaveBeenCalledWith(AGENT_ID, 's-b', null);

    // New folder from the menu creates it and files the session.
    fireEvent.mouseEnter(within(list).getByText('Charlie').closest('.group') as Element);
    fireEvent.click(screen.getByTestId('session-folder-move-s-c'));
    fireEvent.click(within(screen.getByTestId('session-folder-menu-s-c')).getByText(/New folder/));
    const input = screen.getByTestId('session-folder-menu-new-input-s-c');
    fireEvent.change(input, { target: { value: 'New' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(handlers.onCreateSessionFolder).toHaveBeenCalledWith(AGENT_ID, 'New');
    await waitFor(() =>
      expect(handlers.onMoveSessionToFolder).toHaveBeenCalledWith(AGENT_ID, 's-c', 'f-new'),
    );

    // "+ New Folder" under the list.
    fireEvent.click(screen.getByTestId(`session-folder-new-${AGENT_ID}`));
    const newInput = screen.getByTestId(`session-folder-new-input-${AGENT_ID}`);
    fireEvent.change(newInput, { target: { value: 'Ops' } });
    fireEvent.keyDown(newInput, { key: 'Enter' });
    expect(handlers.onCreateSessionFolder).toHaveBeenCalledWith(AGENT_ID, 'Ops');
  });

  it('renames and deletes a folder', () => {
    const handlers = folderHandlers();
    render(
      <Sidebar
        {...buildProps({
          sessions: rows,
          activeTaskSessionIds: {},
          sessionFoldersByAgentId: { [AGENT_ID]: listing },
          ...handlers,
        })}
      />,
    );
    fireEvent.click(screen.getByTestId('session-folder-rename-f-infra'));
    const input = screen.getByTestId('session-folder-rename-input-f-infra');
    fireEvent.change(input, { target: { value: 'Platform' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(handlers.onRenameSessionFolder).toHaveBeenCalledWith(AGENT_ID, 'f-infra', 'Platform');

    fireEvent.click(screen.getByTestId('session-folder-delete-f-empty'));
    expect(handlers.onDeleteSessionFolder).toHaveBeenCalledWith(AGENT_ID, 'f-empty');
  });
});

describe('Sidebar — selected project only, agents nest their run locations', () => {
  const agentProject = (id: string, agents: Array<[string, string]>) => ({
    id,
    name: `Project ${id}`,
    color: '#22d3ee',
    agents: agents.map(([agentId, name]) => ({ id: agentId, name, color: '#fff', active: true })),
  });
  const threeProjects = [
    agentProject('p1', [['a1', 'Alpha Dev']]),
    agentProject('p2', [
      ['b1', 'Beta Dev'],
      ['b2', 'Beta Docs'],
    ]),
    agentProject('p3', [['c1', 'Gamma Dev']]),
  ];
  const onMac = (id: string, name: string, machine = 'mac', machineName = 'Ryan Mac') => ({
    id,
    name,
    runner_kind: 'desktop',
    runner_machine_id: machine,
    runner_machine_name: machineName,
  });
  const agentHeaders = () => screen.getAllByLabelText(/^(Collapse|Expand) .* sessions$/);
  let spies: Array<{ mockRestore: () => void }> = [];
  beforeEach(() => {
    spies = [
      vi.spyOn(api, 'getProjectDesktopRunners').mockResolvedValue({
        runners: [{ machineId: 'mac', machineName: 'Ryan Mac', linked: true }],
      }),
    ];
  });
  afterEach(() => spies.forEach((s) => s.mockRestore()));

  it('renders only the project picked in the switcher and swaps without a reload', () => {
    const props = buildProps({
      projects: threeProjects,
      activeAgentId: 'a1',
      selectedProjectId: 'p2',
      sessionsByAgentId: {},
    });
    const view = render(<Sidebar {...props} />);
    expect(screen.getByTestId('sidebar-project-row-p2')).toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-project-row-p1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-project-row-p3')).not.toBeInTheDocument();
    expect(screen.getByText('Beta Dev')).toBeInTheDocument();
    expect(screen.getByText('Beta Docs')).toBeInTheDocument();
    expect(screen.queryByText('Alpha Dev')).not.toBeInTheDocument();
    expect(screen.queryByText('Gamma Dev')).not.toBeInTheDocument();

    view.rerender(<Sidebar {...props} selectedProjectId="p3" />);
    expect(screen.getByText('Gamma Dev')).toBeInTheDocument();
    expect(screen.queryByText('Beta Dev')).not.toBeInTheDocument();
    expect(agentHeaders()).toHaveLength(1);
  });

  it('shows each agent once with its own Cloud and machine sections and routes each +', async () => {
    const onNewSession = vi.fn();
    render(
      <Sidebar
        {...buildProps({
          onNewSession,
          sessionsByAgentId: {
            [AGENT_ID]: [{ id: 'p-cloud', name: 'Primary cloud' }, onMac('p-mac', 'Primary mac')],
            [OTHER_AGENT_ID]: [
              { id: 's-cloud', name: 'Secondary cloud' },
              onMac('s-mac', 'Secondary mac'),
            ],
          },
        })}
      />,
    );
    fireEvent.click(screen.getByLabelText('Expand Secondary Agent sessions'));
    expect(agentHeaders()).toHaveLength(2);
    expect(screen.getAllByText('Primary Agent')).toHaveLength(1);
    expect(screen.getAllByText('Secondary Agent')).toHaveLength(1);
    expect(screen.getAllByTestId('agent-sessions-list')).toHaveLength(2);
    expect(screen.getAllByTestId(`session-actions-${AGENT_ID}`)).toHaveLength(1);

    const primaryMac = await screen.findByTestId(`session-section-${AGENT_ID}-machine:mac`);
    const primaryCloud = screen.getByTestId(`session-section-${AGENT_ID}-cloud`);
    const secondaryMac = screen.getByTestId(`session-section-${OTHER_AGENT_ID}-machine:mac`);
    const secondaryCloud = screen.getByTestId(`session-section-${OTHER_AGENT_ID}-cloud`);
    expect(within(primaryCloud).getByText('Primary cloud')).toBeInTheDocument();
    expect(within(primaryMac).getByText('Primary mac')).toBeInTheDocument();
    expect(within(secondaryCloud).getByText('Secondary cloud')).toBeInTheDocument();
    expect(within(secondaryMac).getByText('Secondary mac')).toBeInTheDocument();
    for (const section of [primaryCloud, primaryMac]) {
      expect(within(section).queryByText(/^Secondary/)).not.toBeInTheDocument();
    }
    for (const section of [secondaryCloud, secondaryMac]) {
      expect(within(section).queryByText(/^Primary/)).not.toBeInTheDocument();
    }
    for (const name of ['Primary cloud', 'Primary mac', 'Secondary cloud', 'Secondary mac']) {
      expect(screen.getAllByText(name)).toHaveLength(1);
    }

    const plus = (section: HTMLElement, label: string) =>
      act(async () =>
        fireEvent.click(within(section).getByRole('button', { name: `New session in ${label}` })),
      );
    await plus(secondaryMac, 'Ryan Mac');
    expect(onNewSession).toHaveBeenLastCalledWith(OTHER_AGENT_ID, {
      runner: { kind: 'desktop', machineId: 'mac' },
    });
    await plus(secondaryCloud, 'Cloud');
    expect(onNewSession).toHaveBeenLastCalledWith(OTHER_AGENT_ID);
    await plus(primaryMac, 'Ryan Mac');
    expect(onNewSession).toHaveBeenLastCalledWith(AGENT_ID, {
      runner: { kind: 'desktop', machineId: 'mac' },
    });
    await plus(primaryCloud, 'Cloud');
    expect(onNewSession).toHaveBeenLastCalledWith(AGENT_ID);
  });

  it("lists a linked project's local agent inside its Hub agent's row, never twice", async () => {
    codeModeFlags.localUi = true;
    const hubDev = 'hub~0123456789ab~dev';
    const onNewSession = vi.fn();
    const onExpandAgent = vi.fn();
    const onFocusSession = vi.fn();
    const onRestoreSession = vi.fn();
    const onLoadSessionFolders = vi.fn();
    const onMoveSessionToFolder = vi.fn();
    const localFolder = {
      id: 'f-local',
      agentId: 'dev',
      name: 'Local folder',
      position: 0,
      createdAt: '2026-01-01 00:00:00',
    };
    render(
      <Sidebar
        {...buildProps({
          onLoadSessionFolders,
          onMoveSessionToFolder,
          onCreateSessionFolder: vi.fn(),
          onRenameSessionFolder: vi.fn(),
          onDeleteSessionFolder: vi.fn(),
          sessionFoldersByAgentId: {
            [hubDev]: { folders: [], assignments: {} },
            dev: { folders: [localFolder], assignments: {} },
          },
          onNewSession,
          onExpandAgent,
          onFocusSession,
          onRestoreSession,
          restoringSessionIds: new Set(),
          archivedSessionsByAgentId: {
            dev: [{ id: 'l-old', name: 'Old local work', deleted_at: new Date().toISOString() }],
          },
          activeAgentId: 'dev',
          loadedSessionsAgentId: null,
          loadedArchivedAgentId: null,
          projects: [
            {
              id: PROJECT_ID,
              name: 'Linked',
              color: '#fff',
              remoteLink: { gateway: true },
              agents: [
                { id: hubDev, name: 'Dev', active: true },
                { id: 'dev', name: 'Dev', active: true, local: true },
                { id: 'scratch', name: 'Scratch', active: true, local: true },
              ],
            },
          ],
          sessionsByAgentId: {
            [hubDev]: [{ id: 'h1', name: 'Hub work' }],
            dev: [{ id: 'l1', name: 'Local work' }],
          },
        })}
      />,
    );
    expect(screen.getAllByText('Dev')).toHaveLength(1);
    expect(screen.getByText('Scratch')).toBeInTheDocument();
    const local = await screen.findByTestId(`session-section-${hubDev}-local`);
    expect(within(local).getByText('Local work')).toBeInTheDocument();
    // Only the local session carries the Local badge.
    expect(screen.getByTestId('session-local-badge-l1').getAttribute('title')).toMatch(
      /stays on this computer until you Finalize it/,
    );
    expect(screen.queryByTestId('session-local-badge-h1')).not.toBeInTheDocument();
    expect(
      within(screen.getByTestId(`session-section-${hubDev}-cloud`)).getByText('Hub work'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('session-section-dev-local')).not.toBeInTheDocument();
    await act(async () =>
      fireEvent.click(within(local).getByRole('button', { name: 'New session in Local' })),
    );
    expect(onNewSession).toHaveBeenLastCalledWith('dev', { place: 'local' });
    fireEvent.click(within(local).getByText('Local work'));
    expect(onFocusSession).toHaveBeenLastCalledWith('dev', 'l1');
    fireEvent.click(
      within(screen.getByTestId(`session-section-${hubDev}-cloud`)).getByText('Hub work'),
    );
    expect(onFocusSession).toHaveBeenLastCalledWith(hubDev, 'h1');
    // Local sessions are filed in the local agent's folders.
    expect(onLoadSessionFolders).toHaveBeenCalledWith('dev');
    expect(within(local).getByTestId('session-folder-f-local')).toBeInTheDocument();
    fireEvent.mouseEnter(within(local).getByText('Local work').closest('.group') as Element);
    fireEvent.click(screen.getByTestId('session-folder-move-l1'));
    fireEvent.click(within(screen.getByTestId('session-folder-menu-l1')).getByText('Local folder'));
    expect(onMoveSessionToFolder).toHaveBeenCalledWith('dev', 'l1', 'f-local');
    // The local agent has no row of its own, so its archived sessions recover here.
    const archived = screen.getByTestId('archived-sessions-section');
    fireEvent.click(within(archived).getByText(/Archived \(1\)/));
    expect(within(archived).getByText('Old local work')).toBeInTheDocument();
    fireEvent.click(within(archived).getByTitle('Restore session'));
    expect(onRestoreSession).toHaveBeenCalledWith('l-old');
    fireEvent.click(screen.getByLabelText('Expand Scratch sessions'));
    expect(screen.getByTestId('session-section-scratch-local')).toBeInTheDocument();
    expect(screen.queryByTestId('session-section-scratch-cloud')).not.toBeInTheDocument();
  });

  const linkedProject = (hubDev: string) => ({
    id: PROJECT_ID,
    name: 'Linked',
    color: '#fff',
    remoteLink: { gateway: true },
    agents: [
      { id: hubDev, name: 'Dev', active: true },
      { id: 'dev', name: 'Dev', active: true, local: true },
    ],
  });

  it("loads the local agent's sessions and folders when its Hub row opens by itself", () => {
    codeModeFlags.localUi = true;
    const hubDev = 'hub~0123456789ab~dev';
    const onExpandAgent = vi.fn();
    const onLoadSessionFolders = vi.fn();
    render(
      <Sidebar
        {...buildProps({
          onExpandAgent,
          onLoadSessionFolders,
          activeAgentId: hubDev,
          loadedSessionsAgentId: hubDev,
          loadedArchivedAgentId: hubDev,
          projects: [linkedProject(hubDev)],
          sessionsByAgentId: {},
        })}
      />,
    );
    expect(onExpandAgent).toHaveBeenCalledWith('dev');
    expect(onLoadSessionFolders).toHaveBeenCalledWith('dev');
    expect(onLoadSessionFolders).toHaveBeenCalledWith(hubDev);
  });

  it('loads the Hub agent of a row opened because its local agent is active', () => {
    codeModeFlags.localUi = true;
    const hubDev = 'hub~0123456789ab~dev';
    const onExpandAgent = vi.fn();
    render(
      <Sidebar
        {...buildProps({
          onExpandAgent,
          activeAgentId: 'dev',
          loadedSessionsAgentId: 'dev',
          loadedArchivedAgentId: 'dev',
          projects: [linkedProject(hubDev)],
          sessionsByAgentId: {},
        })}
      />,
    );
    expect(onExpandAgent).toHaveBeenCalledWith(hubDev);
    expect(onExpandAgent).toHaveBeenCalledWith('dev');
  });

  it('opens the Hub row of the active local agent once the projects arrive', () => {
    codeModeFlags.localUi = true;
    const hubDev = 'hub~0123456789ab~dev';
    const onExpandAgent = vi.fn();
    const props = buildProps({
      onExpandAgent,
      activeAgentId: 'dev',
      loadedSessionsAgentId: null,
      loadedArchivedAgentId: null,
      projects: [],
      sessionsByAgentId: { dev: [{ id: 'l1', name: 'Local work' }] },
    });
    const view = render(<Sidebar {...props} />);
    view.rerender(<Sidebar {...props} projects={[linkedProject(hubDev)]} />);
    expect(screen.getByLabelText('Collapse Dev sessions')).toBeInTheDocument();
    expect(
      within(screen.getByTestId(`session-section-${hubDev}-local`)).getByText('Local work'),
    ).toBeInTheDocument();
    expect(onExpandAgent).toHaveBeenCalledWith(hubDev);

    // Collapsing it sticks across later renders.
    fireEvent.click(screen.getByLabelText('Collapse Dev sessions'));
    view.rerender(<Sidebar {...props} projects={[linkedProject(hubDev)]} />);
    expect(screen.getByLabelText('Expand Dev sessions')).toBeInTheDocument();
  });

  it('keeps every agent on its own row outside the desktop app', () => {
    const hubDev = 'hub~0123456789ab~dev';
    const onExpandAgent = vi.fn();
    render(
      <Sidebar
        {...buildProps({
          onExpandAgent,
          activeAgentId: 'dev',
          loadedSessionsAgentId: null,
          loadedArchivedAgentId: null,
          projects: [linkedProject(hubDev)],
          sessionsByAgentId: { dev: [{ id: 'l1', name: 'Local work' }] },
        })}
      />,
    );
    expect(screen.getAllByText('Dev')).toHaveLength(2);
    expect(screen.getByText('Local work')).toBeInTheDocument();
    expect(screen.queryByTestId(`session-section-${hubDev}-local`)).not.toBeInTheDocument();
    expect(onExpandAgent).not.toHaveBeenCalledWith('dev');
  });

  it("clears the local agent's sessions with the Hub agent's from the merged row", async () => {
    codeModeFlags.localUi = true;
    const hubDev = 'hub~0123456789ab~dev';
    const onClearAllSessions = vi.fn().mockResolvedValue(undefined);
    render(
      <Sidebar
        {...buildProps({
          onClearAllSessions,
          activeAgentId: hubDev,
          loadedSessionsAgentId: null,
          loadedArchivedAgentId: null,
          projects: [linkedProject(hubDev)],
          sessionsByAgentId: {
            [hubDev]: [{ id: 'h1', name: 'Hub work' }],
            dev: [{ id: 'l1', name: 'Local work' }],
          },
        })}
      />,
    );
    fireEvent.click(screen.getByTestId(`session-clear-all-${hubDev}`));
    expect(screen.getByText(/Delete all 2 sessions/)).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByText('Delete All')));
    expect(onClearAllSessions.mock.calls).toEqual([['dev'], [hubDev]]);
  });

  it('still clears Local sessions when the Hub refuses, and says what failed', async () => {
    codeModeFlags.localUi = true;
    const hubDev = 'hub~0123456789ab~dev';
    const onClearAllSessions = vi.fn(async (id: string) => {
      if (id === hubDev) throw new Error('hub.example.com is unreachable.');
    });
    const showToast = vi.fn();
    render(
      <Sidebar
        {...buildProps({
          onClearAllSessions,
          showToast,
          activeAgentId: hubDev,
          loadedSessionsAgentId: null,
          loadedArchivedAgentId: null,
          projects: [linkedProject(hubDev)],
          sessionsByAgentId: {
            [hubDev]: [{ id: 'h1', name: 'Hub work' }],
            dev: [{ id: 'l1', name: 'Local work' }],
          },
        })}
      />,
    );
    fireEvent.click(screen.getByTestId(`session-clear-all-${hubDev}`));
    await act(async () => fireEvent.click(screen.getByText('Delete All')));
    expect(onClearAllSessions).toHaveBeenCalledWith('dev');
    expect(showToast).toHaveBeenCalledWith(
      'Some sessions were not deleted. Hub: hub.example.com is unreachable.',
      'error',
      6000,
    );
  });

  it('marks Epic mode sessions with an icon and no longer lists running epics', async () => {
    const getEpics = vi.spyOn(api, 'getEpics').mockResolvedValue([
      {
        id: 'epic-1',
        name: 'Running epic',
        manager_state: 'orchestrating',
        manager_agent_id: AGENT_ID,
      },
    ] as any);
    try {
      render(
        <Sidebar
          {...buildProps({
            sessionsByAgentId: {
              [AGENT_ID]: [
                { id: 'scope', name: 'Plan the launch', session_mode: 'scoping' },
                { id: 'chat', name: 'Plain chat' },
              ],
            },
          })}
        />,
      );
      await screen.findByTestId(`session-section-${AGENT_ID}-machine:mac`);
      expect(screen.getByTestId('session-epic-icon-scope')).toHaveAttribute('title', 'Epic mode');
      expect(screen.queryByTestId('session-epic-icon-chat')).not.toBeInTheDocument();
      expect(screen.queryByText('Running epic')).not.toBeInTheDocument();
      expect(getEpics).not.toHaveBeenCalled();
    } finally {
      getEpics.mockRestore();
    }
  });

  it('keeps an offline machine section with its reason and refuses to create there', async () => {
    const onNewSession = vi.fn();
    render(
      <Sidebar
        {...buildProps({
          onNewSession,
          sessionsByAgentId: {
            [AGENT_ID]: [onMac('pc-chat', 'PC chat', 'pc', 'Office PC')],
          },
        })}
      />,
    );
    const pc = await screen.findByTestId(`session-section-${AGENT_ID}-machine:pc`);
    expect(within(pc).getByText('Offline: Office PC is not connected')).toBeInTheDocument();
    expect(within(pc).getByText('PC chat')).toBeInTheDocument();
    fireEvent.click(within(pc).getByRole('button', { name: 'New session in Office PC' }));
    expect(onNewSession).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('agent-sessions-list')).getByRole('alert')).toHaveTextContent(
      'not connected',
    );
  });

  it('shows a single Local section per agent for a project on this computer only', async () => {
    codeModeFlags.localUi = true;
    const onNewSession = vi.fn();
    render(
      <Sidebar
        {...buildProps({
          onNewSession,
          sessionsByAgentId: { [AGENT_ID]: [{ id: 'l1', name: 'Local one' }] },
        })}
      />,
    );
    fireEvent.click(screen.getByLabelText('Expand Secondary Agent sessions'));
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual([
      'Local',
      'Local',
    ]);
    const secondaryLocal = screen.getByTestId(`session-section-${OTHER_AGENT_ID}-local`);
    await act(async () =>
      fireEvent.click(within(secondaryLocal).getByRole('button', { name: 'New session in Local' })),
    );
    expect(onNewSession).toHaveBeenCalledWith(OTHER_AGENT_ID);
    expect(api.getProjectDesktopRunners).not.toHaveBeenCalled();
  });
});
