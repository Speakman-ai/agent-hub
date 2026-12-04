import { describe, it, expect } from 'vitest';
import {
  applyDesktopRunnerStatus,
  canOpenCodeMode,
  canOpenCodeModeHere,
  desktopRunComposerBlock,
  desktopRunFinalizeBlock,
  desktopRunOfflineReason,
  epicManagerWaitLabel,
  isDesktopRunnerStatusEvent,
  runsOnLabel,
} from './desktopRunSession';

const desktop = {
  id: 's1',
  runner_kind: 'desktop',
  runner_machine_id: 'mac-1',
  runner_machine_name: 'Alice Mac',
  runner_online: true,
};

describe('desktop-run session helpers', () => {
  it('labels only desktop-run sessions', () => {
    expect(runsOnLabel(desktop)).toBe('Runs on Alice Mac');
    expect(runsOnLabel({ runner_kind: null })).toBeNull();
    expect(runsOnLabel({ ...desktop, runner_machine_name: '' })).toBe('Runs on mac-1');
  });

  it('on the owning machine, blocks the composer only when it is offline', () => {
    expect(desktopRunComposerBlock(desktop, 'mac-1')).toBeNull();
    expect(desktopRunComposerBlock({ ...desktop, runner_online: false }, 'mac-1')).toBe(
      'Offline: Alice Mac is not connected',
    );
  });

  it('locks the composer on web, mobile and other machines, naming the machine', () => {
    const lock = 'Runs on Alice Mac. Send messages from the desktop app there.';
    expect(desktopRunComposerBlock(desktop, null)).toBe(lock);
    expect(desktopRunComposerBlock(desktop, 'mac-2')).toBe(lock);
    expect(desktopRunComposerBlock({ ...desktop, runner_online: false }, null)).toBe(lock);
  });

  it('never blocks a session with no runner target, such as one handed off to the Hub', () => {
    const handedOff = { ...desktop, runner_kind: null, runner_machine_id: null };
    expect(desktopRunComposerBlock(handedOff, null)).toBeNull();
    expect(desktopRunComposerBlock(handedOff, 'mac-2')).toBeNull();
    expect(desktopRunComposerBlock({ runner_online: false }, null)).toBeNull();
    expect(desktopRunComposerBlock(null, null)).toBeNull();
  });

  it('reports offline status for labels regardless of the client machine', () => {
    expect(desktopRunOfflineReason(desktop)).toBeNull();
    expect(desktopRunOfflineReason({ ...desktop, runner_online: false })).toBe(
      'Offline: Alice Mac is not connected',
    );
  });

  it('applies a status event to the matching machine only', () => {
    const other = { ...desktop, id: 's2', runner_machine_id: 'mac-2' };
    const cloud = { id: 's3', runner_kind: null };
    const list = [desktop, other, cloud];
    const event = { type: 'desktop_runner_status' as const, machineId: 'mac-1', online: false };
    expect(isDesktopRunnerStatusEvent(event)).toBe(true);
    const next = applyDesktopRunnerStatus(list, event);
    expect(next[0]).toMatchObject({ runner_online: false });
    expect(next[1]).toBe(other);
    expect(next[2]).toBe(cloud);
    expect(applyDesktopRunnerStatus(next, event)).toBe(next);
    expect(isDesktopRunnerStatusEvent({ type: 'desktop_runner_status', machineId: 'x' })).toBe(
      false,
    );
  });
});

describe('desktopRunFinalizeBlock', () => {
  it('allows Finalize only from the owning machine while it is connected', () => {
    expect(desktopRunFinalizeBlock(desktop, 'mac-1')).toBeNull();
    expect(desktopRunFinalizeBlock(desktop, null)).toBe(
      'Runs on Alice Mac. Start Finalize from the desktop app there.',
    );
    expect(desktopRunFinalizeBlock(desktop, 'mac-2')).toContain('Start Finalize from');
    expect(desktopRunFinalizeBlock({ ...desktop, runner_online: false }, 'mac-1')).toBe(
      'Offline: Alice Mac is not connected',
    );
  });

  it('never blocks a session the Hub runs, including one handed off', () => {
    expect(
      desktopRunFinalizeBlock({ ...desktop, runner_kind: null, runner_machine_id: null }, null),
    ).toBeNull();
    expect(desktopRunFinalizeBlock(null, null)).toBeNull();
  });
});

describe('canOpenCodeMode', () => {
  it("shows the action only in the desktop app on the session's own machine", () => {
    expect(canOpenCodeMode(desktop, desktop.runner_machine_id)).toBe(true);
  });

  it('hides it in browsers and on mobile, where there is no machine id', () => {
    expect(canOpenCodeMode(desktop, null)).toBe(false);
  });

  it('hides it for a session that runs on another machine', () => {
    expect(canOpenCodeMode(desktop, 'other-machine')).toBe(false);
  });

  it('hides it for sessions the Hub runs', () => {
    expect(canOpenCodeMode({ runner_kind: null, runner_machine_id: null }, 'm')).toBe(false);
    expect(canOpenCodeMode({ runner_kind: 'hub', runner_machine_id: 'm' }, 'm')).toBe(false);
    expect(canOpenCodeMode(null, 'm')).toBe(false);
  });
});

describe('canOpenCodeModeHere', () => {
  const localSession = { id: 'l1', runner_kind: null, worktree_path: '/ws/session-l1' };
  const browser = { clientMachineId: null, localUi: false };
  const remoteHere = { clientMachineId: 'mac-1', localUi: false };
  const localUi = { clientMachineId: null, localUi: true };

  it('offers a desktop-run session on this machine, not elsewhere', () => {
    expect(canOpenCodeModeHere(desktop, remoteHere)).toBe(true);
    expect(canOpenCodeModeHere(desktop, { clientMachineId: 'mac-2', localUi: false })).toBe(false);
    expect(canOpenCodeModeHere(desktop, localUi)).toBe(false);
  });

  it('offers a local-server session with a worktree on the local UI only', () => {
    expect(canOpenCodeModeHere(localSession, localUi)).toBe(true);
    // No worktree yet: the local server makes it when Code mode opens.
    expect(canOpenCodeModeHere({ ...localSession, worktree_path: null }, localUi)).toBe(true);
    expect(canOpenCodeModeHere(localSession, remoteHere)).toBe(false);
  });

  it('offers a local session that works in place or is waiting for its worktree', () => {
    const inPlace = { id: 'l2', runner_kind: null, worktree_path: null, use_worktree: 0 };
    expect(canOpenCodeModeHere(inPlace, localUi)).toBe(true);
    expect(canOpenCodeModeHere({ ...inPlace, use_worktree: 1 }, localUi)).toBe(true);
    expect(canOpenCodeModeHere({ ...inPlace, sidebar_parent_id: 'p' }, localUi)).toBe(false);
    expect(canOpenCodeModeHere(inPlace, browser)).toBe(false);
  });

  it('never offers anything in a plain browser', () => {
    expect(canOpenCodeModeHere(desktop, browser)).toBe(false);
    expect(canOpenCodeModeHere(localSession, browser)).toBe(false);
    expect(canOpenCodeModeHere(null, localUi)).toBe(false);
  });
});

describe('epicManagerWaitLabel', () => {
  it('names the machine the manager waits for', () => {
    expect(epicManagerWaitLabel({ manager_waiting_for_machine: 'Alice MacBook' })).toBe(
      'Manager waiting for Alice MacBook. Updates go out when it reconnects.',
    );
  });

  it('is null when the manager is not waiting', () => {
    expect(epicManagerWaitLabel({})).toBeNull();
    expect(epicManagerWaitLabel({ manager_waiting_for_machine: null })).toBeNull();
    expect(epicManagerWaitLabel(null)).toBeNull();
  });
});
