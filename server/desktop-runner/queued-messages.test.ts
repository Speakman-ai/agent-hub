import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachDesktopQueueDelivery,
  desktopQueuedMessageExpiredNote,
  desktopQueuedSessionsForMachine,
  dropDesktopQueuedMessages,
  encodeDesktopSentFrom,
  parseDesktopSentFrom,
  setDesktopQueuedMessageDropper,
  takeExpiredDesktopQueuedMessages,
} from './queued-messages.js';
import type { DesktopRunnerRegistry } from './registry.js';

let db: Database.Database;

function session(id: string, machineId: string | null, owner = 'alice') {
  db.prepare(
    'INSERT INTO sessions (id, runner_kind, runner_machine_id, owner_user_id) VALUES (?, ?, ?, ?)',
  ).run(id, machineId ? 'desktop' : null, machineId, owner);
}

function queue(
  id: string,
  sessionId: string,
  createdAt: string,
  extra: { position?: number; internal?: number; source?: string | null } = {},
) {
  db.prepare(
    `INSERT INTO message_queue (id, session_id, agent_id, content, position, internal,
       desktop_turn_source, desktop_sent_from, created_at)
     VALUES (?, ?, 'agent', ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    sessionId,
    `text of ${id}`,
    extra.position ?? 0,
    extra.internal ?? 0,
    extra.source ?? null,
    encodeDesktopSentFrom({ machineId: null }),
    createdAt,
  );
}

const remaining = () =>
  (db.prepare('SELECT id FROM message_queue ORDER BY id').all() as Array<{ id: string }>).map(
    (r) => r.id,
  );

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, runner_kind TEXT, runner_machine_id TEXT,
      owner_user_id TEXT);
    CREATE TABLE message_queue (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL, content TEXT NOT NULL, attachments TEXT,
      position INTEGER NOT NULL, internal INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      desktop_turn_source TEXT DEFAULT NULL, desktop_sent_from TEXT DEFAULT NULL);
  `);
});

describe('sent-from encoding', () => {
  it('round-trips a machine id and web/mobile (null), with the sender', () => {
    expect(
      parseDesktopSentFrom(encodeDesktopSentFrom({ machineId: 'mac-1', userId: 'alice' })),
    ).toEqual({ machineId: 'mac-1', userId: 'alice' });
    expect(parseDesktopSentFrom(encodeDesktopSentFrom({ machineId: null }))).toEqual({
      machineId: null,
      userId: null,
    });
    expect(parseDesktopSentFrom('{"machineId":"mac-1"}')).toEqual({
      machineId: 'mac-1',
      userId: null,
    });
    expect(parseDesktopSentFrom(null)).toBeNull();
    expect(parseDesktopSentFrom('{not json')).toBeNull();
  });
});

describe('desktopQueuedSessionsForMachine', () => {
  it("lists only that owner's sessions on that machine, oldest queue first", () => {
    session('on-a-late', 'mac-a');
    session('on-a-early', 'mac-a');
    session('on-b', 'mac-b');
    session('cloud', null);
    session('bobs', 'mac-a', 'bob');
    queue('m1', 'on-a-late', '2026-12-04 10:05:00');
    queue('m2', 'on-a-early', '2026-12-04 10:00:00');
    queue('m3', 'on-b', '2026-12-04 10:00:00');
    queue('m4', 'cloud', '2026-12-04 10:00:00');
    queue('m5', 'bobs', '2026-12-04 10:00:00');
    expect(desktopQueuedSessionsForMachine(db, 'alice', 'mac-a')).toEqual([
      'on-a-early',
      'on-a-late',
    ]);
    expect(desktopQueuedSessionsForMachine(db, 'alice', 'mac-b')).toEqual(['on-b']);
  });
});

describe('takeExpiredDesktopQueuedMessages', () => {
  const now = new Date('2026-12-04T12:00:00.000Z');
  const ttlMs = 60 * 60_000;

  it('removes typed messages past the limit on offline machines, in queue order', () => {
    session('offline', 'mac-a');
    session('online', 'mac-b');
    session('cloud', null);
    queue('old-2', 'offline', '2026-12-04 10:30:00', { position: 2 });
    queue('old-1', 'offline', '2026-12-04 10:00:00', { position: 1 });
    queue('fresh', 'offline', '2026-12-04 11:30:00', { position: 3 });
    queue('old-online', 'online', '2026-12-04 10:00:00');
    queue('old-cloud', 'cloud', '2026-12-04 10:00:00');
    queue('old-auto', 'offline', '2026-12-04 10:00:00', { source: '{"kind":"poller"}' });
    queue('old-internal', 'offline', '2026-12-04 10:00:00', { internal: 1 });

    const expired = takeExpiredDesktopQueuedMessages(db, {
      ttlMs,
      now,
      isOffline: (id) => id === 'offline',
    });
    expect(expired.map((e) => e.id)).toEqual(['old-1', 'old-2']);
    expect(expired[0]).toMatchObject({ sessionId: 'offline', content: 'text of old-1' });
    expect(remaining()).toEqual(['fresh', 'old-auto', 'old-cloud', 'old-internal', 'old-online']);
  });

  it('quotes the message in the note so it is not lost', () => {
    expect(desktopQueuedMessageExpiredNote('Alice Mac', 240, 'ship it')).toBe(
      'Not sent: Alice Mac stayed offline for 240 minutes. Your message was:\n\nship it',
    );
  });
});

describe('attachDesktopQueueDelivery', () => {
  it("drains the connecting machine's sessions only, and sweeps on a timer", () => {
    session('on-a', 'mac-a');
    session('on-b', 'mac-b');
    queue('m1', 'on-a', '2026-12-04 10:00:00');
    queue('m2', 'on-b', '2026-12-04 10:00:00');
    const registry = new EventEmitter() as unknown as DesktopRunnerRegistry;
    const drainQueue = vi.fn();
    const sweep = vi.fn();
    let tick: (() => void) | null = null;
    const stop = attachDesktopQueueDelivery({
      registry,
      queuedSessions: (owner, machine) => desktopQueuedSessionsForMachine(db, owner, machine),
      drainQueue,
      sweep,
      setInterval: (fn) => {
        tick = fn;
        return 1;
      },
      clearInterval: () => {},
    });
    registry.emit('connect', { userId: 'alice', machineId: 'mac-b' } as never);
    expect(drainQueue.mock.calls).toEqual([['on-b']]);
    registry.emit('connect', { userId: 'bob', machineId: 'mac-a' } as never);
    expect(drainQueue).toHaveBeenCalledTimes(1);
    tick!();
    expect(sweep).toHaveBeenCalledTimes(1);
    stop();
    registry.emit('connect', { userId: 'alice', machineId: 'mac-a' } as never);
    expect(drainQueue).toHaveBeenCalledTimes(1);
  });
});

describe('dropDesktopQueuedMessages', () => {
  it('calls the boot-time dropper, and does nothing without one', () => {
    const drop = vi.fn();
    setDesktopQueuedMessageDropper(drop);
    dropDesktopQueuedMessages('s1');
    expect(drop).toHaveBeenCalledWith('s1');
    setDesktopQueuedMessageDropper(null);
    expect(() => dropDesktopQueuedMessages('s1')).not.toThrow();
  });
});
