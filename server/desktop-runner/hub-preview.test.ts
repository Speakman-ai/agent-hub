import { describe, expect, it, vi } from 'vitest';
import type { HubToRunnerFrame } from '../../shared/utils/desktopRunnerProtocol.js';
import { createDesktopPreviewHub, localDevServerSpecFromConfig } from './hub-preview.js';
import { DesktopRunnerRegistry } from './registry.js';

const SESSION = {
  id: 's1',
  runner_kind: 'desktop' as const,
  runner_machine_id: 'm1',
  runner_machine_name: 'Laptop',
  deleted_at: null,
};

function setup(capabilities: Array<'preview'> | null = ['preview']) {
  const registry = new DesktopRunnerRegistry();
  const sent: HubToRunnerFrame[] = [];
  const reg = registry.register(
    {
      userId: 'u1',
      machineId: 'm1',
      machineName: 'Laptop',
      appVersion: '1',
      folders: [{ remoteProjectId: 'p1', folderName: 'app' }],
      ...(capabilities ? { capabilities } : {}),
    },
    { send: (f) => (sent.push(f), true), close: () => {} },
  );
  const broadcast = vi.fn();
  const sessions: Record<string, typeof SESSION | { id: string }> = {
    s1: SESSION,
    cloud: { id: 'cloud' },
  };
  const hub = createDesktopPreviewHub({
    registry,
    getSession: (id) => sessions[id] as never,
    ownerOf: (id) => (id in sessions ? 'u1' : null),
    broadcast,
    preferredPort: () => 5173,
  });
  return { registry, reg, sent, broadcast, hub };
}

const status = (over: Record<string, unknown> = {}) => ({
  type: 'preview-status' as const,
  sessionId: 's1',
  ports: [3000, 5173],
  server: 'idle' as const,
  message: null,
  logTail: [],
  ...over,
});

describe('desktop preview hub', () => {
  it('turns a runner report into a localhost preview event marked with the machine', () => {
    const t = setup();
    t.reg.handleFrame(status());
    expect(t.broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'agenthub_preview',
        kind: 'preview',
        sessionId: 's1',
        fullUrl: 'http://localhost:5173',
        port: 5173,
        runsOn: { machineId: 'm1', machineName: 'Laptop' },
        ports: [
          { internalPort: 3000, label: 'localhost', primary: false, url: 'http://localhost:3000' },
          { internalPort: 5173, label: 'localhost', primary: true, url: 'http://localhost:5173' },
        ],
      }),
    );
    t.reg.handleFrame(status({ ports: [] }));
    expect(t.broadcast).toHaveBeenLastCalledWith({
      type: 'agenthub_preview',
      kind: 'preview_stopped',
      sessionId: 's1',
    });
  });

  it('ignores reports about sessions that do not run on the reporting machine or user', () => {
    const t = setup();
    const other = t.registry.register(
      { userId: 'u2', machineId: 'm1', machineName: 'x', appVersion: '1', folders: [] },
      { send: () => true, close: () => {} },
    );
    other.handleFrame(status());
    t.reg.handleFrame(status({ sessionId: 'cloud' }));
    expect(t.broadcast).not.toHaveBeenCalled();
    expect(t.hub.eventFor('s1')).toBeNull();
  });

  it('owner-only start sends the dev server spec; state renews the watch', () => {
    const t = setup();
    expect(t.hub.start('s1', 'u2', 'p1', { startCommand: 'npm run dev' })).toMatchObject({
      ok: false,
      statusCode: 404,
    });
    expect(
      t.hub.start('s1', 'u1', 'p1', {
        startCommand: 'npm run dev',
        env: { A: '1' },
        secretKeys: ['SECRET'],
        portMap: [{ internalPort: 5173, label: 'web' }],
      }),
    ).toEqual({ ok: true });
    expect(t.sent.at(-1)).toEqual({
      type: 'preview-start',
      sessionId: 's1',
      remoteProjectId: 'p1',
      devServer: {
        startCommand: 'npm run dev',
        buildCommand: null,
        cwd: null,
        env: { A: '1' },
        port: 5173,
      },
    });
    expect(t.hub.stateEvent('s1', 'u1', 'p1')).toBeNull();
    expect(t.sent.at(-1)).toEqual({
      type: 'preview-watch',
      sessionId: 's1',
      remoteProjectId: 'p1',
    });
    expect(t.hub.stop('s1', 'u1')).toEqual({ ok: true });
    expect(t.sent.at(-1)).toEqual({ type: 'preview-stop', sessionId: 's1' });
  });

  it('explains when the app is too old or offline', () => {
    const old = setup(null);
    expect(old.hub.start('s1', 'u1', 'p1', { startCommand: 'x' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('too old'),
    });
    const t = setup();
    t.reg.unregister();
    expect(t.hub.stop('s1', 'u1')).toMatchObject({
      ok: false,
      error: expect.stringContaining('Offline: Laptop'),
    });
  });

  it('drops a machine’s previews when it disconnects', () => {
    const t = setup();
    t.reg.handleFrame(status());
    t.reg.unregister();
    expect(t.hub.eventFor('s1')).toBeNull();
    expect(t.broadcast).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'preview_stopped' }),
    );
  });

  it('only handles desktop-run sessions', () => {
    const t = setup();
    expect(t.hub.handles('s1')).toBe(true);
    expect(t.hub.handles('cloud')).toBe(false);
  });

  it('never sends secrets to the runner', () => {
    expect(
      localDevServerSpecFromConfig({
        startCommand: 'npm start',
        secretKeys: ['DB_PASSWORD'],
        env: { PUBLIC: '1' },
      }),
    ).toEqual({
      startCommand: 'npm start',
      buildCommand: null,
      cwd: null,
      env: { PUBLIC: '1' },
      port: null,
    });
    expect(localDevServerSpecFromConfig({ startCommand: ' ' })).toBeNull();
  });
});
