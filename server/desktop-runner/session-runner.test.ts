import { describe, it, expect } from 'vitest';
import { DesktopRunnerRegistry } from './registry.js';
import {
  attachDesktopRunnerStatusBroadcast,
  desktopRunnerOnline,
  desktopRunnerTarget,
  desktopTurnRefusal,
  type DesktopTurnSender,
} from './session-runner.js';

const target = { kind: 'desktop' as const, machineId: 'mac-1', machineName: 'Alice Mac' };
const owner: DesktopTurnSender = {
  senderUserId: 'alice',
  senderMachineId: 'mac-1',
  fromServer: false,
  fromQueue: false,
};

describe('desktopRunnerTarget', () => {
  it('reads the target only from desktop rows with a machine id', () => {
    expect(
      desktopRunnerTarget({
        runner_kind: 'desktop',
        runner_machine_id: 'm',
        runner_machine_name: 'M',
      }),
    ).toEqual({ kind: 'desktop', machineId: 'm', machineName: 'M' });
    expect(desktopRunnerTarget({ runner_kind: 'desktop', runner_machine_id: null })).toBeNull();
    expect(desktopRunnerTarget({ runner_kind: null })).toBeNull();
    expect(desktopRunnerTarget(undefined)).toBeNull();
  });
});

describe('desktopTurnRefusal', () => {
  it("lets the owner's own message through", () => {
    expect(desktopTurnRefusal(target, 'alice', owner)).toBeNull();
  });

  it('lets a queued message through (it was checked when queued)', () => {
    expect(
      desktopTurnRefusal(target, 'alice', {
        senderUserId: null,
        fromServer: true,
        fromQueue: true,
      }),
    ).toBeNull();
  });

  it.each([
    ['another machine', 'mac-2'],
    ['a plain browser or mobile (no machine id)', null],
    ['an untagged client', undefined],
  ])('refuses the owner sending from %s', (_label, senderMachineId) => {
    expect(desktopTurnRefusal(target, 'alice', { ...owner, senderMachineId })).toBe(
      'This session runs on Alice Mac. Send messages from the desktop app there.',
    );
  });

  it('refuses another user even on the owning machine', () => {
    expect(
      desktopTurnRefusal(target, 'alice', {
        ...owner,
        senderUserId: 'bob',
        senderMachineId: 'mac-1',
      }),
    ).toMatch(/Only its owner can send it messages/);
  });

  it('refuses another user', () => {
    expect(desktopTurnRefusal(target, 'alice', { ...owner, senderUserId: 'bob' })).toMatch(
      /Only its owner can send it messages/,
    );
  });

  it.each([
    ['sessionPollerRun', 'A session poller'],
    ['epicManagerWake', 'The epic manager'],
    ['fromAutonomousDispatch', 'Autonomous dispatch'],
    ['finalizeInternal', 'Finalize'],
    ['backgroundShellWake', 'A background shell wake-up'],
    ['autoResume', 'Crash resume'],
  ] as const)('refuses %s by name, even when queued', (flag, name) => {
    const refusal = desktopTurnRefusal(target, 'alice', {
      senderUserId: null,
      fromServer: true,
      fromQueue: true,
      [flag]: true,
    });
    expect(refusal).toBe(
      `${name} cannot use this session: it runs on Alice Mac, and only its owner can send it messages.`,
    );
  });

  it('refuses a server-side sender with no automation flag (REST, kanban assign)', () => {
    expect(
      desktopTurnRefusal(target, 'alice', {
        senderUserId: null,
        fromServer: true,
        fromQueue: false,
      }),
    ).toMatch(/An automated sender cannot use this session/);
  });
});

describe('desktop runner status', () => {
  it('reports online from the registry and broadcasts connect and disconnect to the owner', () => {
    const registry = new DesktopRunnerRegistry();
    const events: Record<string, unknown>[] = [];
    const detach = attachDesktopRunnerStatusBroadcast(registry, (e) => events.push(e));
    const row = { id: 's1', runner_kind: 'desktop' as const, runner_machine_id: 'mac-1' };
    const ownerOf = () => 'alice';
    expect(desktopRunnerOnline(row, registry, ownerOf)).toBe(false);
    const reg = registry.register(
      {
        userId: 'alice',
        machineId: 'mac-1',
        machineName: 'Alice Mac',
        appVersion: '1',
        folders: [],
      },
      { send: () => true, close: () => {} },
    );
    expect(desktopRunnerOnline(row, registry, ownerOf)).toBe(true);
    expect(desktopRunnerOnline({ id: 's2' }, registry, ownerOf)).toBeNull();
    reg.unregister();
    detach();
    expect(events).toEqual([
      {
        type: 'desktop_runner_status',
        ownerUserId: 'alice',
        machineId: 'mac-1',
        machineName: 'Alice Mac',
        online: true,
      },
      {
        type: 'desktop_runner_status',
        ownerUserId: 'alice',
        machineId: 'mac-1',
        machineName: 'Alice Mac',
        online: false,
      },
    ]);
  });
});
