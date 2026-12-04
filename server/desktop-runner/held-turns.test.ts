import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attachHeldTurnDelivery,
  DesktopHeldTurnStore,
  dropDesktopHeldTurns,
  heldTurnPayload,
  setDesktopHeldTurnStore,
  type HeldTurn,
} from './held-turns.js';
import { DesktopRunnerRegistry } from './registry.js';

const source = { kind: 'poller' as const, actingForUserId: 'alice', ref: 'p1' };

function setup(ttlMs = 60_000, maxPerSession?: number) {
  const db = new Database(':memory:');
  let now = new Date('2026-12-04T10:00:00Z');
  const clock = () => now;
  const store = new DesktopHeldTurnStore(db, {
    ttlMs,
    now: clock,
    ...(maxPerSession ? { maxPerSession } : {}),
  });
  const hold = (sessionId: string, content: string) =>
    store.hold({
      sessionId,
      ownerUserId: 'alice',
      machineId: 'mac-1',
      source,
      payload: { type: 'chat', agentId: 'a', sessionId, content },
    });
  return {
    db,
    store,
    hold,
    clock,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

function connect(registry: DesktopRunnerRegistry, automatedTurns?: boolean) {
  return registry.register(
    {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders: [],
      ...(automatedTurns !== undefined ? { automatedTurns } : {}),
    },
    { send: () => true, close: () => {} },
  );
}

function manualTimers() {
  const sweeps: Array<() => void> = [];
  return {
    setInterval: (fn: () => void) => {
      sweeps.push(fn);
      return sweeps.length;
    },
    clearInterval: () => {},
    sweeps,
  };
}

afterEach(() => setDesktopHeldTurnStore(null));

describe('DesktopHeldTurnStore', () => {
  it('keeps only JSON-safe fields of the message', () => {
    expect(
      heldTurnPayload({ content: 'x', _onUserMessagePersisted: () => {}, gone: undefined }),
    ).toEqual({ content: 'x' });
  });

  it('bounds the turns held per session', () => {
    const t = setup(60_000, 2);
    expect(t.hold('s1', 'one').ok).toBe(true);
    expect(t.hold('s1', 'two').ok).toBe(true);
    expect(t.hold('s1', 'three')).toEqual({ ok: false, reason: 'full' });
    expect(t.hold('s2', 'other session').ok).toBe(true);
  });

  it('survives a restart: a new store on the same database hands out each turn once', () => {
    const t = setup();
    t.hold('s1', 'one');
    t.hold('s1', 'two');
    const restarted = new DesktopHeldTurnStore(t.db, { ttlMs: 60_000, now: t.clock });
    expect(restarted.sessionsForMachine('alice', 'mac-1')).toEqual(['s1']);
    expect(restarted.takeNext('s1').next?.payload.content).toBe('one');
    // The first store sees the row is gone too: no double delivery.
    expect(t.store.takeNext('s1').next?.payload.content).toBe('two');
    expect(restarted.takeNext('s1').next).toBeNull();
  });

  it('drops a session on cancel or archive through the shared store', () => {
    const t = setup();
    setDesktopHeldTurnStore(t.store);
    t.hold('s1', 'one');
    t.hold('s1', 'two');
    expect(dropDesktopHeldTurns('s1')).toBe(2);
    expect(t.store.countForSession('s1')).toBe(0);
  });
});

describe('attachHeldTurnDelivery', () => {
  it('delivers held turns in order when the machine reconnects', async () => {
    const t = setup();
    const registry = new DesktopRunnerRegistry();
    const delivered: string[] = [];
    const timers = manualTimers();
    const delivery = attachHeldTurnDelivery({
      store: t.store,
      registry,
      deliver: async (turn) => {
        delivered.push(String(turn.payload.content));
        expect(turn.source).toEqual(source);
      },
      onExpired: () => {},
      ...timers,
    });
    t.hold('s1', 'one');
    t.hold('s2', 'other');
    t.hold('s1', 'two');
    connect(registry);
    await delivery.drainMachine('alice', 'mac-1');
    expect(delivered.filter((c) => c !== 'other')).toEqual(['one', 'two']);
    expect(delivered).toContain('other');
    expect(t.store.countForSession('s1')).toBe(0);
    delivery.stop();
  });

  it('leaves the rest held when the machine drops mid-delivery', async () => {
    const t = setup();
    const registry = new DesktopRunnerRegistry();
    let reg: ReturnType<typeof connect> | null = null;
    const delivered: string[] = [];
    const delivery = attachHeldTurnDelivery({
      store: t.store,
      registry,
      deliver: async (turn) => {
        delivered.push(String(turn.payload.content));
        // The connect event starts this drain before `register` returns.
        await Promise.resolve();
        reg?.unregister();
      },
      onExpired: () => {},
      ...manualTimers(),
    });
    t.hold('s1', 'one');
    t.hold('s1', 'two');
    reg = connect(registry);
    await new Promise((r) => setTimeout(r, 0));
    expect(delivered).toEqual(['one']);
    expect(t.store.countForSession('s1')).toBe(1);
    delivery.stop();
  });

  it('expires turns past the time limit, on the sweep and at delivery', async () => {
    const t = setup(60_000);
    const registry = new DesktopRunnerRegistry();
    const expired: HeldTurn[] = [];
    const delivered: string[] = [];
    const timers = manualTimers();
    const delivery = attachHeldTurnDelivery({
      store: t.store,
      registry,
      deliver: async (turn) => {
        delivered.push(String(turn.payload.content));
      },
      onExpired: (turn) => expired.push(turn),
      ...timers,
    });
    t.hold('s1', 'old');
    t.advance(61_000);
    timers.sweeps[0]!();
    expect(expired.map((e) => e.payload.content)).toEqual(['old']);

    t.hold('s1', 'stale');
    t.advance(30_000);
    t.hold('s1', 'fresh');
    t.advance(31_000);
    connect(registry);
    await delivery.drainMachine('alice', 'mac-1');
    expect(expired.map((e) => e.payload.content)).toEqual(['old', 'stale']);
    expect(delivered).toEqual(['fresh']);
    delivery.stop();
  });

  it('drains on the registry connect event', async () => {
    const t = setup();
    const registry = new DesktopRunnerRegistry();
    const delivered: string[] = [];
    const delivery = attachHeldTurnDelivery({
      store: t.store,
      registry,
      deliver: async (turn) => {
        delivered.push(String(turn.payload.content));
      },
      onExpired: () => {},
      ...manualTimers(),
    });
    t.hold('s1', 'one');
    connect(registry);
    await new Promise((r) => setTimeout(r, 0));
    expect(delivered).toEqual(['one']);
    delivery.stop();
  });

  it('refuses held turns when the machine connects with automated turns off, and never delivers them later', async () => {
    const t = setup();
    const registry = new DesktopRunnerRegistry();
    const delivered: string[] = [];
    const refused: string[] = [];
    const delivery = attachHeldTurnDelivery({
      store: t.store,
      registry,
      deliver: async (turn) => {
        delivered.push(String(turn.payload.content));
      },
      onExpired: () => {},
      onRefused: (turn) => refused.push(String(turn.payload.content)),
      ...manualTimers(),
    });
    t.hold('s1', 'one');
    t.hold('s2', 'two');
    const reg = connect(registry, false);
    await new Promise((r) => setTimeout(r, 0));
    expect(refused).toEqual(['one', 'two']);
    expect(delivered).toEqual([]);
    expect(t.store.sessionsForMachine('alice', 'mac-1')).toEqual([]);

    // Switched back on: nothing stale arrives.
    reg.handleFrame({ type: 'runner-settings', automatedTurns: true });
    connect(registry, true);
    await new Promise((r) => setTimeout(r, 0));
    expect(delivered).toEqual([]);
    delivery.stop();
  });

  it('refuses what is held when a connected machine turns automated turns off', async () => {
    const t = setup();
    const registry = new DesktopRunnerRegistry();
    const refused: HeldTurn[] = [];
    let release!: () => void;
    const delivery = attachHeldTurnDelivery({
      store: t.store,
      registry,
      // The first turn is mid-delivery when the switch goes off.
      deliver: () =>
        new Promise<void>((r) => {
          release = r;
        }),
      onExpired: () => {},
      onRefused: (turn) => refused.push(turn),
      ...manualTimers(),
    });
    t.hold('s1', 'one');
    t.hold('s1', 'two');
    const reg = connect(registry);
    await new Promise((r) => setTimeout(r, 0));
    reg.handleFrame({ type: 'runner-settings', automatedTurns: false });
    expect(refused.map((r) => r.payload.content)).toEqual(['two']);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(t.store.countForSession('s1')).toBe(0);
    delivery.stop();
  });
});
