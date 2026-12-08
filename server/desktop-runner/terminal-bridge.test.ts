import { describe, it, expect, vi } from 'vitest';
import { DesktopRunnerRegistry, type RunnerRegistration } from './registry.js';
import {
  createDesktopRunnerPtyHost,
  mayAttachDesktopTerminal,
  routeDesktopPtyHost,
} from './terminal-bridge.js';
import type { HubToRunnerFrame } from '../../shared/utils/desktopRunnerProtocol.js';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

function setup() {
  const registry = new DesktopRunnerRegistry();
  const sent: HubToRunnerFrame[] = [];
  const reg: RunnerRegistration = registry.register(
    {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders: [{ remoteProjectId: 'proj', folderName: 'proj' }],
    },
    { send: (f) => (sent.push(f), true), close: () => {} },
  );
  const host = createDesktopRunnerPtyHost({
    registry,
    resolve: (id) =>
      id === 's1'
        ? { userId: 'alice', machineId: 'mac-1', machineName: 'Alice Mac', remoteProjectId: 'proj' }
        : null,
  });
  return { registry, sent, reg, host };
}

describe('desktop runner terminal bridge', () => {
  it('opens the pty on the machine, relays output, input and resize, and closes on last detach', async () => {
    const t = setup();
    const onData = vi.fn();
    const attached = await t.host.attach('s1', { id: 'v1', cols: 80, rows: 24, onData });
    expect(attached.snapshot).toBe('');
    expect(t.sent).toContainEqual({
      type: 'pty-open',
      sessionId: 's1',
      remoteProjectId: 'proj',
      cols: 80,
      rows: 24,
    });
    t.reg.handleFrame({ type: 'pty-data', sessionId: 's1', data: b64('$ ls\r\n') });
    expect(onData).toHaveBeenCalledWith('$ ls\r\n');

    const session = t.host.get('s1')!;
    session.write('pwd\r');
    session.resize('v1', 100, 30);
    expect(t.sent).toContainEqual({ type: 'pty-data', sessionId: 's1', data: b64('pwd\r') });
    expect(t.sent).toContainEqual({ type: 'pty-resize', sessionId: 's1', cols: 100, rows: 30 });

    attached.detach();
    expect(t.sent).toContainEqual({ type: 'pty-close', sessionId: 's1' });
    expect(t.host.get('s1')).toBeUndefined();
  });

  it('gives a joining viewer recent output without replaying it to viewers already attached', async () => {
    const t = setup();
    const first = vi.fn();
    const a = await t.host.attach('s1', { id: 'v1', cols: 80, rows: 24, onData: first });
    t.reg.handleFrame({ type: 'pty-data', sessionId: 's1', data: b64('screen\r\n') });
    t.reg.handleFrame({ type: 'pty-data', sessionId: 's1', data: b64('$ ls\r\n') });

    const second = vi.fn();
    const b = await t.host.attach('s1', { id: 'v2', cols: 100, rows: 30, onData: second });
    expect(b.snapshot).toBe('screen\r\n$ ls\r\n');
    expect(t.sent.filter((f) => f.type === 'pty-open')).toHaveLength(1);
    expect(first.mock.calls.map((c) => c[0])).toEqual(['screen\r\n', '$ ls\r\n']);

    t.reg.handleFrame({ type: 'pty-data', sessionId: 's1', data: b64('live') });
    expect(first).toHaveBeenLastCalledWith('live');
    expect(second.mock.calls.map((c) => c[0])).toEqual(['live']);

    b.detach();
    expect(t.sent.some((f) => f.type === 'pty-close')).toBe(false);
    a.detach();
    expect(t.sent).toContainEqual({ type: 'pty-close', sessionId: 's1' });
  });

  it('ends the terminal when the runner exits or disconnects', async () => {
    const t = setup();
    await t.host.attach('s1', { id: 'v1', cols: 80, rows: 24, onData: () => {} });
    const onExit = vi.fn();
    t.host.get('s1')!.onExit(onExit);
    t.reg.handleFrame({ type: 'pty-exit', sessionId: 's1', exitCode: 0 });
    expect(onExit).toHaveBeenCalledWith({ exitCode: 0 });

    const onData = vi.fn();
    await t.host.attach('s1', { id: 'v2', cols: 80, rows: 24, onData });
    const onExit2 = vi.fn();
    t.host.get('s1')!.onExit(onExit2);
    t.reg.unregister();
    expect(onData).toHaveBeenCalledWith('\r\nAlice Mac disconnected.\r\n');
    expect(onExit2).toHaveBeenCalledWith({ exitCode: 1 });
  });

  it('refuses to attach when the machine is offline', async () => {
    const t = setup();
    t.reg.unregister();
    await expect(
      t.host.attach('s1', { id: 'v1', cols: 80, rows: 24, onData: () => {} }),
    ).rejects.toThrow('Offline: Alice Mac is not connected.');
  });

  it('routes only desktop-run sessions to the runner', async () => {
    const t = setup();
    const local = {
      attach: vi.fn().mockResolvedValue({ snapshot: 'local', detach: () => {} }),
      get: vi.fn().mockReturnValue(undefined),
    };
    const routed = routeDesktopPtyHost(local, t.host);
    const other = await routed.attach('s2', { id: 'v', cols: 1, rows: 1, onData: () => {} });
    expect(other.snapshot).toBe('local');
    await routed.attach('s1', { id: 'v', cols: 1, rows: 1, onData: () => {} });
    expect(local.attach).toHaveBeenCalledTimes(1);
  });
});

describe('mayAttachDesktopTerminal', () => {
  const target = { machineId: 'mac-1' };
  const owner = { userId: 'alice', viaApiKey: false };

  it('opens only for the owner in the desktop app on the session machine', () => {
    expect(mayAttachDesktopTerminal(target, 'alice', { ...owner, machineId: 'mac-1' })).toBe(true);
    expect(mayAttachDesktopTerminal(target, 'alice', { ...owner, machineId: 'mac-2' })).toBe(false);
    expect(mayAttachDesktopTerminal(target, 'alice', { ...owner, machineId: null })).toBe(false);
  });

  it('refuses a non-owner naming the machine, and the global key', () => {
    expect(
      mayAttachDesktopTerminal(target, 'alice', {
        userId: 'bob',
        viaApiKey: false,
        machineId: 'mac-1',
      }),
    ).toBe(false);
    expect(
      mayAttachDesktopTerminal(target, 'alice', {
        userId: null,
        viaApiKey: true,
        machineId: 'mac-1',
      }),
    ).toBe(false);
    expect(mayAttachDesktopTerminal(target, null, { ...owner, machineId: 'mac-1' })).toBe(false);
  });

  it("refuses an agent's spawn key, though it carries the owner's id", () => {
    expect(
      mayAttachDesktopTerminal(target, 'alice', {
        ...owner,
        viaSpawnKey: true,
        machineId: 'mac-1',
      }),
    ).toBe(false);
  });
});
