import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { publishDesktopRunnerStatus } from '@shared/utils/desktopRunSession';
import ProjectSessionSections from './ProjectSessionSections';

const state = vi.hoisted(() => ({
  localUi: false,
  machineId: null as string | null,
  getProjectDesktopRunners: vi.fn(),
  getEpics: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api: state }));
vi.mock('../utils/codeMode', () => ({ isDesktopLocalUi: () => state.localUi }));
vi.mock('../utils/clientMachine', () => ({ clientMachineId: () => state.machineId }));
const mac = { machineId: 'mac', machineName: 'Ryan Mac', linked: true };
const props = () => ({
  project: { id: 'p', remoteLink: { gateway: true } },
  scopeKey: 'alice',
  agentId: 'dev',
  sessions: [
    { id: 'cloud' },
    {
      id: 'local',
      runner_kind: 'desktop',
      runner_machine_id: 'mac',
      runner_machine_name: 'Ryan Mac',
    },
  ],
  onNewSession: vi.fn(),
  onNavigate: vi.fn(),
  children: (section: any) => section.sessions.map((s: any) => <span key={s.id}>{s.id}</span>),
});
beforeEach(() => {
  state.localUi = false;
  state.machineId = null;
  state.getProjectDesktopRunners.mockReset().mockResolvedValue({ runners: [mac] });
  state.getEpics.mockReset().mockResolvedValue([]);
});

describe('project run sections', () => {
  it('creates a Hub session targeted at this desktop without a picker', async () => {
    state.localUi = true;
    state.machineId = 'mac';
    const p = props();
    render(<ProjectSessionSections {...p} />);
    await waitFor(() =>
      expect(screen.queryByText('Checking connected machines...')).not.toBeInTheDocument(),
    );
    const cloud = screen.getByRole('region', { name: 'Cloud' });
    const local = screen.getByRole('region', { name: 'Local this machine' });
    expect(within(cloud).queryByText('local')).not.toBeInTheDocument();
    expect(within(local).getByText('local')).toBeInTheDocument();
    await act(async () =>
      fireEvent.click(
        within(local).getByRole('button', { name: 'New session in Local this machine' }),
      ),
    );
    expect(p.onNewSession).toHaveBeenLastCalledWith('dev', {
      runner: { kind: 'desktop', machineId: 'mac' },
    });
    await act(async () =>
      fireEvent.click(within(cloud).getByRole('button', { name: 'New session in Cloud' })),
    );
    expect(p.onNewSession).toHaveBeenLastCalledWith('dev');
  });

  it('shows Local only on an unlinked desktop and never requests Hub machines', async () => {
    state.localUi = true;
    state.machineId = 'mac';
    const p = { ...props(), project: { id: 'p' } };
    render(<ProjectSessionSections {...p} />);
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'New session in Local' })),
    );
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(p.onNewSession).toHaveBeenCalledWith('dev');
    expect(state.getProjectDesktopRunners).not.toHaveBeenCalled();
  });

  it('shows empty online machines on web, running epics at their target, and offline reasons', async () => {
    state.getProjectDesktopRunners.mockResolvedValue({
      runners: [mac, { machineId: 'pc', machineName: 'PC', linked: true }],
    });
    state.getEpics.mockResolvedValue([
      {
        id: 'e',
        name: 'Running epic',
        manager_state: 'orchestrating',
        run_target_machine_id: 'mac',
      },
      { id: 'paused', name: 'Paused epic', manager_state: 'planning' },
    ]);
    const p = props();
    render(<ProjectSessionSections {...p} />);
    expect(await screen.findByRole('region', { name: 'PC' })).toBeInTheDocument();
    const local = screen.getByRole('region', { name: 'Ryan Mac' });
    fireEvent.click(within(local).getByRole('button', { name: 'Running epic' }));
    expect(p.onNavigate).toHaveBeenCalledWith('epic:p:e');
    expect(screen.queryByText('Paused epic')).not.toBeInTheDocument();
    state.getProjectDesktopRunners.mockResolvedValue({ runners: [] });
    await act(async () =>
      publishDesktopRunnerStatus({
        type: 'desktop_runner_status',
        machineId: 'mac',
        online: false,
      }),
    );
    expect(within(local).getByText('Offline: Ryan Mac is not connected')).toBeInTheDocument();
    fireEvent.click(within(local).getByRole('button', { name: 'New session in Ryan Mac' }));
    expect(p.onNewSession).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('not connected');
  });

  it('ignores a previous account response after switching scope and fails closed on errors', async () => {
    let resolveOld!: (value: unknown) => void;
    state.getProjectDesktopRunners
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
      )
      .mockRejectedValue(new Error('Offline'));
    const p = props();
    const { rerender } = render(<ProjectSessionSections {...p} />);
    rerender(<ProjectSessionSections {...p} scopeKey="bob" />);
    await screen.findByText('Could not check connected machines. Check your Hub connection.');
    await act(async () =>
      resolveOld({
        runners: [{ machineId: 'old', machineName: 'Old account machine', linked: true }],
      }),
    );
    expect(screen.queryByText('Old account machine')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'New session in Ryan Mac' }));
    expect(p.onNewSession).not.toHaveBeenCalled();
  });
});
