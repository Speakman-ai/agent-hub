import Database from 'better-sqlite3';
import { describe, it, expect } from 'vitest';
import { DesktopRunnerRegistry } from './registry.js';
import { desktopRunnerState, desktopTurnDecision } from './session-runner.js';
import { SqliteTurnedOffStore } from './turned-off-store.js';

const info = {
  userId: 'alice',
  machineId: 'mac-1',
  machineName: 'Alice Mac',
  appVersion: '1',
  folders: [],
};
const transport = { send: () => true, close: () => {} };
const target = { kind: 'desktop' as const, machineId: 'mac-1', machineName: 'Alice Mac' };

function registryOver(db: Database.Database, now?: () => Date): DesktopRunnerRegistry {
  const registry = new DesktopRunnerRegistry();
  registry.setTurnedOffStore(new SqliteTurnedOffStore(db, now ? { now } : {}));
  return registry;
}

function rows(db: Database.Database): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM desktop_runner_turned_off').get() as { n: number })
    .n;
}

describe('SqliteTurnedOffStore', () => {
  it('keeps the refusal for a new registry over the same database', () => {
    const db = new Database(':memory:');
    registryOver(db).register(info, transport).unregister({ turnedOff: true });

    const restarted = registryOver(db);
    expect(restarted.localSessionsTurnedOff('alice', 'mac-1')).toBe(true);
    const state = desktopRunnerState('alice', target, restarted);
    const owner = {
      senderUserId: 'alice',
      senderMachineId: null,
      fromServer: false,
      fromQueue: false,
    };
    const typed = desktopTurnDecision(target, 'alice', owner, state);
    expect(typed).toMatchObject({ action: 'refuse', code: 'local_sessions_off' });
    expect(typed.action === 'refuse' && typed.message).toMatch(/turned off in the desktop app/);
    const automated = desktopTurnDecision(
      target,
      'alice',
      {
        ...owner,
        fromServer: true,
        source: { kind: 'poller', actingForUserId: 'alice', ref: 'p1' },
      },
      state,
    );
    expect(automated).toMatchObject({ action: 'refuse', code: 'local_sessions_off' });
  });

  it('writes a row only on a turned-off close and clears it when the machine connects', () => {
    const db = new Database(':memory:');
    const registry = registryOver(db);
    registry.register(info, transport).unregister();
    expect(rows(db)).toBe(0);
    registry.register(info, transport).unregister({ turnedOff: true });
    expect(rows(db)).toBe(1);
    registryOver(db).register(info, transport);
    expect(rows(db)).toBe(0);
    expect(registry.localSessionsTurnedOff('alice', 'mac-1')).toBe(false);
  });

  it('scopes the row to the user and machine', () => {
    const db = new Database(':memory:');
    registryOver(db).register(info, transport).unregister({ turnedOff: true });
    const registry = registryOver(db);
    expect(registry.localSessionsTurnedOff('bob', 'mac-1')).toBe(false);
    expect(registry.localSessionsTurnedOff('alice', 'mac-2')).toBe(false);
  });

  it('ignores and prunes rows past the age limit', () => {
    const db = new Database(':memory:');
    let now = new Date('2026-01-01T00:00:00Z');
    const clock = () => now;
    const store = new SqliteTurnedOffStore(db, { now: clock, maxAgeDays: 10 });
    store.add('alice', 'mac-1');
    now = new Date('2026-01-12T00:00:00Z');
    expect(store.has('alice', 'mac-1')).toBe(false);
    expect(rows(db)).toBe(1);
    new SqliteTurnedOffStore(db, { now: clock, maxAgeDays: 10 });
    expect(rows(db)).toBe(0);
  });
});
