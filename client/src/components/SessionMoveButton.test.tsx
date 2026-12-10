import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SessionMoveButton from './SessionMoveButton';

afterEach(() => vi.restoreAllMocks());

const hubSession = { id: 's1', owner_user_id: 'u1', session_mode: 'chat', runner_kind: null };
const machineSession = {
  id: 's2',
  owner_user_id: 'u1',
  runner_kind: 'desktop',
  runner_machine_id: 'm1',
  runner_machine_name: 'Laptop',
};

describe('SessionMoveButton', () => {
  it('moves a desktop-run session to Cloud', async () => {
    const move = vi.fn().mockResolvedValue({ ok: true, message: 'Moving' });
    const showToast = vi.fn();
    render(
      <SessionMoveButton
        session={machineSession}
        projectId="p1"
        currentUserId="u1"
        move={move}
        showToast={showToast}
        machineId={null}
      />,
    );
    fireEvent.click(screen.getByTestId('session-move-to-cloud'));
    await waitFor(() => expect(move).toHaveBeenCalledWith('s2', { to: 'cloud' }));
    expect(showToast).toHaveBeenCalledWith('Moving', 'info');
  });

  it("lists the owner's linked computers for a Hub session and moves to the picked one", async () => {
    const move = vi.fn().mockResolvedValue({ ok: true, message: 'Moving' });
    const loadRunners = vi.fn().mockResolvedValue({
      runners: [
        { machineId: 'm1', machineName: 'Laptop', linked: true },
        { machineId: 'm2', machineName: 'Desk', linked: false },
      ],
    });
    render(
      <SessionMoveButton
        session={hubSession}
        projectId="p1"
        currentUserId="u1"
        move={move}
        loadRunners={loadRunners}
        machineId="m1"
      />,
    );
    fireEvent.click(screen.getByTestId('session-move-toggle'));
    const target = await screen.findByTestId('session-move-target-m1');
    expect(target).toHaveTextContent('Move to this computer');
    expect(screen.queryByTestId('session-move-target-m2')).toBeNull();
    fireEvent.click(target);
    await waitFor(() =>
      expect(move).toHaveBeenCalledWith('s1', { to: 'machine', machineId: 'm1' }),
    );
    expect(loadRunners).toHaveBeenCalledTimes(1);
  });

  it('says how to connect a computer when none is linked', async () => {
    render(
      <SessionMoveButton
        session={hubSession}
        projectId="p1"
        currentUserId="u1"
        loadRunners={vi.fn().mockResolvedValue({ runners: [] })}
        machineId={null}
      />,
    );
    fireEvent.click(screen.getByTestId('session-move-toggle'));
    expect(await screen.findByTestId('session-move-none')).toHaveTextContent(
      'No computer of yours is connected',
    );
  });

  it('renders nothing for someone else or where sessions cannot leave this server', () => {
    const { container, rerender } = render(
      <SessionMoveButton session={hubSession} projectId="p1" currentUserId="u2" />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(
      <SessionMoveButton
        session={hubSession}
        projectId="p1"
        currentUserId="u1"
        available={false}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
