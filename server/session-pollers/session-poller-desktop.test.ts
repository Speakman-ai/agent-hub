import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { SessionPollerStore, migrateSessionPollers } from './session-poller-store.js';
import {
  SessionPollerScheduler,
  SESSION_POLLER_NOTIFY_EVENT,
  type PollerChatMessage,
  type PollerSessionLike,
} from './session-poller-scheduler.js';
import { desktopAutomationCheck } from '../desktop-runner/session-runner.js';
import type { DesktopRunnerRegistry } from '../desktop-runner/registry.js';

const T0 = new Date('2026-11-10T14:00:00.000Z');
const min = (n: number) => new Date(T0.getTime() + n * 60_000);
const OWNER = 'user-owner';

let store: SessionPollerStore;
let now: Date;
let online: boolean;
let automatedTurns: boolean;
let session: PollerSessionLike & Record<string, unknown>;
let dispatch: ReturnType<typeof vi.fn<(msg: PollerChatMessage) => Promise<void>>>;
let broadcast: ReturnType<typeof vi.fn<(data: Record<string, unknown>) => void>>;
let systemMessages: { content: string; meta: Record<string, unknown> }[];

const registry = {
  getRunner: (userId: string, machineId: string) =>
    online && userId === OWNER && machineId === 'mac-1'
      ? { userId, machineId, machineName: 'Ryan MacBook', automatedTurns }
      : null,
} as unknown as DesktopRunnerRegistry;

function makeScheduler() {
  return new SessionPollerScheduler({
    store,
    getSession: () => session,
    isSessionBusy: () => false,
    dispatchChat: dispatch,
    desktopTurnCheck: (s, source) =>
      desktopAutomationCheck(
        s as Parameters<typeof desktopAutomationCheck>[0],
        OWNER,
        source,
        registry,
      ),
    broadcast,
    persistSystemMessage: (_id, content, meta) => systemMessages.push({ content, meta }),
    now: () => now,
    logger: { log: () => {}, warn: () => {} },
  });
}

function startPoller(over: Partial<Parameters<SessionPollerStore['create']>[0]> = {}) {
  return store.create({
    sessionId: 'sess-1',
    pollerId: 'dev-tickets',
    task: 'Check dev for new tickets',
    intervalMinutes: 30,
    durationMinutes: 120,
    notifyEachRun: false,
    notifyOnComplete: true,
    createdBy: OWNER,
    now: T0,
    ...over,
  }).poller;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const notifications = () =>
  broadcast.mock.calls.map((c) => c[0]).filter((e) => e.type === SESSION_POLLER_NOTIFY_EVENT);

beforeEach(() => {
  store = new SessionPollerStore(new Database(':memory:'));
  now = T0;
  online = true;
  automatedTurns = true;
  session = {
    id: 'sess-1',
    agent_id: 'agent-1',
    owner_user_id: OWNER,
    runner_kind: 'desktop',
    runner_machine_id: 'mac-1',
    runner_machine_name: 'Ryan MacBook',
  };
  systemMessages = [];
  dispatch = vi.fn<(msg: PollerChatMessage) => Promise<void>>().mockResolvedValue(undefined);
  broadcast = vi.fn<(data: Record<string, unknown>) => void>();
});

describe('session pollers on desktop-run sessions', () => {
  it('sends a due run as a poller turn attributed to the owner', async () => {
    const p = startPoller();
    makeScheduler().tick();
    await flush();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]._desktopTurnSource).toEqual({
      kind: 'poller',
      actingForUserId: OWNER,
      ref: p.id,
    });
    expect(store.get(p.id)).toMatchObject({ runCount: 1, skippedRuns: 0 });
  });

  it('skips a run while the machine is offline, never delivers it later, and runs the next one after reconnect', async () => {
    const p = startPoller();
    online = false;
    const scheduler = makeScheduler();
    scheduler.tick();
    expect(dispatch).not.toHaveBeenCalled();
    const skipped = store.get(p.id)!;
    expect(skipped).toMatchObject({
      runCount: 1,
      skippedRuns: 1,
      lastSkipReason: 'Ryan MacBook is offline.',
      nextRunAt: min(30).toISOString(),
    });
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0].content).toContain('Poller run 1 skipped: Ryan MacBook is offline.');
    expect(systemMessages[0].meta).toMatchObject({
      kind: 'session_poller_skipped',
      code: 'offline',
    });

    // Reconnect before the next slot: nothing replays.
    online = true;
    now = min(10);
    scheduler.tick();
    expect(dispatch).not.toHaveBeenCalled();

    now = min(30);
    scheduler.tick();
    await flush();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0].content).toContain('run 2 of about 4');
    expect(store.get(p.id)).toMatchObject({ runCount: 2, skippedRuns: 1 });
  });

  it('says the offline skip once per streak, and per run only with notifyEachRun', () => {
    const p = startPoller({ notifyEachRun: true });
    online = false;
    const scheduler = makeScheduler();
    scheduler.tick();
    now = min(30);
    scheduler.tick();
    expect(store.get(p.id)?.skippedRuns).toBe(2);
    expect(systemMessages).toHaveLength(1);
    const n = notifications();
    expect(n.map((e) => e.kind)).toEqual(['skipped', 'skipped']);
    expect(n[1]).toMatchObject({
      title: 'Poller run 2 skipped: Check dev for new tickets',
      body: 'Skipped: Ryan MacBook is offline.',
    });
  });

  it('keeps the scheduled end time when every run is skipped', () => {
    const p = startPoller();
    online = false;
    const scheduler = makeScheduler();
    for (const m of [0, 30, 60, 90]) {
      now = min(m);
      scheduler.tick();
    }
    expect(store.get(p.id)).toMatchObject({ status: 'active', runCount: 4, skippedRuns: 4 });
    now = min(120);
    scheduler.tick();
    expect(store.get(p.id)?.status).toBe('completed');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('skips while automated turns are off and notifies the owner once', () => {
    const p = startPoller({ notifyEachRun: true });
    automatedTurns = false;
    const scheduler = makeScheduler();
    for (const m of [0, 30, 60]) {
      now = min(m);
      scheduler.tick();
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(store.get(p.id)).toMatchObject({
      skippedRuns: 3,
      lastSkipReason: 'automated turns are turned off in the desktop app on Ryan MacBook.',
    });
    const n = notifications();
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({
      kind: 'skipped',
      title: 'Poller paused: Check dev for new tickets',
    });
    expect(n[0].body).toContain('Turn them back on there');
    expect(systemMessages).toHaveLength(1);
  });

  it('starts a new notice after a real run ends the streak', async () => {
    const p = startPoller();
    automatedTurns = false;
    const scheduler = makeScheduler();
    scheduler.tick();
    automatedTurns = true;
    now = min(30);
    scheduler.tick();
    await flush();
    expect(dispatch).toHaveBeenCalledTimes(1);
    automatedTurns = false;
    now = min(60);
    scheduler.tick();
    expect(notifications().filter((e) => e.kind === 'skipped')).toHaveLength(2);
    expect(store.get(p.id)?.skippedRuns).toBe(2);
  });

  it('keeps one note for a streak of runs the machine rejects at send time', async () => {
    const p = startPoller();
    // The policy allows each run, but the app refuses it on delivery.
    dispatch.mockImplementation(async (msg) => {
      msg._onDesktopSkip?.({
        code: 'update_app',
        reason: 'Update the Agent Hub desktop app.',
        machine: 'Ryan MacBook',
      });
    });
    const scheduler = makeScheduler();
    scheduler.tick();
    await flush();
    now = min(30);
    scheduler.tick();
    await flush();
    expect(store.get(p.id)).toMatchObject({ runCount: 2, skippedRuns: 2 });
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0].meta).toMatchObject({ code: 'update_app' });

    // A delivered run ends the streak; the next rejection is noted again.
    dispatch.mockResolvedValueOnce(undefined);
    now = min(60);
    scheduler.tick();
    await flush();
    now = min(90);
    scheduler.tick();
    await flush();
    expect(systemMessages).toHaveLength(2);
  });

  it('skips a poller someone other than the owner started', () => {
    const p = startPoller({ createdBy: 'user-other' });
    makeScheduler().tick();
    expect(dispatch).not.toHaveBeenCalled();
    expect(store.get(p.id)?.lastSkipReason).toContain('someone other than its owner set it up');
  });

  it('runs as an ordinary Hub poller once the session is handed to the Hub', async () => {
    startPoller();
    online = false;
    session = { ...session, runner_kind: null, runner_machine_id: null };
    makeScheduler().tick();
    await flush();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('session poller store migration', () => {
  it('adds the skip columns to an older table and backfills the creator from the session owner', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, owner_user_id TEXT)`);
    db.exec(`INSERT INTO sessions VALUES ('sess-1', 'owner-1'), ('sess-2', NULL)`);
    db.exec(`CREATE TABLE session_pollers (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, poller_id TEXT NOT NULL, task TEXT NOT NULL,
      interval_minutes INTEGER NOT NULL, duration_minutes INTEGER NOT NULL,
      notify_each_run INTEGER NOT NULL DEFAULT 0, notify_on_complete INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active', run_count INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL, ends_at TEXT NOT NULL, next_run_at TEXT, last_run_at TEXT,
      finished_at TEXT, UNIQUE(session_id, poller_id))`);
    const insert = db.prepare(
      `INSERT INTO session_pollers (id, session_id, poller_id, task, interval_minutes,
         duration_minutes, started_at, ends_at) VALUES (?, ?, ?, 't', 30, 60, ?, ?)`,
    );
    insert.run('p1', 'sess-1', 'a', T0.toISOString(), min(60).toISOString());
    insert.run('p2', 'sess-2', 'b', T0.toISOString(), min(60).toISOString());

    const migrated = new SessionPollerStore(db);
    expect(migrated.createdBy('p1')).toBe('owner-1');
    expect(migrated.createdBy('p2')).toBeNull();
    expect(migrated.get('p1')).toMatchObject({ skippedRuns: 0, lastSkipReason: null });

    // Runs once: a later null creator is not rewritten on the next boot.
    db.exec(`UPDATE session_pollers SET created_by = NULL WHERE id = 'p1'`);
    migrateSessionPollers(db);
    expect(migrated.createdBy('p1')).toBeNull();
  });

  it('adds the machine to pollers on desktop-run sessions', () => {
    const p = startPoller();
    store.setMachineLookup((id) =>
      id === 'sess-1' ? { name: 'Ryan MacBook', online: false } : null,
    );
    expect(store.get(p.id)?.machine).toEqual({ name: 'Ryan MacBook', online: false });
    store.setMachineLookup(() => null);
    expect(store.get(p.id)).not.toHaveProperty('machine');
  });
});
