import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { publishDesktopRunnerStatus } from '@shared/utils/desktopRunSession';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import EpicRunTargetSection from './EpicRunTargetSection';

const getEpicRunTarget = vi.fn();
const setEpicRunTarget = vi.fn();
vi.mock('../utils/api', () => ({
  api: {
    getEpicRunTarget: (...args: any[]) => getEpicRunTarget(...args),
    setEpicRunTarget: (...args: any[]) => setEpicRunTarget(...args),
  },
}));

const mac = { machineId: 'mac-1', machineName: 'Ana Mac', online: true, linked: true };

describe('EpicRunTargetSection', () => {
  beforeEach(() => {
    getEpicRunTarget.mockReset();
    setEpicRunTarget.mockReset();
  });

  it('renders nothing for a cloud epic when the person has no machine', async () => {
    getEpicRunTarget.mockResolvedValue({
      target: { kind: 'cloud' },
      wait: null,
      machines: [],
      canSetMachine: true,
    });
    const { container } = render(<EpicRunTargetSection projectId="p" epicId="e1" epic={{}} />);
    await waitFor(() => expect(getEpicRunTarget).toHaveBeenCalledWith('p', 'e1'));
    expect(container.querySelector('[data-testid="epic-run-target"]')).toBeNull();
  });

  it('reads This computer with no picker on a project with no Hub', async () => {
    getEpicRunTarget.mockResolvedValue({
      target: { kind: 'local' },
      wait: null,
      machines: [],
      canSetMachine: false,
    });
    render(<EpicRunTargetSection projectId="p" epicId="e1" epic={{}} />);
    expect(await screen.findByTestId('epic-run-target-local')).toHaveTextContent('This computer');
    expect(screen.queryByTestId('epic-run-target-select')).toBeNull();
  });

  it('shows the machine once the desktop app connects after an empty load', async () => {
    const empty = { target: { kind: 'cloud' }, wait: null, machines: [], canSetMachine: true };
    getEpicRunTarget.mockResolvedValueOnce(empty).mockResolvedValue({ ...empty, machines: [mac] });
    render(<EpicRunTargetSection projectId="p" epicId="e1" epic={{}} />);
    await waitFor(() => expect(getEpicRunTarget).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('epic-run-target')).toBeNull();
    act(() => {
      publishDesktopRunnerStatus({
        type: 'desktop_runner_status',
        machineId: 'mac-1',
        machineName: 'Ana Mac',
        online: true,
      });
    });
    expect(await screen.findByTestId('epic-run-target-select')).toBeInTheDocument();
    expect(getEpicRunTarget).toHaveBeenCalledTimes(2);
  });

  it("follows a teammate's epic between Cloud and another person's computer", async () => {
    const cloud = { target: { kind: 'cloud' }, wait: null, machines: [], canSetMachine: false };
    const theirs = {
      ...cloud,
      target: {
        kind: 'desktop',
        machineId: null,
        machineName: "another person's computer",
        userId: 'u2',
        otherPerson: true,
      },
    };
    getEpicRunTarget.mockResolvedValueOnce(cloud).mockResolvedValueOnce(theirs);
    // Both shapes reach a teammate with no machine id.
    const cloudEpic = { id: 'e1', run_target_machine_id: null };
    const theirEpic = {
      id: 'e1',
      run_target_machine_id: null,
      run_target_machine_name: "another person's computer",
      run_target_other_person: true,
    };
    const { rerender } = render(
      <EpicRunTargetSection projectId="p" epicId="e1" epic={cloudEpic} />,
    );
    await waitFor(() => expect(getEpicRunTarget).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('epic-run-target')).toBeNull();

    rerender(<EpicRunTargetSection projectId="p" epicId="e1" epic={theirEpic} />);
    await waitFor(() => expect(getEpicRunTarget).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('epic-run-target-select')).toHaveTextContent(
      "another person's computer",
    );

    getEpicRunTarget.mockResolvedValueOnce(cloud);
    rerender(<EpicRunTargetSection projectId="p" epicId="e1" epic={cloudEpic} />);
    await waitFor(() => expect(getEpicRunTarget).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByTestId('epic-run-target')).toBeNull());
  });

  it("sets the person's machine and shows the wait reason", async () => {
    getEpicRunTarget.mockResolvedValue({
      target: { kind: 'cloud' },
      wait: null,
      machines: [mac],
      canSetMachine: true,
    });
    setEpicRunTarget.mockResolvedValue({
      target: { kind: 'desktop', machineId: 'mac-1', machineName: 'Ana Mac', userId: 'u1' },
      wait: 'Waiting for Ana Mac: it is offline.',
      machines: [mac],
      canSetMachine: true,
    });
    render(<EpicRunTargetSection projectId="p" epicId="e1" epic={{}} />);
    const select = await screen.findByTestId('epic-run-target-select');
    fireEvent.change(select, { target: { value: 'mac-1' } });
    await waitFor(() =>
      expect(setEpicRunTarget).toHaveBeenCalledWith('p', 'e1', {
        kind: 'desktop',
        machineId: 'mac-1',
      }),
    );
    expect(await screen.findByTestId('epic-run-target-wait')).toHaveTextContent(
      'Waiting for Ana Mac: it is offline.',
    );
  });

  it('tells the caller after a saved change so cached targets reload', async () => {
    const view = { target: { kind: 'cloud' }, wait: null, machines: [mac], canSetMachine: true };
    const saved = {
      ...view,
      target: { kind: 'desktop', machineId: 'mac-1', machineName: 'Ana Mac', userId: 'u1' },
    };
    getEpicRunTarget.mockResolvedValue(view);
    setEpicRunTarget.mockResolvedValue(saved);
    const onChanged = vi.fn();
    render(<EpicRunTargetSection projectId="p" epicId="e1" epic={{}} onChanged={onChanged} />);
    fireEvent.change(await screen.findByTestId('epic-run-target-select'), {
      target: { value: 'mac-1' },
    });
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(saved));
  });

  it('does not report a change when the save fails', async () => {
    getEpicRunTarget.mockResolvedValue({
      target: { kind: 'cloud' },
      wait: null,
      machines: [mac],
      canSetMachine: true,
    });
    setEpicRunTarget.mockRejectedValue(new Error('nope'));
    const onChanged = vi.fn();
    render(<EpicRunTargetSection projectId="p" epicId="e1" epic={{}} onChanged={onChanged} />);
    fireEvent.change(await screen.findByTestId('epic-run-target-select'), {
      target: { value: 'mac-1' },
    });
    expect(await screen.findByText('nope')).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('disables machines for someone other than the starter', async () => {
    getEpicRunTarget.mockResolvedValue({
      target: { kind: 'cloud' },
      wait: null,
      machines: [mac],
      canSetMachine: false,
    });
    render(<EpicRunTargetSection projectId="p" epicId="e1" epic={{}} />);
    const option = await screen.findByRole('option', { name: 'Ana Mac' });
    expect((option as HTMLOptionElement).disabled).toBe(true);
    expect(screen.getByText(/Only the person who started this epic/)).toBeInTheDocument();
  });

  it.each([
    ['resolves', (d: any) => d.resolve(d.stale)],
    ['fails', (d: any) => d.reject(new Error('network'))],
  ])(
    'keeps a saved target when a refresh started before the save %s after it',
    async (_, settle) => {
      const stale = { target: { kind: 'cloud' }, wait: null, machines: [mac], canSetMachine: true };
      const saved = {
        target: { kind: 'desktop', machineId: 'mac-1', machineName: 'Ana Mac', userId: 'u1' },
        wait: null,
        machines: [mac],
        canSetMachine: true,
      };
      const deferred: any = { stale };
      getEpicRunTarget.mockResolvedValueOnce(stale).mockReturnValueOnce(
        new Promise((resolve, reject) => {
          deferred.resolve = resolve;
          deferred.reject = reject;
        }),
      );
      setEpicRunTarget.mockResolvedValue(saved);
      render(<EpicRunTargetSection projectId="p" epicId="e1" epic={{}} />);
      const select = (await screen.findByTestId('epic-run-target-select')) as HTMLSelectElement;
      act(() => {
        publishDesktopRunnerStatus({
          type: 'desktop_runner_status',
          machineId: 'mac-1',
          machineName: 'Ana Mac',
          online: true,
        });
      });
      expect(getEpicRunTarget).toHaveBeenCalledTimes(2);
      fireEvent.change(select, { target: { value: 'mac-1' } });
      await waitFor(() => expect(select.value).toBe('mac-1'));
      await act(async () => {
        settle(deferred);
      });
      expect((screen.getByTestId('epic-run-target-select') as HTMLSelectElement).value).toBe(
        'mac-1',
      );
    },
  );

  it("hides the previous epic's picker while the next epic loads", async () => {
    const onMac = {
      target: { kind: 'desktop', machineId: 'mac-1', machineName: 'Ana Mac', userId: 'u1' },
      wait: null,
      machines: [mac],
      canSetMachine: true,
    };
    let resolveB!: (v: unknown) => void;
    getEpicRunTarget.mockResolvedValueOnce(onMac).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveB = resolve;
      }),
    );
    const { rerender } = render(<EpicRunTargetSection projectId="p" epicId="a" epic={{}} />);
    expect(((await screen.findByTestId('epic-run-target-select')) as HTMLSelectElement).value).toBe(
      'mac-1',
    );
    rerender(<EpicRunTargetSection projectId="p" epicId="b" epic={{}} />);
    expect(getEpicRunTarget).toHaveBeenLastCalledWith('p', 'b');
    expect(screen.queryByTestId('epic-run-target-select')).toBeNull();
    await act(async () => {
      resolveB({ target: { kind: 'cloud' }, wait: null, machines: [mac], canSetMachine: false });
    });
    const select = screen.getByTestId('epic-run-target-select') as HTMLSelectElement;
    expect(select.value).toBe('cloud');
    expect(screen.getByText(/Only the person who started this epic/)).toBeInTheDocument();
    expect(setEpicRunTarget).not.toHaveBeenCalled();
  });
});
