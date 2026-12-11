import { describe, expect, it } from 'vitest';
import { localRunnerPreviewEvent, readLocalPreviewMachine } from './local-preview-state.js';

const machine = { machineId: 'm-1', machineName: 'Laptop' };

describe('readLocalPreviewMachine', () => {
  it('reads the runner machine id main stores and names the machine by host', () => {
    expect(
      readLocalPreviewMachine(
        '/data',
        (file) => {
          expect(file).toBe('/data/desktop-runner.json');
          return JSON.stringify({ machineId: 'm-1' });
        },
        () => 'Laptop',
      ),
    ).toEqual(machine);
    expect(
      readLocalPreviewMachine(
        '/data',
        () => '{}',
        () => 'Laptop',
      ),
    ).toBeNull();
    expect(
      readLocalPreviewMachine(
        '/data',
        () => {
          throw new Error('ENOENT');
        },
        () => 'Laptop',
      ),
    ).toBeNull();
  });
});

describe('localRunnerPreviewEvent', () => {
  const snapshot = (ports: number[]) => ({
    sessionId: 's1',
    ports,
    server: 'idle' as const,
    message: null,
    logTail: [],
    configuredPort: null,
    hasDevServer: false,
  });

  it('answers the detected ports as the Hub would, with this machine as runsOn', async () => {
    const event = await localRunnerPreviewEvent(
      's1',
      { refresh: async () => snapshot([8000, 4200]) },
      machine,
    );
    expect(event).toMatchObject({
      type: 'agenthub_preview',
      kind: 'preview',
      sessionId: 's1',
      fullUrl: 'http://localhost:4200',
      port: 4200,
      runsOn: machine,
    });
    expect(
      (event as { ports: Array<{ internalPort: number }> }).ports.map((p) => p.internalPort),
    ).toEqual([8000, 4200]);
  });

  it('starts the watch for a session this machine runs that no turn tracked yet', async () => {
    let tracked = false;
    const source = {
      refresh: async () => (tracked ? snapshot([4200]) : null),
      watchForWindow: async () => {
        tracked = true;
        return true;
      },
    };
    expect(await localRunnerPreviewEvent('s1', source, machine)).toMatchObject({
      kind: 'preview',
      port: 4200,
    });
    const refused = { refresh: async () => null, watchForWindow: async () => false };
    expect(await localRunnerPreviewEvent('s1', refused, machine)).toBeUndefined();
  });

  it('answers null while nothing listens, and leaves untracked sessions to other sources', async () => {
    expect(
      await localRunnerPreviewEvent('s1', { refresh: async () => snapshot([]) }, machine),
    ).toBeNull();
    expect(
      await localRunnerPreviewEvent('s1', { refresh: async () => null }, machine),
    ).toBeUndefined();
    expect(await localRunnerPreviewEvent('s1', null, machine)).toBeUndefined();
    expect(
      await localRunnerPreviewEvent('s1', { refresh: async () => snapshot([4200]) }, null),
    ).toBeUndefined();
  });
});
