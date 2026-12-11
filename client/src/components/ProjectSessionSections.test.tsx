import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { publishDesktopRunnerStatus } from '@shared/utils/desktopRunSession';
import ProjectSessionSections from './ProjectSessionSections';
import { applyHubGatewayStatus, resetHubGatewayStatusesForTest } from '../utils/hubGatewayStatus';

const state = vi.hoisted(() => ({
  localUi: false,
  machineId: null as string | null,
  getProjectDesktopRunners: vi.fn(),
  detachProjectMachine: vi.fn(),
}));
vi.mock('../utils/api', () => ({ api: state }));
vi.mock('../utils/codeMode', () => ({ isDesktopLocalUi: () => state.localUi }));
vi.mock('../utils/clientMachine', () => ({ clientMachineId: () => state.machineId }));
const mac = { machineId: 'mac', machineName: 'Ryan Mac', linked: true };
const devSessions = [
  { id: 'cloud' },
  {
    id: 'local',
    runner_kind: 'desktop',
    runner_machine_id: 'mac',
    runner_machine_name: 'Ryan Mac',
  },
];
const props = () => ({
  project: { id: 'p', remoteLink: { gateway: true } },
  scopeKey: 'alice',
  onNewSession: vi.fn(),
  children: (forAgent: any) =>
    forAgent('dev', devSessions).render((section: any) =>
      section.sessions.map((s: any) => <span key={s.id}>{s.id}</span>),
    ),
});
beforeEach(() => {
  resetHubGatewayStatusesForTest();
  state.localUi = false;
  state.machineId = null;
  state.getProjectDesktopRunners.mockReset().mockResolvedValue({ runners: [mac] });
  state.detachProjectMachine.mockReset().mockResolvedValue({ ok: true, machineId: 'mac' });
});

describe('project run sections', () => {
  it('detaches an offline machine and moves its sessions under Cloud', async () => {
    state.getProjectDesktopRunners.mockResolvedValue({ runners: [], detachedMachineIds: [] });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ProjectSessionSections {...props()} />);
    const machine = await screen.findByRole('region', { name: 'Ryan Mac' });
    state.getProjectDesktopRunners.mockResolvedValue({ runners: [], detachedMachineIds: ['mac'] });
    await act(async () =>
      fireEvent.click(
        within(machine).getByRole('button', { name: 'Detach Ryan Mac from this project' }),
      ),
    );
    expect(confirm.mock.calls[0][0]).toContain('session stays and moves under Cloud');
    expect(state.detachProjectMachine).toHaveBeenCalledWith('p', 'mac');
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Ryan Mac' })).not.toBeInTheDocument(),
    );
    expect(within(screen.getByRole('region', { name: 'Cloud' })).getByText('local')).toBeTruthy();
    confirm.mockRestore();
  });

  it('offers no Detach on a connected machine with a linked folder', async () => {
    render(<ProjectSessionSections {...props()} />);
    const machine = await screen.findByRole('region', { name: 'Ryan Mac' });
    await waitFor(() => expect(within(machine).queryByText(/not connected/)).toBeNull());
    expect(within(machine).queryByRole('button', { name: /Detach/ })).toBeNull();
  });

  it('creates a Hub session targeted at this desktop without a picker', async () => {
    state.localUi = true;
    state.machineId = 'mac';
    const p = props();
    render(<ProjectSessionSections {...p} />);
    await waitFor(() =>
      expect(screen.queryByText('Checking connected machines...')).not.toBeInTheDocument(),
    );
    const cloud = screen.getByRole('region', { name: 'Hub' });
    const local = screen.getByRole('region', { name: 'Hub, on this computer' });
    expect(within(cloud).queryByText('local')).not.toBeInTheDocument();
    expect(within(local).getByText('local')).toBeInTheDocument();
    await act(async () =>
      fireEvent.click(
        within(local).getByRole('button', { name: 'New session in Hub, on this computer' }),
      ),
    );
    expect(p.onNewSession).toHaveBeenLastCalledWith('dev', {
      place: 'hub',
      runner: { kind: 'desktop', machineId: 'mac' },
    });
    await act(async () =>
      fireEvent.click(within(cloud).getByRole('button', { name: 'New session in Hub' })),
    );
    expect(p.onNewSession).toHaveBeenLastCalledWith('dev', { place: 'hub' });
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

  it('shows empty online machines on web and offline reasons', async () => {
    state.getProjectDesktopRunners.mockResolvedValue({
      runners: [mac, { machineId: 'pc', machineName: 'PC', linked: true }],
    });
    const p = props();
    render(<ProjectSessionSections {...p} />);
    expect(await screen.findByRole('region', { name: 'PC' })).toBeInTheDocument();
    const local = screen.getByRole('region', { name: 'Ryan Mac' });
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

  it("nests each agent's sessions under its own sections and creates for that agent", async () => {
    state.localUi = true;
    state.machineId = 'mac';
    const onNewSession = vi.fn();
    const byAgent: Record<string, any[]> = {
      dev: [
        { id: 'dev-cloud' },
        { id: 'dev-local', runner_kind: 'desktop', runner_machine_id: 'mac' },
      ],
      docs: [
        { id: 'docs-cloud' },
        { id: 'docs-local', runner_kind: 'desktop', runner_machine_id: 'mac' },
      ],
    };
    render(
      <ProjectSessionSections
        project={{ id: 'p', remoteLink: { gateway: true } }}
        scopeKey="alice"
        onNewSession={onNewSession}
      >
        {(forAgent) =>
          ['dev', 'docs'].map((id) => (
            <div key={id} data-testid={`agent-${id}`}>
              {forAgent(id, byAgent[id]).render((section) =>
                section.sessions.map((s) => <span key={s.id}>{s.id}</span>),
              )}
            </div>
          ))
        }
      </ProjectSessionSections>,
    );
    const docs = screen.getByTestId('agent-docs');
    await waitFor(() =>
      expect(within(docs).queryByText('Checking connected machines...')).not.toBeInTheDocument(),
    );
    const docsCloud = within(docs).getByRole('region', { name: 'Hub' });
    const docsLocal = within(docs).getByRole('region', { name: 'Hub, on this computer' });
    expect(within(docsCloud).getByText('docs-cloud')).toBeInTheDocument();
    expect(within(docsLocal).getByText('docs-local')).toBeInTheDocument();
    expect(within(docs).queryByText(/^dev-/)).not.toBeInTheDocument();
    await act(async () =>
      fireEvent.click(
        within(docsLocal).getByRole('button', { name: 'New session in Hub, on this computer' }),
      ),
    );
    expect(onNewSession).toHaveBeenLastCalledWith('docs', {
      place: 'hub',
      runner: { kind: 'desktop', machineId: 'mac' },
    });
    const devCloud = within(screen.getByTestId('agent-dev')).getByRole('region', { name: 'Hub' });
    await act(async () =>
      fireEvent.click(within(devCloud).getByRole('button', { name: 'New session in Hub' })),
    );
    expect(onNewSession).toHaveBeenLastCalledWith('dev', { place: 'hub' });
  });

  const hubDev = 'hub~0123456789ab~dev';
  const renderLinked = (onNewSession = vi.fn()) => {
    render(
      <ProjectSessionSections
        project={{ id: 'p', remoteLink: { gateway: true } }}
        scopeKey="alice"
        onNewSession={onNewSession}
      >
        {(forAgent) => {
          const run = forAgent(hubDev, [{ id: 'hub-session' }], {
            localAgent: { agentId: 'dev', sessions: [{ id: 'own-session' }] },
          });
          return (
            <>
              <button type="button" onClick={run.createDefault}>
                New session
              </button>
              {run.render((section) => section.sessions.map((s) => <span key={s.id}>{s.id}</span>))}
            </>
          );
        }}
      </ProjectSessionSections>,
    );
    return onNewSession;
  };

  it("creates a Local session on the project's own agent from a Hub agent row", async () => {
    state.localUi = true;
    state.machineId = 'mac';
    const onNewSession = renderLinked();
    await waitFor(() =>
      expect(screen.queryByText('Checking connected machines...')).not.toBeInTheDocument(),
    );
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual([
      'Hub',
      'Hub, on this computer',
      'Local',
    ]);
    const local = screen.getByRole('region', { name: 'Local' });
    expect(within(local).getByText('own-session')).toBeInTheDocument();
    await act(async () =>
      fireEvent.click(within(local).getByRole('button', { name: 'New session in Local' })),
    );
    expect(onNewSession).toHaveBeenLastCalledWith('dev', { place: 'local' });
  });

  it('defaults to the Hub while it answers and to Local while it is offline', async () => {
    state.localUi = true;
    state.machineId = 'mac';
    const onNewSession = renderLinked();
    await act(async () => applyHubGatewayStatus('p', 'ok'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'New session' })));
    expect(onNewSession).toHaveBeenLastCalledWith(hubDev, { place: 'hub' });
    await act(async () => applyHubGatewayStatus('p', 'offline'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'New session' })));
    expect(onNewSession).toHaveBeenLastCalledWith('dev', { place: 'local' });
    // An explicit Hub session while offline says why instead of calling the Hub.
    onNewSession.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'New session in Hub' }));
    expect(onNewSession).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('offline until it answers');
  });

  it('shows no Local section on the hosted web app', async () => {
    const onNewSession = renderLinked();
    await waitFor(() =>
      expect(screen.queryByText('Checking connected machines...')).not.toBeInTheDocument(),
    );
    expect(screen.queryByRole('region', { name: 'Local' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Cloud' })).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'New session' })));
    expect(onNewSession).toHaveBeenLastCalledWith(hubDev);
  });
});
