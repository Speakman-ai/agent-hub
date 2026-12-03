/**
 * The Hub's queue of worktree removals owed to desktop machines: a real
 * registry with a fake runner transport, and the real database.
 */
import '../test/setup.js';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db.js';
import type { SessionRow } from '../types.js';
import type {
  DesktopRunnerCapability,
  HubToRunnerFrame,
  HubWorktreeCleanupConfirmedFrame,
  HubWorktreeCleanupFrame,
  RunnerWorktreeCleanupResultFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { DesktopRunnerRegistry, type RunnerRegistration } from './registry.js';
import {
  createDesktopWorktreeCleanup,
  getWorktreeCleanup,
  pendingWorktreeCleanupForSession,
  type DesktopWorktreeCleanup,
} from './worktree-cleanup.js';

const USER = 'user-cleanup';
const MACHINE = 'machine-cleanup';
const PROJECT = 'proj-cleanup';

function sessionRow(over: Partial<SessionRow> = {}): SessionRow {
  const id = over.id ?? uuidv4();
  return {
    id,
    agent_id: 'agent-dev',
    runner_kind: 'desktop',
    runner_machine_id: MACHINE,
    runner_machine_name: 'Laptop',
    runner_worktree_name: `session-${id.slice(0, 8)}`,
    ...over,
  } as SessionRow;
}

describe('desktop worktree cleanup queue', () => {
  let registry: DesktopRunnerRegistry;
  let cleanup: DesktopWorktreeCleanup;
  let existing: Set<string>;
  let notes: Array<{ sessionId: string; note: string }>;
  let warnings: string[];
  let deferred: Array<() => void>;
  let owners: Map<string, string>;

  const connect = (
    capabilities: DesktopRunnerCapability[] = ['session-worktree', 'session-cleanup'],
  ): { reg: RunnerRegistration; sent: HubToRunnerFrame[] } => {
    const sent: HubToRunnerFrame[] = [];
    const reg = registry.register(
      {
        userId: USER,
        machineId: MACHINE,
        machineName: 'Laptop',
        appVersion: '1.0.0',
        folders: [{ remoteProjectId: PROJECT, folderName: 'app' }],
        capabilities,
      },
      { send: (f) => (sent.push(f), true), close: () => {} },
    );
    for (const fn of deferred.splice(0)) fn();
    return { reg, sent };
  };
  const cleanups = (sent: HubToRunnerFrame[]) =>
    sent.filter((f): f is HubWorktreeCleanupFrame => f.type === 'worktree-cleanup');
  const answer = (
    reg: RunnerRegistration,
    frame: HubWorktreeCleanupFrame,
    over: Partial<RunnerWorktreeCleanupResultFrame> = {},
  ) =>
    reg.handleFrame({
      type: 'worktree-cleanup-result',
      cleanupId: frame.cleanupId,
      sessionId: frame.sessionId,
      outcome: 'removed',
      folderName: frame.worktreeName,
      branch: null,
      branchKept: false,
      message: `Removed ${frame.worktreeName}.`,
      ...over,
    });
  const queue = (row: SessionRow, reason: 'archived' | 'deleted' | 'handoff' = 'archived') => {
    owners.set(row.id, USER);
    return cleanup.queue(row, reason);
  };

  beforeEach(() => {
    getDb().prepare('DELETE FROM desktop_runner_cleanups').run();
    registry = new DesktopRunnerRegistry();
    existing = new Set();
    notes = [];
    warnings = [];
    deferred = [];
    owners = new Map();
    cleanup = createDesktopWorktreeCleanup({
      registry,
      ownerOf: (id) => owners.get(id) ?? null,
      projectIdOf: () => PROJECT,
      sessionExists: (id) => existing.has(id),
      postNote: (sessionId, note) => notes.push({ sessionId, note }),
      logger: { info: () => {}, warn: (m) => warnings.push(m) },
      defer: (fn) => deferred.push(fn),
      retryDelayMs: 60_000,
      maxRetryDelayMs: 8 * 60_000,
      ackTimeoutMs: 120_000,
      noticeAfter: 3,
      removalWindowMs: 5 * 60_000,
    });
  });

  afterEach(() => {
    cleanup.dispose();
    vi.useRealTimers();
  });

  it('sends at once to a connected machine and clears the entry on its answer', () => {
    const { reg, sent } = connect();
    const row = sessionRow();
    const id = queue(row);

    const [frame] = cleanups(sent);
    expect(frame).toEqual({
      type: 'worktree-cleanup',
      cleanupId: id,
      sessionId: row.id,
      remoteProjectId: PROJECT,
      worktreeName: row.runner_worktree_name,
      pushedSha: null,
    });
    answer(reg, frame);
    expect(getWorktreeCleanup(id!)).toBeUndefined();
    expect(notes).toEqual([]);
  });

  it("keeps a deleted session's cleanup while offline and delivers it on reconnect", () => {
    const row = sessionRow();
    const id = queue(row, 'deleted');
    // The row is gone: delivery uses only what the entry captured.
    owners.clear();
    expect(getWorktreeCleanup(id!)).toMatchObject({
      owner_user_id: USER,
      machine_id: MACHINE,
      worktree_name: row.runner_worktree_name,
    });

    const { reg, sent } = connect();
    const [frame] = cleanups(sent);
    expect(frame.sessionId).toBe(row.id);
    // Welcome goes first: delivery waits for the deferred tick.
    answer(reg, frame, {
      outcome: 'kept-dirty',
      branchKept: true,
      message: `${frame.worktreeName} has 2 uncommitted changes, so it was kept. Nothing was deleted.`,
    });
    expect(getWorktreeCleanup(id!)).toBeUndefined();
    expect(notes).toEqual([]);
    expect(warnings.join('\n')).toContain('Laptop');
    expect(warnings.join('\n')).toContain(row.runner_worktree_name!);
  });

  it('still delivers a cleanup queued long ago when the machine finally reconnects', () => {
    const row = sessionRow();
    const id = queue(row, 'deleted')!;
    getDb()
      .prepare(
        "UPDATE desktop_runner_cleanups SET created_at = datetime('now', '-400 days') WHERE id = ?",
      )
      .run(id);

    const { reg, sent } = connect();
    const [frame] = cleanups(sent);
    expect(frame?.cleanupId).toBe(id);
    answer(reg, frame);
    expect(getWorktreeCleanup(id)).toBeUndefined();
  });

  it('skips an app without the capability and keeps the entry for a newer one', () => {
    const row = sessionRow();
    const id = queue(row);
    const old = connect(['session-worktree']);
    expect(cleanups(old.sent)).toEqual([]);
    expect(getWorktreeCleanup(id!)).toBeDefined();

    old.reg.unregister();
    const updated = connect();
    expect(cleanups(updated.sent)).toHaveLength(1);
  });

  it('posts what was kept in a session that still exists', () => {
    const { reg, sent } = connect();
    const row = sessionRow();
    existing.add(row.id);
    queue(row);
    const [frame] = cleanups(sent);
    answer(reg, frame, {
      branch: 'agent-hub/a/x',
      branchKept: true,
      message: `Removed ${frame.worktreeName}. Branch agent-hub/a/x was kept: it has 1 commit not on the remote.`,
    });
    expect(notes).toHaveLength(1);
    expect(notes[0].sessionId).toBe(row.id);
    expect(notes[0].note).toContain('**Laptop:**');
    expect(notes[0].note).toContain('was kept');
  });

  it('treats busy as a deferral: retries for as long as it takes, then cleans up', () => {
    vi.useFakeTimers();
    const { reg, sent } = connect();
    const row = sessionRow();
    existing.add(row.id);
    const id = queue(row)!;
    // A turn keeps the session busy for an hour.
    for (let minute = 0; minute < 60; minute++) {
      const frames = cleanups(sent);
      expect(frames).toHaveLength(minute + 1);
      answer(reg, frames.at(-1)!, { outcome: 'busy', message: 'A turn is running.' });
      expect(getWorktreeCleanup(id)?.attempts).toBe(0);
      vi.advanceTimersByTime(60_000);
    }
    const last = cleanups(sent).at(-1)!;
    expect(last.cleanupId).toBe(id);
    answer(reg, last);
    expect(getWorktreeCleanup(id)).toBeUndefined();
    expect(notes).toEqual([]);
  });

  it('resends a cleanup that gets no answer, and accepts a late answer to the first send', () => {
    vi.useFakeTimers();
    const { reg, sent } = connect();
    const row = sessionRow();
    const id = queue(row, 'archived')!;
    const [first] = cleanups(sent);

    // The local server died; the Hub socket stays open and nothing answers.
    vi.advanceTimersByTime(120_000);
    expect(getWorktreeCleanup(id)?.attempts).toBe(1);
    expect(cleanup.cancelForRestore(row.id)).toBe('cancelled');

    const again = sessionRow({ id: uuidv4() });
    const id2 = queue(again, 'deleted')!;
    vi.advanceTimersByTime(120_000);
    expect(getWorktreeCleanup(id2)?.attempts).toBe(1);
    vi.advanceTimersByTime(60_000);
    const resent = cleanups(sent).filter((f) => f.cleanupId === id2);
    expect(resent).toHaveLength(2);
    answer(reg, resent[0]);
    expect(getWorktreeCleanup(id2)).toBeUndefined();
    expect(first.cleanupId).toBe(id);
  });

  it('keeps each entry on its own schedule: a busy one does not resend one backing off', () => {
    vi.useFakeTimers();
    const { reg, sent } = connect();
    const a = queue(sessionRow())!;
    const b = queue(sessionRow())!;
    const sendsOf = (id: string) => cleanups(sent).filter((f) => f.cleanupId === id);
    const lastOf = (id: string) => sendsOf(id).at(-1)!;

    // A fails until it reaches the 8-minute cap (1, 2, 4, 8 minutes).
    for (const minutes of [1, 2, 4]) {
      answer(reg, lastOf(a), { outcome: 'failed', message: 'git failed' });
      vi.advanceTimersByTime(minutes * 60_000);
    }
    answer(reg, lastOf(a), { outcome: 'failed', message: 'git failed' });
    const aSends = sendsOf(a).length;

    // Meanwhile B answers busy every minute for the next 7 minutes.
    for (let minute = 0; minute < 7; minute++) {
      answer(reg, lastOf(b), { outcome: 'busy', message: 'A turn is running.' });
      vi.advanceTimersByTime(60_000);
    }
    expect(sendsOf(b).length).toBeGreaterThanOrEqual(8);
    // Queuing another session does not skip A's backoff either.
    queue(sessionRow());
    expect(sendsOf(a)).toHaveLength(aSends);

    // A is sent again only when its own 8 minutes are up.
    vi.advanceTimersByTime(60_000);
    expect(sendsOf(a)).toHaveLength(aSends + 1);
    expect(getWorktreeCleanup(a)?.attempts).toBe(4);
  });

  it('backs off on failures, says so once, and never drops the entry', () => {
    vi.useFakeTimers();
    const { reg, sent } = connect();
    const row = sessionRow();
    existing.add(row.id);
    const id = queue(row)!;
    const gaps: number[] = [];
    for (let failure = 1; failure <= 6; failure++) {
      const before = cleanups(sent).length;
      answer(reg, cleanups(sent).at(-1)!, { outcome: 'failed', message: 'git failed' });
      let waited = 0;
      while (cleanups(sent).length === before) {
        vi.advanceTimersByTime(60_000);
        waited += 60_000;
      }
      gaps.push(waited / 60_000);
      expect(getWorktreeCleanup(id)?.attempts).toBe(failure);
    }
    expect(gaps).toEqual([1, 2, 4, 8, 8, 8]);
    expect(notes).toHaveLength(1);
    expect(notes[0].note).toContain('could not be removed yet');
    answer(reg, cleanups(sent).at(-1)!);
    expect(getWorktreeCleanup(id)).toBeUndefined();
  });

  it('does not resend a cleanup still waiting for its answer', () => {
    const { sent } = connect();
    queue(sessionRow());
    cleanup.deliver(USER, MACHINE);
    expect(cleanups(sent)).toHaveLength(1);
  });

  it('refuses an answer from another machine or user', () => {
    const row = sessionRow();
    const id = queue(row)!;
    const sent: HubToRunnerFrame[] = [];
    const other = registry.register(
      {
        userId: 'someone-else',
        machineId: MACHINE,
        machineName: 'Other',
        appVersion: '1',
        folders: [],
        capabilities: ['session-cleanup'],
      },
      { send: (f) => (sent.push(f), true), close: () => {} },
    );
    for (const fn of deferred.splice(0)) fn();
    expect(cleanups(sent)).toEqual([]);
    other.handleFrame({
      type: 'worktree-cleanup-result',
      cleanupId: id,
      sessionId: row.id,
      outcome: 'removed',
      folderName: row.runner_worktree_name!,
      branch: null,
      branchKept: false,
      message: 'x',
    });
    expect(getWorktreeCleanup(id)).toBeDefined();
  });

  it("queues nothing for a Hub session, or a folder name that is not the session's", () => {
    expect(queue(sessionRow({ runner_kind: null, runner_machine_id: null }))).toBeNull();
    expect(queue(sessionRow({ runner_worktree_name: null }))).toBeNull();
    expect(queue(sessionRow({ runner_worktree_name: '../../home' }))).toBeNull();
    expect(queue(sessionRow({ runner_worktree_name: 'session-ffffffff' }))).toBeNull();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM desktop_runner_cleanups').get()).toEqual({
      n: 0,
    });
  });

  it('drops a pending archive cleanup when the session is restored', () => {
    const row = sessionRow();
    queue(row, 'archived');
    expect(cleanup.cancelForRestore(row.id)).toBe('cancelled');
    expect(pendingWorktreeCleanupForSession(row.id)).toBeUndefined();
    expect(cleanup.cancelForRestore(row.id)).toBe('none');
  });

  const confirm = (reg: RunnerRegistration, frame: HubWorktreeCleanupFrame) =>
    reg.handleFrame({
      type: 'worktree-cleanup-confirm',
      cleanupId: frame.cleanupId,
      sessionId: frame.sessionId,
    });
  const confirmations = (sent: HubToRunnerFrame[]) =>
    sent.filter(
      (f): f is HubWorktreeCleanupConfirmedFrame => f.type === 'worktree-cleanup-confirmed',
    );

  it('restores at once while the machine has not confirmed, and then tells it not to proceed', () => {
    const { reg, sent } = connect();
    const row = sessionRow();
    queue(row, 'archived');
    const [frame] = cleanups(sent);
    // Sent, its outcome unknown: the restore still wins, because removal needs a yes.
    expect(cleanup.cancelForRestore(row.id)).toBe('cancelled');

    // The machine finishes its checks only now.
    confirm(reg, frame);
    expect(confirmations(sent)).toEqual([
      {
        type: 'worktree-cleanup-confirmed',
        cleanupId: frame.cleanupId,
        sessionId: row.id,
        proceed: false,
      },
    ]);
  });

  it('holds a restore during a confirmed removal, bounded by the removal window', () => {
    vi.useFakeTimers();
    const { reg, sent } = connect();
    const row = sessionRow();
    const id = queue(row, 'archived')!;
    const [frame] = cleanups(sent);
    confirm(reg, frame);
    expect(confirmations(sent).at(-1)?.proceed).toBe(true);
    expect(getWorktreeCleanup(id)?.confirmed_at).not.toBeNull();

    expect(cleanup.cancelForRestore(row.id)).toBe('in-flight');
    // Neither a disconnect nor the answer deadline makes the outcome known.
    reg.unregister();
    vi.advanceTimersByTime(4 * 60_000);
    expect(cleanup.cancelForRestore(row.id)).toBe('in-flight');
    // Past the window the machine's own timeouts have ended any removal.
    vi.advanceTimersByTime(60_000);
    expect(cleanup.cancelForRestore(row.id)).toBe('cancelled');
  });

  it('accepts the answer to a confirmed removal and then has nothing to hold', () => {
    const { reg, sent } = connect();
    const row = sessionRow();
    const id = queue(row, 'archived')!;
    const [frame] = cleanups(sent);
    confirm(reg, frame);
    answer(reg, frame);
    expect(getWorktreeCleanup(id)).toBeUndefined();
    expect(cleanup.cancelForRestore(row.id)).toBe('none');
  });

  it('keeps the removal owed when the machine got no confirm answer, and removes on retry', () => {
    vi.useFakeTimers();
    const { reg, sent } = connect();
    const row = sessionRow();
    const id = queue(row, 'deleted')!;
    const [first] = cleanups(sent);

    // The confirm answer never reached the machine (30 s timeout there).
    confirm(reg, first);
    answer(reg, first, {
      outcome: 'cancelled',
      message: 'The removal was not confirmed; nothing was removed.',
    });
    expect(getWorktreeCleanup(id)).toBeDefined();
    expect(getWorktreeCleanup(id)?.attempts).toBe(0);

    vi.advanceTimersByTime(60_000);
    const resent = cleanups(sent).filter((f) => f.cleanupId === id);
    expect(resent).toHaveLength(2);
    confirm(reg, resent[1]);
    expect(confirmations(sent).at(-1)?.proceed).toBe(true);
    answer(reg, resent[1]);
    expect(getWorktreeCleanup(id)).toBeUndefined();
  });

  it('ignores a cancelled answer once a restore deleted the entry', () => {
    const { reg, sent } = connect();
    const row = sessionRow();
    queue(row, 'archived');
    const [frame] = cleanups(sent);
    expect(cleanup.cancelForRestore(row.id)).toBe('cancelled');
    confirm(reg, frame);
    expect(
      cleanup.handleResult(USER, MACHINE, {
        type: 'worktree-cleanup-result',
        cleanupId: frame.cleanupId,
        sessionId: row.id,
        outcome: 'cancelled',
        folderName: frame.worktreeName,
        branch: null,
        branchKept: false,
        message: 'x',
      }),
    ).toBe(false);
    expect(cleanups(sent)).toHaveLength(1);
  });

  it('keeps a cleanup the machine cannot place yet (no linked folder), backing off', () => {
    vi.useFakeTimers();
    const { reg, sent } = connect();
    const id = queue(sessionRow(), 'deleted')!;
    answer(reg, cleanups(sent)[0], { outcome: 'not_linked', message: 'No folder is linked.' });
    expect(getWorktreeCleanup(id)?.attempts).toBe(1);
    vi.advanceTimersByTime(60_000);
    expect(cleanups(sent).filter((f) => f.cleanupId === id)).toHaveLength(2);
  });

  it('answers no to a confirm from another user or for another session', () => {
    const { reg, sent } = connect();
    const row = sessionRow();
    const id = queue(row, 'archived')!;
    reg.handleFrame({ type: 'worktree-cleanup-confirm', cleanupId: id, sessionId: uuidv4() });
    expect(confirmations(sent).at(-1)?.proceed).toBe(false);
    expect(getWorktreeCleanup(id)?.confirmed_at).toBeNull();
  });

  it('keeps an in-flight cleanup when the session is queued again', () => {
    const { sent } = connect();
    const row = sessionRow();
    const id = queue(row, 'archived');
    expect(queue(row, 'deleted')).toBe(id);
    expect(cleanups(sent)).toHaveLength(1);
    expect(getWorktreeCleanup(id!)?.reason).toBe('archived');
  });
});
