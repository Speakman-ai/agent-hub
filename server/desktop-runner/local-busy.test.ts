import { describe, it, expect, vi } from 'vitest';
import type { ChildProcess } from 'child_process';
import type { ActiveChatProcess } from '../active-chat-process.js';
import { createAgentActivity } from '../devtools/agent-activity.js';
import {
  busyRefusalMessage,
  formatBusyFor,
  isLocalSessionBusy,
  isStaleHostProcess,
  type LocalSessionBusyDeps,
} from './local-busy.js';

function hostHandle(child: Partial<ChildProcess>): ActiveChatProcess {
  return {
    kind: 'host',
    hostChild: { exitCode: null, signalCode: null, pid: 4242, ...child } as ChildProcess,
    kill: vi.fn(),
  };
}

function deps(over: Partial<LocalSessionBusyDeps> = {}): LocalSessionBusyDeps {
  return {
    activeProcesses: new Map(),
    hasQueuedMessage: () => false,
    interactionActive: () => false,
    turnTailPending: () => false,
    isPidAlive: () => true,
    logger: { warn: () => {} },
    ...over,
  };
}

describe('isLocalSessionBusy', () => {
  it('is busy while a live CLI is registered', () => {
    const d = deps();
    d.activeProcesses.set('s1', hostHandle({}));
    expect(isLocalSessionBusy(d, 's1')).toBe(true);
  });

  it('stays busy between a CLI exit and the continuation it schedules', () => {
    // The incident: nothing registered, but the exit handler / continuation is pending.
    expect(isLocalSessionBusy(deps({ interactionActive: () => true }), 's1')).toBe(true);
    expect(isLocalSessionBusy(deps({ turnTailPending: () => true }), 's1')).toBe(true);
    expect(isLocalSessionBusy(deps({ hasQueuedMessage: () => true }), 's1')).toBe(true);
    expect(isLocalSessionBusy(deps(), 's1')).toBe(false);
  });

  it('releases a lock whose CLI already exited instead of refusing', () => {
    const d = deps();
    d.activeProcesses.set('s1', hostHandle({ exitCode: 0 } as Partial<ChildProcess>));
    expect(isLocalSessionBusy(d, 's1')).toBe(false);
    expect(d.activeProcesses.has('s1')).toBe(false);
  });

  it('releases a lock whose CLI pid is gone', () => {
    const d = deps({ isPidAlive: () => false });
    d.activeProcesses.set('s1', hostHandle({}));
    expect(isLocalSessionBusy(d, 's1')).toBe(false);
    expect(d.activeProcesses.has('s1')).toBe(false);
  });

  it('keeps an exited CLI registered while its close handler runs, so the continuation and tail still run', async () => {
    const activity = createAgentActivity({ onIdle: () => {} });
    const d = deps({ interactionActive: (id) => activity.isActive(id) });
    const child: Partial<ChildProcess> = { exitCode: null, signalCode: null, pid: 4242 };
    const handle = hostHandle(child);
    // Spawn, as chat.ts does: begin the interaction and register the handle.
    const release = activity.begin('s1');
    d.activeProcesses.set('s1', handle);

    // `exit` fired (exit code set) but `close` processing is suspended, e.g.
    // on codexEventHandler.drain() or the turn-end snapshot.
    (handle.hostChild as { exitCode: number | null }).exitCode = 0;
    let resumeClose!: () => void;
    const suspended = new Promise<void>((r) => (resumeClose = r));
    const ran: string[] = [];
    const onTurnClose = async () => {
      await suspended;
      const stillCurrent = d.activeProcesses.get('s1') === handle;
      if (!stillCurrent) {
        ran.push('displaced');
        return;
      }
      d.activeProcesses.delete('s1');
      ran.push('continuation', 'tail');
    };
    const closing = (async () => {
      try {
        await onTurnClose();
      } finally {
        release();
      }
    })();

    // The desktop host polls every 500 ms while the close handler waits.
    for (let i = 0; i < 5; i++) expect(isLocalSessionBusy(d, 's1')).toBe(true);
    expect(d.activeProcesses.get('s1')).toBe(handle);

    resumeClose();
    await closing;
    expect(ran).toEqual(['continuation', 'tail']);
  });

  it('never treats a guest process as stale: it has no pid to check', () => {
    const guest: ActiveChatProcess = { kind: 'guest', kill: vi.fn() };
    expect(isStaleHostProcess(guest, () => false)).toBe(false);
  });
});

describe('busyRefusalMessage', () => {
  it('says how long the session has been busy when known', () => {
    expect(busyRefusalMessage(0, 4.5 * 60_000)).toBe(
      'A turn is already running for this session on this computer (running for 4 min).',
    );
    expect(busyRefusalMessage(null)).toBe(
      'A turn is already running for this session on this computer.',
    );
    expect(formatBusyFor(80 * 60_000)).toBe('1 h 20 min');
    expect(formatBusyFor(10_000)).toBe('less than a minute');
  });
});
