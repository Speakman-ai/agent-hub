import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectDestinationGroups } from '@shared/utils/projectDestinations';
import AppTopBar from './AppTopBar';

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
    moreGroups: projectDestinationGroups(project, project.agents, { omit: ['board'] }),
    isDestinationActive: (entry: any) => entry.key === 'wiki',
    destinationBadge: (entry: any) =>
      entry.key === 'pulls' ? { count: 3, tone: 'blue' as const } : null,
    onOpenDestination: vi.fn(),
    onOpenSettings: vi.fn(),
    onToggleSidebar: vi.fn(),
    ...overrides,
  };
  render(<AppTopBar {...props} />);
  return props;
}

describe('AppTopBar', () => {
  it('switches between Chat, Code, Board and Epics', () => {
    const props = renderBar();
    const group = screen.getByRole('group', { name: 'Project view' });
    expect(
      within(group)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Chat', 'Code', 'Board', 'Epics']);
    expect(screen.getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Board' }));
    fireEvent.click(screen.getByRole('button', { name: 'Code' }));
    fireEvent.click(screen.getByRole('button', { name: 'Epics' }));
    expect(props.onViewChange.mock.calls).toEqual([['board'], ['code'], ['epics']]);
  });

  it('explains a Code view this window cannot show', () => {
    const props = renderBar({ codeOffered: false, codeDisabledReason: 'Opens on Office laptop' });
    const code = screen.getByRole('button', { name: 'Code' });
    expect(code).toBeDisabled();
    expect(code).toHaveAttribute('title', 'Opens on Office laptop');
    fireEvent.click(code);
    expect(props.onViewChange).not.toHaveBeenCalled();
  });

  it('reaches every other project page from More, with badges and the open page marked', () => {
    const props = renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const panel = screen.getByTestId('topbar-more-panel');
    const labels = within(panel)
      .getAllByRole('menuitem')
      .map((item) => item.firstChild?.textContent);
    expect(labels).toEqual([
      'Repository',
      'Pulls',
      'Deployments',
      'Epics',
      'QA',
      'Stats',
      'Notes',
      'Customer Issues',
      'Logs',
      'RUM',
      'Replays',
      'AWS',
      'Infrastructure',
      'Security',
      'Reviewer',
      'Agents',
      'Background Agents',
      'Skills',
      'Wiki',
      'Project Configuration',
      'Finalize CI',
      'Previews',
    ]);
    expect(within(screen.getByTestId('topbar-more-pulls')).getByText('3')).toBeInTheDocument();
    expect(screen.getByTestId('topbar-more-wiki')).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByTestId('topbar-more-qa'));
    expect(props.onOpenDestination).toHaveBeenCalledWith(expect.objectContaining({ key: 'qa' }));
    expect(screen.queryByTestId('topbar-more-panel')).toBeNull();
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
});
