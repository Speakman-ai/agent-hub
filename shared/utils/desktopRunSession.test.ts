import { describe, it, expect } from 'vitest';
import {
  applyDesktopRunnerStatus,
  canOpenCodeMode,
  canOpenCodeModeHere,
  desktopRunComposerState,
  desktopRunFinalizeBlock,
  desktopRunMachineBoundReason,
  desktopRunOfflineReason,
  epicManagerWaitLabel,
  isDesktopRunnerStatusEvent,
  runsOnLabel,
  sessionTerminalAvailable,
} from './desktopRunSession';

const desktop = {
  id: 's1',
  owner_user_id: 'alice',
  runner_kind: 'desktop',
  runner_machine_id: 'mac-1',
  runner_machine_name: 'Alice Mac',
  runner_online: true,
};

describe('desktop-run session helpers', () => {
  it('has a terminal when the Hub allows one or the shell is on a desktop', () => {
    expect(sessionTerminalAvailable({ runner_kind: null }, true)).toBe(true);
    expect(sessionTerminalAvailable({ runner_kind: null }, false)).toBe(false);
    expect(sessionTerminalAvailable(null, false)).toBe(false);
    expect(sessionTerminalAvailable(desktop, false)).toBe(true);
  });

  it('labels only desktop-run sessions', () => {
    expect(runsOnLabel(desktop)).toBe('Runs on Alice Mac');
    expect(runsOnLabel({ runner_kind: null })).toBeNull();
    expect(runsOnLabel({ ...desktop, runner_machine_name: '' })).toBe('Runs on mac-1');
  });

  // Every device the owner may use: the desktop app on that machine, another
  // machine's desktop app, and web or mobile (no machine id).
  const ownerDevices = [
    ['on the session machine', 'mac-1'],
    ['on another machine', 'mac-2'],
    ['on web or mobile', null],
  ] as const;

  it.each(ownerDevices)('enables the composer for the owner %s, naming the machine', (_l, m) => {
    expect(desktopRunComposerState(desktop, { clientMachineId: m, viewerUserId: 'alice' })).toEqual(
      { block: null, note: 'Runs on Alice Mac' },
    );
  });

  it.each(ownerDevices)('says a message from %s will wait for an offline machine', (_l, m) => {
    expect(
      desktopRunComposerState(
        { ...desktop, runner_online: false },
        { clientMachineId: m, viewerUserId: 'alice' },
      ),
    ).toEqual({
      block: null,
      note: 'Alice Mac is offline. Your message will be sent when it reconnects.',
    });
  });

  it.each(ownerDevices)(
    'blocks sending from %s with the reason when local sessions are turned off there',
    (_l, m) => {
      expect(
        desktopRunComposerState(
          { ...desktop, runner_online: false, runner_local_sessions_off: true },
          { clientMachineId: m, viewerUserId: 'alice' },
        ),
      ).toEqual({
        block:
          'Local sessions are turned off for this Hub on Alice Mac. Turn them on in the desktop app there to send messages.',
        note: null,
      });
    },
  );

  it('ignores a stale turned-off flag once the machine is online', () => {
    expect(
      desktopRunComposerState(
        { ...desktop, runner_online: true, runner_local_sessions_off: true },
        { clientMachineId: null, viewerUserId: 'alice' },
      ),
    ).toEqual({ block: null, note: 'Runs on Alice Mac' });
  });

  it('keeps the composer read-only for anyone but the owner, on any device', () => {
    const readOnly = {
      block: 'Runs on Alice Mac. Only its owner can send it messages.',
      note: null,
    };
    for (const clientMachineId of ['mac-1', 'mac-2', null]) {
      expect(desktopRunComposerState(desktop, { clientMachineId, viewerUserId: 'bob' })).toEqual(
        readOnly,
      );
    }
  });

  it('enables the composer when the client does not know its user (the server still checks)', () => {
    expect(desktopRunComposerState(desktop, { clientMachineId: null, viewerUserId: null })).toEqual(
      { block: null, note: 'Runs on Alice Mac' },
    );
  });

  it('never touches a session with no runner target, such as one handed off to the Hub', () => {
    const handedOff = { ...desktop, runner_kind: null, runner_machine_id: null };
    const none = { block: null, note: null };
    const bob = { clientMachineId: 'mac-2', viewerUserId: 'bob' };
    expect(desktopRunComposerState(handedOff, bob)).toEqual(none);
    expect(desktopRunComposerState({ runner_online: false }, bob)).toEqual(none);
    expect(desktopRunComposerState(null, bob)).toEqual(none);
  });

  it('opens machine-bound surfaces only in the desktop app on the session machine', () => {
    expect(desktopRunMachineBoundReason(desktop, 'mac-1')).toBeNull();
    expect(desktopRunMachineBoundReason(desktop, 'mac-2')).toBe('Opens on Alice Mac');
    expect(desktopRunMachineBoundReason(desktop, null)).toBe('Opens on Alice Mac');
    expect(desktopRunMachineBoundReason({ runner_kind: null }, null)).toBeNull();
  });

  it('reports offline status for labels regardless of the client machine', () => {
    expect(desktopRunOfflineReason(desktop)).toBeNull();
    expect(desktopRunOfflineReason({ ...desktop, runner_online: false })).toBe(
      'Offline: Alice Mac is not connected',
    );
    expect(
      desktopRunOfflineReason({
        ...desktop,
        runner_online: false,
        runner_local_sessions_off: true,
      }),
    ).toBe('Local sessions are turned off on Alice Mac');
  });

  it('applies the turned-off flag from a status event and clears it on reconnect', () => {
    const off = {
      type: 'desktop_runner_status' as const,
      machineId: 'mac-1',
      online: false,
      localSessionsOff: true,
    };
    const [turnedOff] = applyDesktopRunnerStatus([desktop], off);
    expect(turnedOff).toMatchObject({ runner_online: false, runner_local_sessions_off: true });
    const offline = { ...off, localSessionsOff: false };
    expect(applyDesktopRunnerStatus([turnedOff!], offline)[0]).toMatchObject({
      runner_online: false,
      runner_local_sessions_off: false,
    });
    const [back] = applyDesktopRunnerStatus([turnedOff!], { ...off, online: true });
    expect(back).toMatchObject({ runner_online: true, runner_local_sessions_off: false });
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

describe("another person's machine", () => {
  const theirs = {
    ...desktop,
    runner_machine_id: null,
    runner_machine_name: "another person's computer",
    runner_machine_other_person: true,
    runner_online: null,
  };
  it('reads as desktop-run without naming the machine and opens or finalizes nowhere', () => {
    expect(runsOnLabel(theirs)).toBe("Runs on another person's computer");
    expect(desktopRunComposerState(theirs, { clientMachineId: null, viewerUserId: 'bob' })).toEqual(
      {
        block: "Runs on another person's computer. Only its owner can send it messages.",
        note: null,
      },
    );
    expect(desktopRunFinalizeBlock(theirs, null)).toContain('Start Finalize from');
    expect(desktopRunMachineBoundReason(theirs, null)).toBe("Opens on another person's computer");
    expect(canOpenCodeMode(theirs, null)).toBe(false);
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
