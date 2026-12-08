import { describe, it, expect } from 'vitest';
import { DesktopRunnerRegistry } from './registry.js';
import {
  attachDesktopRunnerStatusBroadcast,
  desktopRunnerLocalSessionsOff,
  desktopRunnerOnline,
  desktopRunnerTarget,
  desktopRunnerState,
  desktopRunUnavailable,
  desktopTurnDecision,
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

const up = { online: true, automatedTurnsAllowed: true };
const refusal = (sender: DesktopTurnSender, ownerId: string | null = 'alice') => {
  const d = desktopTurnDecision(target, ownerId, sender, up);
  return d.action === 'refuse' ? d.message : null;
};

describe('desktopTurnDecision', () => {
  it("lets the owner's own message through", () => {
    expect(desktopTurnDecision(target, 'alice', owner, up)).toEqual({ action: 'allow' });
  });

  it("lets the owner's queued message through (it was checked when queued)", () => {
    expect(
      refusal({ senderUserId: null, fromServer: true, fromQueue: true, queuedByUserId: 'alice' }),
    ).toBeNull();
  });

  it('refuses a queued message whose recorded sender is not the owner', () => {
    expect(
      refusal({ senderUserId: null, fromServer: true, fromQueue: true, queuedByUserId: 'bob' }),
    ).toMatch(/Only its owner can send it messages/);
  });

  it('refuses a queued message with no recorded sender', () => {
    expect(refusal({ senderUserId: null, fromServer: true, fromQueue: true })).toMatch(
      /cannot start a turn on this session/,
    );
  });

  it('refuses a client that claims to be the queue drain', () => {
    // A WebSocket frame that got `_fromQueue` past the strip still carries no recorded sender.
    expect(
      desktopTurnDecision(
        target,
        'alice',
        { senderUserId: 'bob', senderMachineId: null, fromServer: false, fromQueue: true },
        up,
      ),
    ).toMatchObject({ action: 'refuse' });
  });

  it("refuses an owner's agent key minted for another session", () => {
    expect(refusal({ ...owner, agentKeyFromOtherSession: true })).toMatch(
      /An agent in another session cannot start a turn/,
    );
  });

  it('sends a drained typed message back to the queue when the machine dropped', () => {
    expect(
      desktopTurnDecision(
        target,
        'alice',
        { senderUserId: null, fromServer: true, fromQueue: true, queuedByUserId: 'alice' },
        { online: false, automatedTurnsAllowed: true },
      ),
    ).toEqual({
      action: 'queue',
      message: 'Alice Mac is offline. Your message will be sent when it reconnects.',
    });
  });

  it.each([
    ['another machine', 'mac-2'],
    ['a plain browser or mobile (no machine id)', null],
    ['an untagged client', undefined],
  ])('lets the owner send from %s', (_label, senderMachineId) => {
    expect(desktopTurnDecision(target, 'alice', { ...owner, senderMachineId }, up)).toEqual({
      action: 'allow',
    });
  });

  it("queues the owner's message while the machine is offline", () => {
    const offline = { online: false, automatedTurnsAllowed: true };
    expect(
      desktopTurnDecision(target, 'alice', { ...owner, senderMachineId: null }, offline),
    ).toEqual({
      action: 'queue',
      message: 'Alice Mac is offline. Your message will be sent when it reconnects.',
    });
  });

  it('refuses a non-owner who forges the machine id on an offline machine too', () => {
    const offline = { online: false, automatedTurnsAllowed: true };
    expect(
      desktopTurnDecision(
        target,
        'alice',
        { ...owner, senderUserId: 'bob', senderMachineId: 'mac-1' },
        offline,
      ),
    ).toMatchObject({ action: 'refuse', code: 'not_owner' });
  });

  it('refuses another user, even on the owning machine', () => {
    expect(refusal({ ...owner, senderUserId: 'bob', senderMachineId: 'mac-1' })).toMatch(
      /Only its owner can send it messages/,
    );
    expect(refusal({ ...owner, senderUserId: 'bob' })).toMatch(/Only its owner/);
  });

  it.each([
    ['sessionPollerRun', 'A session poller'],
    ['epicManagerWake', 'The epic manager'],
    ['fromAutonomousDispatch', 'Epic phase dispatch'],
    ['finalizeInternal', 'Finalize automation'],
    ['backgroundShellWake', 'A background shell wake-up'],
    ['autoResume', 'Crash resume'],
  ] as const)('refuses %s without a source by name, even when queued', (flag, name) => {
    expect(refusal({ senderUserId: null, fromServer: true, fromQueue: true, [flag]: true })).toBe(
      `${name} cannot start a turn on this session: it runs on Alice Mac, and the Hub cannot tell that its owner set it up.`,
    );
  });

  it('checks queued automation again, holding it when the machine went offline', () => {
    const sender: DesktopTurnSender = {
      senderUserId: null,
      fromServer: true,
      fromQueue: true,
      source: { kind: 'poller', actingForUserId: 'alice', ref: 'p1' },
    };
    const offline = { online: false, automatedTurnsAllowed: true };
    expect(desktopTurnDecision(target, 'alice', sender, offline)).toMatchObject({
      action: 'hold',
    });
    expect(
      desktopTurnDecision(
        target,
        'alice',
        { ...sender, source: { ...sender.source!, actingForUserId: 'bob' } },
        up,
      ),
    ).toMatchObject({ action: 'refuse', code: 'not_owners_automation' });
  });

  it('refuses a server-side sender with no source (REST, kanban assign)', () => {
    expect(refusal({ senderUserId: null, fromServer: true, fromQueue: false })).toMatch(
      /^An automated sender cannot start a turn/,
    );
  });

  it('lets a poller the owner started run, and holds it while the machine is offline', () => {
    const sender: DesktopTurnSender = {
      senderUserId: null,
      fromServer: true,
      fromQueue: false,
      sessionPollerRun: true,
      source: { kind: 'poller', actingForUserId: 'alice', ref: 'p1' },
    };
    expect(desktopTurnDecision(target, 'alice', sender, up)).toEqual({ action: 'allow' });
    expect(
      desktopTurnDecision(target, 'alice', sender, { online: false, automatedTurnsAllowed: true }),
    ).toMatchObject({ action: 'hold' });
    expect(
      desktopTurnDecision(target, 'alice', sender, {
        online: false,
        automatedTurnsAllowed: true,
        localSessionsOff: true,
      }),
    ).toMatchObject({ action: 'refuse', code: 'local_sessions_off' });
  });
});

describe('entry point messages', () => {
  it('names the refused thing', () => {
    expect(desktopRunUnavailable(target, 'Session pollers')).toMatch(/^Session pollers is not/);
  });
});

describe('desktopRunnerState', () => {
  it('reads online and the automation switch from the registry, defaulting the switch on', () => {
    const registry = new DesktopRunnerRegistry();
    expect(desktopRunnerState('alice', target, registry)).toEqual({
      online: false,
      automatedTurnsAllowed: true,
      localSessionsOff: false,
    });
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
    expect(desktopRunnerState('alice', target, registry)).toEqual({
      online: true,
      automatedTurnsAllowed: true,
      localSessionsOff: false,
    });
    reg.handleFrame({ type: 'runner-settings', automatedTurns: false });
    expect(desktopRunnerState('alice', target, registry).automatedTurnsAllowed).toBe(false);
    expect(desktopRunnerState(null, target, registry).online).toBe(false);
  });

  it('reports local sessions turned off until the machine connects again', () => {
    const registry = new DesktopRunnerRegistry();
    const info = {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders: [],
    };
    const transport = { send: () => true, close: () => {} };
    registry.register(info, transport).unregister();
    expect(desktopRunnerState('alice', target, registry).localSessionsOff).toBe(false);
    registry.register(info, transport).unregister({ turnedOff: true });
    expect(desktopRunnerState('alice', target, registry)).toMatchObject({
      online: false,
      localSessionsOff: true,
    });
    registry.register(info, transport);
    expect(desktopRunnerState('alice', target, registry).localSessionsOff).toBe(false);
  });

  it('takes the switch from hello', () => {
    const registry = new DesktopRunnerRegistry();
    registry.register(
      {
        userId: 'alice',
        machineId: 'mac-1',
        machineName: 'Alice Mac',
        appVersion: '1',
        folders: [],
        automatedTurns: false,
      },
      { send: () => true, close: () => {} },
    );
    expect(desktopRunnerState('alice', target, registry).automatedTurnsAllowed).toBe(false);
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
        localSessionsOff: false,
      },
      {
        type: 'desktop_runner_status',
        ownerUserId: 'alice',
        machineId: 'mac-1',
        machineName: 'Alice Mac',
        online: false,
        localSessionsOff: false,
      },
    ]);
  });

  it('reports and broadcasts local sessions turned off, and clears it on reconnect', () => {
    const registry = new DesktopRunnerRegistry();
    const events: Record<string, unknown>[] = [];
    const detach = attachDesktopRunnerStatusBroadcast(registry, (e) => events.push(e));
    const row = { id: 's1', runner_kind: 'desktop' as const, runner_machine_id: 'mac-1' };
    const ownerOf = () => 'alice';
    const info = {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders: [],
    };
    const transport = { send: () => true, close: () => {} };
    expect(desktopRunnerLocalSessionsOff(row, registry, ownerOf)).toBe(false);
    expect(desktopRunnerLocalSessionsOff({ id: 's2' }, registry, ownerOf)).toBeNull();
    registry.register(info, transport).unregister({ turnedOff: true });
    expect(desktopRunnerLocalSessionsOff(row, registry, ownerOf)).toBe(true);
    expect(desktopRunnerLocalSessionsOff(row, registry, () => null)).toBe(false);
    registry.register(info, transport);
    expect(desktopRunnerLocalSessionsOff(row, registry, ownerOf)).toBe(false);
    detach();
    expect(events.map((e) => [e.online, e.localSessionsOff])).toEqual([
      [true, false],
      [false, true],
      [true, false],
    ]);
  });
});
