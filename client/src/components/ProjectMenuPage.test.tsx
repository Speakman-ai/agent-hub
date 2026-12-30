import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import ProjectMenuPage from './ProjectMenuPage';

(vi as any).mock('./SettingsPage.jsx', () => ({
  AgentConfigSection: () => <div data-testid="agent-config-section" />,
  ProjectsSection: ({ section, onSectionChange, onSessionStarted }: any) => (
    <>
      <button data-testid="projects-section" onClick={() => onSectionChange('git')}>
        {section ?? 'default'}
      </button>
      <button data-testid="start-session" onClick={() => onSessionStarted({ id: 's1' })} />
    </>
  ),
}));

describe('ProjectMenuPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const baseProps = {
    projectId: 'p1',
    project: { id: 'p1', name: 'Acme', color: '#ff0000' },
    projects: [{ id: 'p1', name: 'Acme', color: '#ff0000', cwd: '/tmp', agents: [] }],
    agents: [],
    onAgentsChange: vi.fn(),
    onProjectsChange: vi.fn(),
    onNavigate: vi.fn(),
    showToast: vi.fn(),
  };

  it('renders Agents section for agents tab', () => {
    render(<ProjectMenuPage {...baseProps} tab="agents" />);
    expect(screen.getByTestId('agent-config-section')).toBeInTheDocument();
    expect(screen.getByText(/Acme Menu/)).toBeInTheDocument();
  });

  it('renders Project settings section for settings tab', () => {
    render(<ProjectMenuPage {...baseProps} tab="settings" />);
    expect(screen.getByTestId('projects-section')).toBeInTheDocument();
    expect(screen.getByText('Project settings')).toBeInTheDocument();
  });

  it('passes the route section in and navigates to the chosen section', () => {
    render(<ProjectMenuPage {...baseProps} tab="settings" settingsSection="alerts" />);
    const section = screen.getByTestId('projects-section');
    expect(section).toHaveTextContent('alerts');
    section.click();
    expect(baseProps.onNavigate).toHaveBeenCalledWith('project-settings:p1:git');
  });

  it('opens a session that was started from project settings', () => {
    const onSessionStarted = vi.fn();
    render(<ProjectMenuPage {...baseProps} tab="settings" onSessionStarted={onSessionStarted} />);
    screen.getByTestId('start-session').click();
    expect(onSessionStarted).toHaveBeenCalledWith({ id: 's1' });
  });

  it('falls back to Agents for the removed crons tab', () => {
    render(<ProjectMenuPage {...baseProps} tab="crons" />);
    expect(screen.getByTestId('agent-config-section')).toBeInTheDocument();
    expect(screen.queryByText('Cron Jobs')).not.toBeInTheDocument();
  });

  it('falls back to Agents for the retired heartbeats tab', () => {
    render(<ProjectMenuPage {...baseProps} tab="heartbeats" />);
    expect(screen.getByTestId('agent-config-section')).toBeInTheDocument();
    expect(screen.queryByText('Heartbeats')).not.toBeInTheDocument();
  });
});
