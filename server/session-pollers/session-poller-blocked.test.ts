import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { SessionPollerStore } from './session-poller-store.js';
import {
  SessionPollerScheduler,
  SESSION_POLLER_NOTIFY_EVENT,
  SESSION_POLLER_TICK_MS,
  POLLER_OUTCOME_WAIT_MAX_MS,
  buildPollerRunPrompt,
  pollerBlockedReasonFromMessages,
  pollerRunReply,
  isPollerBlockedByUserInput,
  type PollerSessionLike,
} from './session-poller-scheduler.js';
import {
  POLLER_BLOCKED_RUNS_BEFORE_PAUSE,
  POLLER_BLOCKED_TAG,
} from '../../shared/utils/sessionPoller.js';

const T0 = new Date('2026-12-11T09:00:00.000Z');
const DAY_MS = 24 * 60 * 60_000;
const REASON = 'The Google connection for the inbox has expired or been revoked.';

let store: SessionPollerStore;
let session: PollerSessionLike;
let dispatch: ReturnType<typeof vi.fn<(msg: { content: string }) => Promise<void>>>;
let broadcast: ReturnType<typeof vi.fn<(data: Record<string, unknown>) => void>>;
let systemMessages: { content: string; meta: Record<string, unknown> }[];
/** What each successive run reports: a blocked reason, or null for a normal run. */
let outcomes: (string | null)[];
let scheduler: SessionPollerScheduler;

function startDailyPoller() {
  return store.create({
    sessionId: 'sess-1',
    pollerId: 'gmail-daily',
    task: 'Check Gmail for new invoices',
    intervalMinutes: 24 * 60,
    durationMinutes: 7 * 24 * 60,
    notifyEachRun: false,
    notifyOnComplete: true,
    now: T0,
  }).poller;
}

const notifications = () =>
  broadcast.mock.calls.map((c) => c[0]).filter((e) => e.type === SESSION_POLLER_NOTIFY_EVENT);

/** Advance one poller interval, letting each tick and the run it dispatched settle. */
const nextDay = () => vi.advanceTimersByTimeAsync(DAY_MS);

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  store = new SessionPollerStore(new Database(':memory:'));
  session = { id: 'sess-1', agent_id: 'agent-1', owner_user_id: 'user-1' };
  systemMessages = [];
  outcomes = [];
  let run = 0;
  dispatch = vi.fn<(msg: { content: string }) => Promise<void>>(async () => {
    run += 1;
  });
  broadcast = vi.fn<(data: Record<string, unknown>) => void>();
  scheduler = new SessionPollerScheduler({
    store,
    getSession: () => session,
    resolveProjectId: () => 'agent-hub',
    isSessionBusy: () => false,
    dispatchChat: dispatch,
    getRunBlockedReason: () => outcomes[run - 1] ?? null,
    broadcast,
    persistSystemMessage: (_id, content, meta) => systemMessages.push({ content, meta }),
    logger: { log: () => {}, warn: () => {} },
  });
});

afterEach(() => {
  scheduler.stop();
  vi.useRealTimers();
});

describe('poller runs that report they are blocked', () => {
  it('pauses after consecutive blocked runs and notifies once', async () => {
    expect(POLLER_BLOCKED_RUNS_BEFORE_PAUSE).toBe(2);
    const p = startDailyPoller();
    outcomes = [REASON, REASON, REASON, REASON];
    scheduler.start(SESSION_POLLER_TICK_MS);

    await vi.advanceTimersByTimeAsync(SESSION_POLLER_TICK_MS);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(store.get(p.id)).toMatchObject({ status: 'active', blockedRuns: 1 });
    expect(notifications()).toHaveLength(0);

    await nextDay();
    expect(dispatch).toHaveBeenCalledTimes(2);
    const paused = store.get(p.id)!;
    expect(paused.status).toBe('paused');
    expect(paused.lastBlockedReason).toBe(REASON);
    expect(paused.nextRunAt).toBeNull();

    const sent = notifications();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'paused', pollerId: p.id, ownerUserId: 'user-1' });
    expect(String(sent[0].body)).toContain(REASON);
    expect(String(sent[0].body)).toContain('Resume');
    const notes = systemMessages.filter((m) => m.meta.kind === 'session_poller_paused');
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain(REASON);

    // A paused poller never fires again on its own, and says nothing more.
    await nextDay();
    await nextDay();
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(notifications()).toHaveLength(1);
  });

  it('resets the count when a run succeeds between blocked runs', async () => {
    const p = startDailyPoller();
    outcomes = [REASON, null, REASON, null, REASON];
    scheduler.start(SESSION_POLLER_TICK_MS);

    await vi.advanceTimersByTimeAsync(SESSION_POLLER_TICK_MS);
    for (let i = 0; i < 4; i++) await nextDay();

    expect(dispatch).toHaveBeenCalledTimes(5);
    const after = store.get(p.id)!;
    expect(after.status).toBe('active');
    expect(after.blockedRuns).toBe(1);
    expect(notifications()).toHaveLength(0);
  });

  it('runs right away on resume with a fresh count', async () => {
    const p = startDailyPoller();
    outcomes = [REASON, REASON, null];
    scheduler.start(SESSION_POLLER_TICK_MS);
    await vi.advanceTimersByTimeAsync(SESSION_POLLER_TICK_MS);
    await nextDay();
    expect(store.get(p.id)!.status).toBe('paused');

    const resumed = store.resume(p.id, new Date());
    expect(resumed).toMatchObject({ status: 'active', blockedRuns: 0 });
    await vi.advanceTimersByTimeAsync(SESSION_POLLER_TICK_MS);
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(store.get(p.id)).toMatchObject({ status: 'active', blockedRuns: 0 });
  });

  it('treats a run with no outcome reader as a normal run', async () => {
    const p = startDailyPoller();
    const plain = new SessionPollerScheduler({
      store,
      getSession: () => session,
      isSessionBusy: () => false,
      dispatchChat: dispatch,
      broadcast,
      logger: { log: () => {}, warn: () => {} },
    });
    plain.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get(p.id)).toMatchObject({ status: 'active', blockedRuns: 0 });
  });

  it('asks each run to report a blocked task with the control block', () => {
    const prompt = buildPollerRunPrompt(startDailyPoller(), T0);
    expect(prompt).toContain(`<${POLLER_BLOCKED_TAG}>`);
  });
});

describe('reading the outcome after the turn chain ends', () => {
  it('waits for the reply when dispatch resolves before it is stored', async () => {
    const p = startDailyPoller();
    // Production handleChat resolves once the turn is under way; the reply
    // (and its blocked marker) lands when the CLI exits, maybe hops later.
    let chainActive = false;
    let stored: string | null = null;
    const s = new SessionPollerScheduler({
      store,
      getSession: () => session,
      isSessionBusy: () => false,
      isTurnChainActive: () => chainActive,
      dispatchChat: vi.fn(async () => {
        chainActive = true;
      }),
      getRunBlockedReason: () => stored,
      broadcast,
      persistSystemMessage: (_id, content, meta) => systemMessages.push({ content, meta }),
      logger: { log: () => {}, warn: () => {} },
    });
    s.start(SESSION_POLLER_TICK_MS);

    const blockedRun = async () => {
      await vi.advanceTimersByTimeAsync(SESSION_POLLER_TICK_MS);
      expect(s.isRunning(p.id)).toBe(true);
      // Ticks during the chain read nothing and count nothing.
      await vi.advanceTimersByTimeAsync(SESSION_POLLER_TICK_MS * 3);
      expect(store.get(p.id)?.blockedRuns).toBe(blockedSoFar);
      stored = REASON;
      chainActive = false;
      await vi.advanceTimersByTimeAsync(SESSION_POLLER_TICK_MS);
      blockedSoFar += 1;
    };
    let blockedSoFar = 0;

    await blockedRun();
    expect(store.get(p.id)).toMatchObject({ status: 'active', blockedRuns: 1 });
    expect(s.isRunning(p.id)).toBe(false);

    stored = null;
    await vi.advanceTimersByTimeAsync(DAY_MS - SESSION_POLLER_TICK_MS * 6);
    await blockedRun();
    expect(store.get(p.id)?.status).toBe('paused');
    expect(notifications().filter((n) => n.kind === 'paused')).toHaveLength(1);
    s.stop();
  });

  it('gives up on a chain that never ends without counting it', async () => {
    const p = startDailyPoller();
    const s = new SessionPollerScheduler({
      store,
      getSession: () => session,
      isSessionBusy: () => false,
      isTurnChainActive: () => true,
      dispatchChat: vi.fn(async () => {}),
      getRunBlockedReason: () => REASON,
      broadcast,
      logger: { log: () => {}, warn: () => {} },
    });
    s.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.isRunning(p.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(POLLER_OUTCOME_WAIT_MAX_MS);
    s.tick();
    expect(s.isRunning(p.id)).toBe(false);
    expect(store.get(p.id)?.blockedRuns).toBe(0);
  });
});

describe('SessionPollerStore pause and resume', () => {
  it('stops and session-cancels a paused poller', () => {
    const p = startDailyPoller();
    expect(store.pause(p.id, REASON, T0)?.status).toBe('paused');
    expect(store.listActive()).toHaveLength(0);
    expect(store.finish(p.id, 'cancelled', T0)?.status).toBe('cancelled');

    const q = store.create({ ...p, pollerId: 'other', now: T0 }).poller;
    store.pause(q.id, REASON, T0);
    expect(store.cancelForSession('sess-1', T0)).toBe(1);
    expect(store.get(q.id)?.status).toBe('cancelled');
  });

  it('resumes only a paused poller', () => {
    const p = startDailyPoller();
    expect(store.resume(p.id, T0)).toBeNull();
    store.pause(p.id, REASON, T0);
    const later = new Date(T0.getTime() + DAY_MS);
    expect(store.resume(p.id, later)).toMatchObject({
      status: 'active',
      nextRunAt: later.toISOString(),
      pausedAt: null,
    });
  });

  it('keeps the window left at the pause when resumed after the original end', async () => {
    const p = startDailyPoller(); // ends at T0 + 7 days
    store.pause(p.id, REASON, new Date(T0.getTime() + DAY_MS));
    vi.setSystemTime(new Date(T0.getTime() + 10 * DAY_MS));
    const resumed = store.resume(p.id, new Date())!;
    expect(resumed.endsAt).toBe(new Date(T0.getTime() + 16 * DAY_MS).toISOString());

    // The promised immediate check runs instead of the poller completing.
    scheduler.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(store.get(p.id)?.status).toBe('active');
  });

  it('gives a resume at least one interval even with almost no window left', () => {
    const p = startDailyPoller();
    const nearEnd = new Date(T0.getTime() + 7 * DAY_MS - 60_000);
    store.pause(p.id, REASON, nearEnd);
    const resumed = store.resume(p.id, nearEnd)!;
    expect(resumed.endsAt).toBe(new Date(nearEnd.getTime() + DAY_MS).toISOString());
  });

  it('leaves a run-until-stopped poller without an end on resume', () => {
    const p = store.create({
      sessionId: 'sess-1',
      pollerId: 'forever',
      task: 't',
      intervalMinutes: 60,
      durationMinutes: 0,
      notifyEachRun: false,
      notifyOnComplete: true,
      now: T0,
    }).poller;
    store.pause(p.id, REASON, T0);
    expect(store.resume(p.id, new Date(T0.getTime() + DAY_MS))?.endsAt).toBeNull();
  });
});

describe('pollerBlockedReasonFromMessages', () => {
  const blocked = JSON.stringify({ pollerBlocked: { reason: REASON } });

  it('reads the reply to the latest prompt only', () => {
    expect(
      pollerBlockedReasonFromMessages([
        { role: 'user', metadata: null },
        { role: 'assistant', metadata: blocked },
        { role: 'system', metadata: null },
      ]),
    ).toBe(REASON);
    // A run that produced no reply is not blocked because an older one was.
    expect(
      pollerBlockedReasonFromMessages([
        { role: 'assistant', metadata: blocked },
        { role: 'user', metadata: null },
      ]),
    ).toBeNull();
    // A later hop that got the check done wins.
    expect(
      pollerBlockedReasonFromMessages([
        { role: 'user', metadata: null },
        { role: 'assistant', metadata: blocked },
        { role: 'assistant', metadata: '{"wikiRag":{}}' },
      ]),
    ).toBeNull();
    expect(pollerBlockedReasonFromMessages([{ role: 'assistant', metadata: '{bad' }])).toBeNull();
  });

  it('reads the run started after the marker, not a later user turn', () => {
    const messages = [
      { id: 'm1', role: 'assistant', metadata: null },
      { id: 'run', role: 'user', metadata: null },
      { id: 'reply', role: 'assistant', metadata: blocked },
      { id: 'human', role: 'user', metadata: null },
      { id: 'answer', role: 'assistant', metadata: null },
    ];
    expect(pollerBlockedReasonFromMessages(messages, 'm1')).toBe(REASON);
    // The marker is gone (history trimmed): nothing to attribute.
    expect(pollerBlockedReasonFromMessages(messages, 'missing')).toBeNull();
  });
});

describe('a blocked reply that also asks the user for input', () => {
  const askBlocked = JSON.stringify({
    awaitingUserInput: true,
    awaitingUserInputKinds: ['credential'],
    pollerBlocked: { reason: REASON },
  });

  it('does not defer runs, so Resume restarts the checks', async () => {
    const p = startDailyPoller();
    type Msg = { id: string; role: string; content: string; metadata: string | null };
    const messages: Msg[] = [];
    let n = 0;
    const add = (role: string, content = '', metadata: string | null = null) =>
      messages.push({ id: `m${++n}`, role, content, metadata });
    const s = new SessionPollerScheduler({
      store,
      getSession: () => session,
      isSessionBusy: () => false,
      isSessionAwaitingUserInput: () => isPollerBlockedByUserInput(messages),
      dispatchChat: vi.fn(async () => {
        add('user', 'Scheduled poller check-in');
        add('assistant', 'Gmail is not linked. Sign in below.', askBlocked);
      }),
      getLatestMessageId: () => messages.at(-1)?.id ?? null,
      getRunBlockedReason: (_id, after) => pollerBlockedReasonFromMessages(messages, after),
      broadcast,
      persistSystemMessage: (_id, content, meta) => systemMessages.push({ content, meta }),
      logger: { log: () => {}, warn: () => {} },
    });

    s.tick();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date(T0.getTime() + DAY_MS));
    s.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get(p.id)?.status).toBe('paused');

    // The user fixes the link outside the chat and presses Resume without
    // answering the card.
    store.resume(p.id, new Date());
    s.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(messages.filter((m) => m.role === 'user')).toHaveLength(3);
  });

  it('still defers on a card from a reply that was not blocked', () => {
    const ask = JSON.stringify({ awaitingUserInput: true, awaitingUserInputKinds: ['ask'] });
    expect(
      isPollerBlockedByUserInput([
        { role: 'user', content: 'x' },
        { role: 'assistant', content: 'Which env?', metadata: ask },
      ]),
    ).toBe(true);
    expect(
      isPollerBlockedByUserInput([
        { role: 'user', content: 'x' },
        { role: 'assistant', content: 'Sign in below.', metadata: askBlocked },
      ]),
    ).toBe(false);
  });
});

describe('a blocked last run that ends after the window', () => {
  it('pauses instead of completing when its reply is read after endsAt', async () => {
    const p = store.create({
      sessionId: 'sess-1',
      pollerId: 'short',
      task: 'Check Gmail',
      intervalMinutes: 60,
      durationMinutes: 90,
      notifyEachRun: false,
      notifyOnComplete: true,
      now: T0,
    }).poller;
    let chainActive = false;
    let stored: string | null = null;
    const s = new SessionPollerScheduler({
      store,
      getSession: () => session,
      isSessionBusy: () => false,
      isTurnChainActive: () => chainActive,
      dispatchChat: vi.fn(async () => {
        chainActive = true;
        // Desktop dispatch awaits the turn, so the second run resolves after endsAt.
        if (Date.now() >= T0.getTime() + 60 * 60_000) {
          vi.setSystemTime(new Date(T0.getTime() + 95 * 60_000));
        }
      }),
      getRunBlockedReason: () => stored,
      broadcast,
      persistSystemMessage: (_id, content, meta) => systemMessages.push({ content, meta }),
      logger: { log: () => {}, warn: () => {} },
    });

    s.tick();
    await vi.advanceTimersByTimeAsync(0);
    stored = REASON;
    chainActive = false;
    s.tick();
    expect(store.get(p.id)).toMatchObject({ status: 'active', blockedRuns: 1 });

    // Second run at +60 min; its chain is still going when the window ends.
    vi.setSystemTime(new Date(T0.getTime() + 60 * 60_000));
    stored = null;
    s.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get(p.id)?.status).toBe('active');

    stored = REASON;
    chainActive = false;
    s.tick();
    expect(store.get(p.id)?.status).toBe('paused');
    expect(notifications().filter((e) => e.kind === 'paused')).toHaveLength(1);
    expect(notifications().filter((e) => e.kind === 'complete')).toHaveLength(0);
  });

  it('completes once the reply is read when the run was not blocked', async () => {
    const p = store.create({
      sessionId: 'sess-1',
      pollerId: 'short-ok',
      task: 'Check Gmail',
      intervalMinutes: 60,
      durationMinutes: 30,
      notifyEachRun: false,
      notifyOnComplete: true,
      now: T0,
    }).poller;
    let chainActive = false;
    const s = new SessionPollerScheduler({
      store,
      getSession: () => session,
      isSessionBusy: () => false,
      isTurnChainActive: () => chainActive,
      dispatchChat: vi.fn(async () => {
        chainActive = true;
        vi.setSystemTime(new Date(T0.getTime() + 40 * 60_000));
      }),
      getRunBlockedReason: () => null,
      broadcast,
      logger: { log: () => {}, warn: () => {} },
    });
    s.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get(p.id)?.status).toBe('active');
    chainActive = false;
    s.tick();
    expect(store.get(p.id)?.status).toBe('completed');
  });
});

describe('a user turn before the outcome is read', () => {
  it('still counts the poller run as blocked, pauses, and previews the run reply', async () => {
    const p = store.create({
      sessionId: 'sess-1',
      pollerId: 'gmail-daily',
      task: 'Check Gmail for new invoices',
      intervalMinutes: 24 * 60,
      durationMinutes: 7 * 24 * 60,
      notifyEachRun: true,
      notifyOnComplete: true,
      now: T0,
    }).poller;
    type Msg = { id: string; role: string; content: string; metadata: string | null };
    const messages: Msg[] = [];
    let n = 0;
    const add = (role: string, content = '', metadata: string | null = null) =>
      messages.push({ id: `m${++n}`, role, content, metadata });
    const blocked = JSON.stringify({ pollerBlocked: { reason: REASON } });
    let chainActive = false;
    const s = new SessionPollerScheduler({
      store,
      getSession: () => session,
      isSessionBusy: () => false,
      isTurnChainActive: () => chainActive,
      dispatchChat: vi.fn(async () => {
        add('user');
        chainActive = true;
      }),
      getLatestMessageId: () => messages.at(-1)?.id ?? null,
      getRunBlockedReason: (_id, after) => pollerBlockedReasonFromMessages(messages, after),
      getLatestAssistantText: (_id, after) => pollerRunReply(messages, after)?.content ?? null,
      broadcast,
      persistSystemMessage: (_id, content, meta) => systemMessages.push({ content, meta }),
      logger: { log: () => {}, warn: () => {} },
    });

    for (let run = 0; run < 2; run++) {
      if (run > 0) vi.setSystemTime(new Date(T0.getTime() + run * DAY_MS));
      s.tick();
      await vi.advanceTimersByTimeAsync(0);
      // The run replies blocked, then the user sends a message and gets a
      // normal answer, all before the scheduler reads the outcome.
      add('assistant', 'Gmail is not linked.', blocked);
      add('user', 'unrelated question');
      add('assistant', 'Unrelated answer.');
      chainActive = false;
      s.tick();
    }
    expect(store.get(p.id)?.status).toBe('paused');
    expect(notifications().filter((e) => e.kind === 'paused')).toHaveLength(1);
    const runs = notifications().filter((e) => e.kind === 'run');
    expect(runs.map((e) => e.body)).toEqual(['Gmail is not linked.', 'Gmail is not linked.']);
  });
});
