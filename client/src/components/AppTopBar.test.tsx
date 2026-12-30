import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AppTopBar from './AppTopBar';

const api = vi.hoisted(() => ({
  getProjectAutonomy: vi.fn(),
  pauseProject: vi.fn(),
  takeOverProject: vi.fn(),
  resumeProject: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api }));

// The real switcher loads group labels from the API; only its slot matters here.
vi.mock('./ProjectSwitcher', () => ({
  default: (props: any) => (
    <button type="button" onClick={() => props.onSelect('p2')}>
      Project {props.activeProjectId}
    </button>
  ),
}));

const original = window.electronAPI;
afterEach(() => {
  window.electronAPI = original;
});

const project = {
  id: 'p1',
  name: 'Alpha',
  gitHost: 'agenthub',
  githubRepo: 'acme/alpha',
  awsEnabled: true,
  infraEnabled: true,
  agents: [{ id: 'a1', role: 'lead' }, { role: 'reviewer' }],
};

function renderBar(overrides: Record<string, unknown> = {}) {
  const props = {
    projects: [project],
    activeProjectId: 'p1',
    onSelectProject: vi.fn(),
    sessions: [
      { id: 's1', name: 'Fix login', agent_id: 'a1', updated_at: '2026-12-01' },
      {
        id: 's2',
        name: 'Ship board',
        agent_id: 'a1',
        updated_at: '2026-12-02',
        runner_kind: 'desktop',
      },
    ],
    activeSessionId: 's1',
    onSelectSession: vi.fn(),
    onNewSession: vi.fn(),
    onLoadSessions: vi.fn(),
    view: 'chat' as const,
    onViewChange: vi.fn(),
    onOpenSettings: vi.fn(),
    onToggleSidebar: vi.fn(),
    ...overrides,
  };
  render(<AppTopBar {...props} />);
  return props;
}

describe('AppTopBar', () => {
  it('switches between Chat, Code, Board and Repository', () => {
    const props = renderBar();
    const group = screen.getByRole('group', { name: 'Project view' });
    expect(
      within(group)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label') ?? b.textContent),
    ).toEqual(['Chat', 'Code', 'Board', 'Repository']);
    expect(screen.getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true');
    // Below md the Repository button reads Repo; its name stays Repository.
    expect(screen.getByRole('button', { name: 'Repository' })).toHaveTextContent('RepoRepository');
    fireEvent.click(screen.getByRole('button', { name: 'Board' }));
    fireEvent.click(screen.getByRole('button', { name: 'Code' }));
    fireEvent.click(screen.getByRole('button', { name: 'Repository' }));
    expect(props.onViewChange.mock.calls).toEqual([['board'], ['code'], ['repo']]);
  });

  it('explains a Code view this window cannot show', () => {
    const props = renderBar({ codeOffered: false, codeDisabledReason: 'Opens on Office laptop' });
    const code = screen.getByRole('button', { name: 'Code' });
    expect(code).toBeDisabled();
    expect(code).toHaveAttribute('title', 'Opens on Office laptop');
    fireEvent.click(code);
    expect(props.onViewChange).not.toHaveBeenCalled();
  });

  it('has no More menu; project pages live in the sidebar', () => {
    renderBar();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
  });

  it('picks a session of the project, newest first, and starts a new one', () => {
    const props = renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'Switch session' }));
    expect(props.onLoadSessions).toHaveBeenCalled();
    const rows = screen.getAllByRole('menuitemradio');
    expect(rows.map((r) => r.getAttribute('data-testid'))).toEqual([
      'session-pick-s2',
      'session-pick-s1',
    ]);
    expect(within(rows[0]).getByText('Local')).toBeInTheDocument();
    fireEvent.click(rows[0]);
    expect(props.onSelectSession).toHaveBeenCalledWith(expect.objectContaining({ id: 's2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Switch session' }));
    fireEvent.click(screen.getByTestId('session-pick-new'));
    expect(props.onNewSession).toHaveBeenCalled();
  });

  it('puts Hub first in the switch: Hub | Chat | Code | Board | Repository', () => {
    const onOpenHub = vi.fn();
    renderBar({ onOpenHub });
    const group = screen.getByRole('group', { name: 'Project view' });
    expect(
      within(group)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label') ?? b.textContent),
    ).toEqual(['Hub', 'Chat', 'Code', 'Board', 'Repository']);
    const hub = screen.getByTestId('code-view-toggle-hub');
    expect(hub).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('code-view-toggle-chat')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(hub);
    expect(onOpenHub).toHaveBeenCalledTimes(1);
  });

  it('marks only Hub while a Hub pane is open', () => {
    renderBar({ onOpenHub: vi.fn(), hubActive: true });
    expect(screen.getByTestId('code-view-toggle-hub')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('code-view-toggle-chat')).toHaveAttribute('aria-pressed', 'false');
  });

  it('shows Hub alone before a project exists', () => {
    renderBar({ onOpenHub: vi.fn(), activeProjectId: null });
    const group = screen.getByRole('group', { name: 'Project view' });
    expect(
      within(group)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label') ?? b.textContent),
    ).toEqual(['Hub']);
  });

  it('opens settings and switches projects', () => {
    const props = renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(props.onOpenSettings).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Project p1' }));
    expect(props.onSelectProject).toHaveBeenCalledWith('p2');
  });

  it('shows only the switcher and settings before a project exists', () => {
    renderBar({ activeProjectId: null });
    expect(screen.queryByRole('group', { name: 'Project view' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Settings' })).toBeInTheDocument();
  });

  it('is the draggable title bar in the desktop app, with controls that opt out', () => {
    window.electronAPI = { isElectron: true, platform: 'darwin' } as any;
    renderBar({ desktop: true });
    const bar = screen.getByTestId('app-topbar');
    expect(bar).toHaveClass('electron-drag');
    expect((bar.firstElementChild as HTMLElement).style.paddingLeft).toBe('68px');
    expect(screen.getByRole('button', { name: 'Settings' })).toHaveClass('electron-no-drag');
    expect(screen.getByTestId('code-view-toggle').parentElement).toHaveClass('electron-no-drag');
  });

  it('draws status actions directly left of Settings', () => {
    renderBar({ actions: <span data-testid="status-action">status</span> });
    const actions = screen.getByTestId('topbar-actions');
    expect(actions).toContainElement(screen.getByTestId('status-action'));
    expect(actions).toHaveClass('electron-no-drag');
    expect(actions.nextElementSibling).toBe(screen.getByTestId('topbar-settings'));
  });

  it('renders no actions slot without actions', () => {
    renderBar();
    expect(screen.queryByTestId('topbar-actions')).not.toBeInTheDocument();
  });
});

describe('AppTopBar on a self-running project', () => {
  const selfRunning = { ...project, autonomy: { enabled: true } };
  let state: any;
  const bar = (projects: any[], extra = {}) => (
    <AppTopBar
      projects={projects}
      activeProjectId="p1"
      onSelectProject={vi.fn()}
      sessions={[]}
      activeSessionId={null}
      onSelectSession={vi.fn()}
      view="chat"
      onViewChange={vi.fn()}
      onOpenSettings={vi.fn()}
      {...extra}
    />
  );
  beforeEach(() => {
    vi.clearAllMocks();
    state = {
      autonomy: { enabled: true, level: 'supervised', paused: false, pausedReason: null },
      ...{ canChange: true, stop: null, limits: [], ownerName: null },
    };
    api.getProjectAutonomy.mockImplementation(async () => structuredClone(state));
    api.pauseProject.mockImplementation(async () => {
      state.autonomy.paused = true;
      state.stop = { reason: 'project_paused', detail: null };
    });
  });
  const paused = (pausedReason: string) => {
    state.autonomy = { ...state.autonomy, paused: true, pausedReason };
    state.stop = { reason: 'project_paused', detail: null };
  };

  it('shows and loads nothing for a project created without the option', async () => {
    render(bar([project]));
    await act(async () => {});
    expect(screen.queryByTestId('topbar-autonomy-pause')).toBeNull();
    expect(screen.queryByTestId('topbar-autonomy-status')).toBeNull();
    expect(api.getProjectAutonomy).not.toHaveBeenCalled();
  });

  it('shows nothing while the option is off', async () => {
    state.autonomy.enabled = false;
    render(bar([selfRunning]));
    await act(async () => {});
    expect(api.getProjectAutonomy).toHaveBeenCalledWith('p1');
    expect(screen.queryByTestId('topbar-autonomy-pause')).toBeNull();
  });

  it('pauses, and then offers Resume', async () => {
    render(bar([selfRunning]));
    fireEvent.click(await screen.findByTestId('topbar-autonomy-pause'));
    expect(await screen.findByTestId('topbar-autonomy-status')).toHaveTextContent(
      'Paused by a person.',
    );
    expect(screen.queryByTestId('topbar-autonomy-pause')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('topbar-autonomy-resume')).toBeEnabled());
  });

  it('shows a pause made on another client once the project list is refreshed', async () => {
    const { rerender } = render(bar([selfRunning]));
    await screen.findByTestId('topbar-autonomy-pause');
    paused('On holiday');
    rerender(bar([{ ...selfRunning }]));
    expect(await screen.findByTestId('topbar-autonomy-status')).toHaveTextContent('On holiday');
  });

  it('points at the cap instead of offering Resume when a cap stopped it', async () => {
    state.stop = { reason: 'model_spend_cap', detail: null };
    state.limits = [
      {
        ...{ limit: 'model_spend', window: 'day', capUsd: 5, spentUsd: 5.1, reached: true },
        ...{ estimatedUsd: 0, estimatedRuns: 0, resetsAt: '2026-12-31T00:00:00.000Z' },
      },
    ];
    const onOpenAutonomySettings = vi.fn();
    render(bar([selfRunning], { onOpenAutonomySettings }));
    expect(await screen.findByTestId('topbar-autonomy-status')).toHaveTextContent(
      'daily model spend cap: $5.10 of $5.00 used',
    );
    expect(screen.queryByTestId('topbar-autonomy-resume')).toBeNull();
    fireEvent.click(screen.getByTestId('topbar-autonomy-caps'));
    expect(onOpenAutonomySettings).toHaveBeenCalled();
  });

  it('offers taking over when the owner is gone, but not to a User', async () => {
    state.ownerProblem = 'autonomy_owner_missing';
    state.stop = { reason: 'autonomy_owner_missing', detail: null };
    state.canTakeOver = true;
    const { unmount } = render(bar([selfRunning]));
    expect(await screen.findByTestId('topbar-autonomy-status')).toHaveTextContent(
      'Automatic work is held',
    );
    expect(screen.queryByTestId('topbar-autonomy-resume')).toBeNull();
    fireEvent.click(screen.getByTestId('topbar-autonomy-take-over'));
    await waitFor(() => expect(api.takeOverProject).toHaveBeenCalledWith('p1'));
    unmount();

    Object.assign(state, { canChange: false, canTakeOver: false });
    render(bar([selfRunning]));
    await screen.findByTestId('topbar-autonomy-status');
    expect(screen.queryByTestId('topbar-autonomy-take-over')).toBeNull();
  });

  it('gives a User the state without a working button', async () => {
    state.canChange = false;
    paused('On holiday');
    render(bar([selfRunning]));
    expect(await screen.findByTestId('topbar-autonomy-resume')).toBeDisabled();
  });
});
