/**
 * A Hub restart while Finalize runs: who goes first, the interrupted turn or a
 * new run. Boot recovery, the resume, the turn-end bus and the auto-start are
 * the real ones over a real database; the agent turn and the Finalize kickoff
 * are stand-ins, so no CLI and no git runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const kickoff = vi.hoisted(() => vi.fn());
vi.mock('./finalize/trigger-run.js', () => ({ startFinalizeRunBackground: kickoff }));
vi.mock('./finalize/worktree-changes.js', () => ({
  getSessionCommittableChanges: async () => ({ ok: true }),
}));
vi.mock('./session-worktree-io.js', () => ({ sessionWorktreeIoFor: async () => ({}) }));

import { isBootResumePending } from './boot-resume-pending.js';
import { getDb, getStmts, initDb } from './db.js';
import { failStuckFinalizeRunsOnBoot } from './finalize/boot-recovery.js';
import {
  noteRunNotRestarted,
  retriggerInterruptedFinalizeRunsOnBoot,
} from './finalize/boot-retrigger.js';
import {
  maybeAutoStartFinalizeForSession,
  setFinalizeAutomationRouteDeps,
} from './finalize/automation-runner.js';
import {
  notifyFinalizeSessionSpawnFailed,
  notifyFinalizeSessionTurnEnd,
  notifySessionTurnHalted,
} from './finalize/turn-end.js';
import { writeFinalizeRunTerminalTimeline } from './finalize/timeline-message.js';
import { computeIdempotencyKey } from './finalize/orchestrator.js';
import type * as TriggerRun from './finalize/trigger-run.js';
import { recordReviewRound } from './finalize/review-history.js';
import { reconcileOrphanedTasks, scheduleOrphanResumes } from './orphaned-tasks.js';
import { MAX_RESUME_ATTEMPTS } from './resume-attempts.js';
import { getRestartResume, runsNotHeldByATurn } from './restart-resumes.js';
import type { ChatMessage, FinalizeRunRow, MessageRow, RouteDeps } from './types.js';

const S = 's1';
const HEAD = 'a'.repeat(40);
const FIX = 'Reviewer notes:\n- a.ts:1 — First finding\n- b.ts:2 — Second finding';

let dataDir: string;
/** What happened, in order: `turn` and `finalize`. */
let order: string[];
let runCount: number;
let running: Set<string>;
/** Makes the session look held by something that is not a turn. */
let locked: boolean;
/** Replaces the stand-in agent turn. */
let chat: ((msg: ChatMessage) => Promise<void>) | null;

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** The auto-start loads modules on first use, which fake time does not cover. */
const happened = (expected: string[]) =>
  vi.waitFor(() => expect(order).toEqual(expected), { timeout: 10_000 });
const stmts = () => getStmts();
const messages = () => stmts().getMessages.all(S) as MessageRow[];
const texts = (role: string) =>
  messages()
    .filter((m) => m.role === role)
    .map((m) => m.content);
const resumed = () => texts('user').filter((t) => t.startsWith('The server restarted'));
const runs = () =>
  getDb().prepare('SELECT * FROM finalize_runs ORDER BY started_at').all() as FinalizeRunRow[];

function addMessage(id: string, role: string, content: string, metadata: string | null = null) {
  const none = [null, null, null];
  stmts().addMessage.run(id, S, role, content, ...none, metadata, ...none);
}

function insertRun(id: string, status: string, startedAt = Date.now()): void {
  stmts().insertFinalizeRun.run(
    ...[id, 'card', S, 'p', 'branch', HEAD, id, status, 'review', 'agent_block', null],
    ...['u', 'Dev', 'dev@example.invalid', null, startedAt, 'full'],
  );
}

function routeDeps(): RouteDeps {
  return {
    stmts: stmts(),
    broadcast: () => {},
    activeProcesses: running as unknown as Map<string, unknown>,
    findAgent: () => ({ project: { id: 'p', agents: [] }, agent: { id: 'agent' } }),
    findProject: () => ({ id: 'p', agents: [] }),
    config: {},
  } as unknown as RouteDeps;
}

/** The part of `handleChat` the resume depends on. */
async function standInTurn(msg: ChatMessage): Promise<void> {
  const busy = locked || running.has(S);
  if (msg._acceptTurn && !msg._acceptTurn({ busy })) return;
  addMessage(`user-${messages().length}`, 'user', msg.content);
  startTask(msg.content, msg._autoResume);
  order.push('turn');
}

/** As in chat.ts, the task row and the resume's state are written together. */
function startTask(prompt: string, autoResume = false): void {
  stmts().insertActiveTask.run(
    S,
    `m-${messages().length}`,
    'agent',
    null,
    prompt,
    'claude-code',
    'opus',
  );
  if (autoResume) stmts().markRestartResumeStarted.run(S);
  else stmts().replaceRestartResume.run(S);
  running.add(S);
}

/** A clean turn end, then the tail that runs the auto-start. */
async function endTurn(): Promise<void> {
  stmts().deleteActiveTask.run(S);
  running.delete(S);
  addMessage(`reply-${messages().length}`, 'assistant', 'Done.');
  notifyFinalizeSessionTurnEnd(S);
  await maybeAutoStartFinalizeForSession(S);
}

/** The process dies: memory is gone, `active_tasks` and run rows stay. */
function stopHub(): void {
  vi.clearAllTimers();
  running.clear();
}

/** The boot steps of `index.ts` in their order. */
function bootHub(): void {
  const resumes = reconcileOrphanedTasks({
    stmts: stmts(),
    saveErrorMessage: (_s, id, _e, _m, text) => {
      addMessage(id, 'assistant', `⚠️ Error: ${text}`);
      return text;
    },
    listKilledShells: () => [],
  });
  const interrupted = failStuckFinalizeRunsOnBoot(stmts());
  void retriggerInterruptedFinalizeRunsOnBoot(
    routeDeps(),
    runsNotHeldByATurn(stmts(), interrupted),
  );
  scheduleOrphanResumes(resumes, {
    stmts: stmts(),
    handleChat: (_ws, msg) => (chat ?? standInTurn)(msg),
    broadcast: () => {},
    isTurnRunning: (id) => running.has(id),
    drainQueue: () => {},
    autoStartFinalize: maybeAutoStartFinalizeForSession,
    restartFinalizeRun: async (run) => {
      await retriggerInterruptedFinalizeRunsOnBoot(routeDeps(), [run]);
    },
    noteFinalizeNotRestarted: (run) => noteRunNotRestarted(routeDeps(), run, 'level'),
  });
}

/** A Finalize run in a fix turn, as the database has it while the agent works. */
function fixTurn(opts: { level?: string; prompt?: string; sent?: string } = {}): void {
  stmts().updateSessionFinalizeAutomation.run(opts.level ?? 'merge', S);
  insertRun('run-0', 'dispatching');
  addMessage(
    'dispatch',
    'system',
    opts.sent ?? FIX,
    JSON.stringify({ kind: 'finalize_fix_dispatch', runId: 'run-0', reviewerThreadCount: 2 }),
  );
  startTask(opts.prompt ?? FIX);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  dataDir = mkdtempSync(path.join(tmpdir(), 'ah-restart-finalize-'));
  initDb(dataDir);
  stmts().createSession.run(S, 'agent', 'Session', 'claude-code', 'opus', 1, 0, 1);
  getDb().exec(`
    UPDATE sessions SET worktree_path = '/wt', worktree_branch = 'branch',
                        engine_session_id = 'engine' WHERE id = '${S}';
    INSERT INTO kanban_boards (id, project_id, name) VALUES ('b', 'p', 'Board');
    INSERT INTO kanban_columns (id, board_id, name) VALUES ('c', 'b', 'In Progress');
    INSERT INTO kanban_cards (id, board_id, column_id, title, session_id)
      VALUES ('card', 'b', 'c', 'Card', '${S}');
  `);
  order = [];
  runCount = 0;
  running = new Set();
  setFinalizeAutomationRouteDeps(routeDeps());
  locked = false;
  chat = null;
  kickoff.mockReset().mockImplementation(async () => {
    order.push('finalize');
    const runId = `run-${++runCount}`;
    insertRun(runId, 'reviewing', Date.now() + runCount);
    return { ok: true, runId, status: 'reviewing' };
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  getDb().close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('restart during a fix turn', () => {
  it('InterruptedTurnGoesFirst: resumes the turn and starts one Finalize run when it ends', async () => {
    fixTurn();
    stopHub();
    bootHub();
    await tick(60_000);
    expect(order).toEqual(['turn']);

    await endTurn();
    await tick(60_000);
    expect(order).toEqual(['turn', 'finalize']);
    expect(resumed()).toHaveLength(1);
    expect(runs().map((r) => r.status)).toEqual(['infra_error', 'reviewing']);
    expect(runs()[0]!.failure_reason).toContain('superseded by an automatic re-run');
    expect(getRestartResume(stmts(), S)).toBeNull();
  });

  it('gets past the interrupted run when the turn left HEAD where that run started', async () => {
    fixTurn();
    stopHub();
    bootHub();
    await tick(5000);
    await endTurn();
    expect(kickoff).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ triggerSource: 'agent_block', supersedeParked: true }),
    );
  });

  it('stops starting a commit that restarts interrupted too often', async () => {
    const key = (attempt: number) =>
      computeIdempotencyKey({
        ...{ projectId: 'p', branch: 'branch', headSha: HEAD, mode: 'full', attempt },
      });
    const setKey = getDb().prepare('UPDATE finalize_runs SET idempotency_key = ? WHERE id = ?');
    for (const n of [1, 2]) {
      insertRun(`old-${n}`, 'infra_error', n);
      setKey.run(key(n), `old-${n}`);
      getDb()
        .prepare(
          "UPDATE finalize_runs SET failure_reason = 'Finalize run interrupted' WHERE id = ?",
        )
        .run(`old-${n}`);
    }
    fixTurn();
    stopHub();
    bootHub();
    await tick(5000);
    setKey.run(key(3), 'run-0');
    const real = await vi.importActual<typeof TriggerRun>('./finalize/trigger-run.js');
    kickoff.mockImplementation(async (_deps, args) => {
      const decision = real.resolveFinalizeAttempt({
        ...{ projectId: 'p', branch: 'branch', headSha: HEAD, mode: 'full' },
        ...{ triggerSource: args.triggerSource, supersedeParked: args.supersedeParked },
        lookup: (k) => stmts().getFinalizeRunByIdempotencyKey.get(k) as FinalizeRunRow | undefined,
      });
      if (decision.kind !== 'reused') throw new Error(`a run started: ${decision.kind}`);
      return { ok: true, runId: decision.run.id, status: decision.run.status, reused: true };
    });
    await endTurn();
    // The resolver hands back the first attempt, not the run that was held.
    expect(await kickoff.mock.results[0]!.value).toMatchObject({ runId: 'old-1' });
    expect(runs().find((r) => r.id === 'run-0')!.failure_reason).not.toContain('superseded');
    const note = getDb().prepare('SELECT content FROM kanban_card_comments').get();
    expect(note).toEqual({ content: expect.stringContaining('interrupted it too often') });
  });

  it('starts no run after the turn when the level does not', async () => {
    fixTurn({ level: 'manual' });
    stopHub();
    bootHub();
    await tick(5000);
    expect(order).toEqual(['turn']);
    await endTurn();
    await tick(10 * 60_000);
    expect(order).toEqual(['turn']);
  });

  it('does not start Finalize from elsewhere while the turn waits', async () => {
    fixTurn();
    stopHub();
    bootHub();
    await maybeAutoStartFinalizeForSession(S);
    expect(order).toEqual([]);
  });

  it('leaves Finalize alone when the person stops the resumed turn, until the next turn', async () => {
    fixTurn();
    stopHub();
    bootHub();
    await tick(5000);
    stmts().deleteActiveTask.run(S);
    running.delete(S);
    notifyFinalizeSessionSpawnFailed(S, { terminationReason: 'user_cancel' });
    await tick(10 * 60_000);
    expect(order).toEqual(['turn']);
    // Also over another restart.
    stopHub();
    bootHub();
    await tick(10 * 60_000);
    expect(order).toEqual(['turn']);

    startTask('Go on');
    expect(getRestartResume(stmts(), S)?.state).toBe('owed');
    await endTurn();
    expect(order).toEqual(['turn', 'finalize']);
  });
});

describe('what the resumed turn is given', () => {
  async function resumeContent(): Promise<string> {
    stopHub();
    bootHub();
    await tick(5000);
    return resumed()[0]!;
  }

  it('repeats the fix message, also for an engine that resumes its transcript', async () => {
    fixTurn();
    const content = await resumeContent();
    expect(content).toContain(FIX);
    expect(content).toContain('git status');
  });

  it('takes the fix message from the transcript when the task row was cut off or a later hop', async () => {
    fixTurn({ prompt: 'Continue with the loaded context.' });
    expect(await resumeContent()).toContain(FIX);
  });

  it('adds recorded findings that every saved copy lost', async () => {
    const cut = FIX.slice(0, FIX.indexOf('- b.ts'));
    fixTurn({ prompt: cut, sent: cut });
    recordReviewRound(stmts(), {
      ...{ runId: 'run-0', projectId: 'p', cardId: 'card', sessionId: S, loopRound: 1 },
      verdict: 'changes_requested',
      findings: [
        { file_path: 'a.ts', line_start: 1, line_end: 1, body: 'First finding' },
        { file_path: 'b.ts', line_start: 2, line_end: 4, body: 'Second finding' },
      ],
    });
    const content = await resumeContent();
    expect(content).toContain('- b.ts:2-4: Second finding');
    expect(content.match(/First finding/g)).toHaveLength(1);
  });

  it('keeps an ordinary turn as it was', async () => {
    startTask('Explain the bug');
    const content = await resumeContent();
    expect(content).toContain('continue where you left off');
    expect(content).not.toContain('Explain the bug');
    await endTurn();
    expect(getRestartResume(stmts(), S)).toBeNull();
  });
});

describe('restart during review or checks', () => {
  it.each(['reviewing', 'running'])(
    'restarts a %s run right away, without a resume',
    async (st) => {
      stmts().updateSessionFinalizeAutomation.run('merge', S);
      insertRun('run-0', st);
      stopHub();
      bootHub();
      await tick(0);
      expect(order).toEqual(['finalize']);
      await tick(60_000);
      expect(order).toEqual(['finalize']);
      expect(messages()).toEqual([]);
    },
  );
});

describe('two restarts', () => {
  it.each([
    ['before the resume came up', 1000, 1],
    ['while the resumed turn ran', 6000, 2],
  ])('end with one finished turn and one run: %s', async (_name, secondStopAfter, starts) => {
    fixTurn();
    stopHub();
    bootHub();
    await tick(secondStopAfter);
    stopHub();
    bootHub();
    await tick(5000);
    expect(order).toEqual(Array(starts).fill('turn'));
    // The second resume still has the original work, once.
    expect(resumed().at(-1)!.split('Second finding')).toHaveLength(2);
    await endTurn();
    await tick(10 * 60_000);
    expect(order.filter((o) => o === 'finalize')).toHaveLength(1);
    expect(order.at(-1)).toBe('finalize');
    expect(resumed()).toHaveLength(starts);
  });

  it('writes no second notice for a resume that had not started', async () => {
    fixTurn();
    stopHub();
    bootHub();
    stopHub();
    bootHub();
    expect(texts('assistant').filter((t) => t.includes('Resuming automatically'))).toHaveLength(1);
  });

  it('starts Finalize when the resumed turn had ended just before the second stop', async () => {
    fixTurn();
    stopHub();
    bootHub();
    await tick(5000);
    stmts().deleteActiveTask.run(S);
    addMessage('reply', 'assistant', 'Done.');
    stopHub();
    bootHub();
    await tick(5000);
    await happened(['turn', 'finalize']);
  });

  it('resumes the later turn with its own request, and keeps the run', async () => {
    fixTurn();
    stopHub();
    bootHub();
    await tick(5000);
    stmts().deleteActiveTask.run(S);
    addMessage('reply', 'assistant', 'Which one?');
    startTask('Take the second one');
    getDb().exec('UPDATE sessions SET engine_session_id = NULL');
    stopHub();
    bootHub();
    await tick(5000);
    expect(resumed().at(-1)).toContain('Take the second one');
    expect(resumed().at(-1)).not.toContain('Second finding');
    await endTurn();
    expect(order.filter((o) => o === 'finalize')).toHaveLength(1);
  });
});

describe('a resume that is no longer true', () => {
  it('is dropped when the change was pushed', async () => {
    fixTurn();
    stopHub();
    bootHub();
    insertRun('pushed', 'pushed', Date.now() + 1);
    getDb()
      .prepare("UPDATE finalize_runs SET ended_at = ? WHERE id = 'pushed'")
      .run(Date.now() + 2);
    await tick(10 * 60_000);
    expect(order).toEqual([]);
    expect(resumed()).toEqual([]);
    expect(getRestartResume(stmts(), S)).toBeNull();
    expect(isBootResumePending(S)).toBe(false);
  });

  it('is dropped when a person pushed without a Finalize run', async () => {
    startTask('Explain the change');
    stopHub();
    bootHub();
    writeFinalizeRunTerminalTimeline(
      { stmts: stmts(), broadcast: () => {} },
      { sessionId: S, runId: '', status: 'pushed', bypassedGates: true },
    );
    await tick(5000);
    expect(order).toEqual([]);
  });

  it('still resumes an ordinary turn of a session that was pushed before', async () => {
    insertRun('pushed', 'pushed', Date.now() - 10_000);
    getDb()
      .prepare("UPDATE finalize_runs SET ended_at = ? WHERE id = 'pushed'")
      .run(Date.now() - 5000);
    startTask('Explain the change');
    stopHub();
    bootHub();
    await tick(5000);
    expect(order).toEqual(['turn']);
  });

  it('is dropped when another turn has run, which Finalize then follows', async () => {
    fixTurn();
    stopHub();
    bootHub();
    addMessage('typed', 'user', 'Do it differently');
    addMessage('answer', 'assistant', 'Done differently.');
    await tick(5000);
    await happened(['finalize']);
    await tick(10 * 60_000);
    expect(order).toEqual(['finalize']);
    expect(resumed()).toEqual([]);
  });

  it('is dropped while another turn runs, and that one starts Finalize', async () => {
    fixTurn();
    stopHub();
    bootHub();
    startTask('Do it differently');
    await tick(5000);
    expect(order).toEqual([]);
    await endTurn();
    expect(order).toEqual(['finalize']);
    await tick(10 * 60_000);
    expect(resumed()).toEqual([]);
  });

  it.each(['replaced', 'followed'])(
    'starts Finalize when the turn that %s it had ended just before a second stop',
    async (how) => {
      fixTurn();
      stopHub();
      bootHub();
      if (how === 'followed') {
        await tick(5000);
        stmts().deleteActiveTask.run(S);
        addMessage('first', 'assistant', 'Done.');
      }
      startTask('Do it differently');
      await tick(5000);
      expect(getRestartResume(stmts(), S)?.state).toBe('owed');
      // Its tail has not started Finalize yet.
      stmts().deleteActiveTask.run(S);
      addMessage('answer', 'assistant', 'Done differently.');
      stopHub();
      bootHub();
      await tick(5000);
      await happened(how === 'followed' ? ['turn', 'finalize'] : ['finalize']);
      await tick(10 * 60_000);
      expect(order.filter((o) => o === 'finalize')).toHaveLength(1);
    },
  );

  it.each([
    ['without a reply', null],
    ['after a partial reply', 'I started with'],
  ])(
    'stays dropped when the person stops the replacing turn before the resume: %s',
    async (_name, partial) => {
      fixTurn();
      stopHub();
      bootHub();
      await tick(1000);
      startTask('Do it differently');
      await tick(1000);
      stmts().deleteActiveTask.run(S);
      running.delete(S);
      if (partial) addMessage('partial', 'assistant', partial);
      notifyFinalizeSessionSpawnFailed(S, { terminationReason: 'user_cancel' });
      await tick(10 * 60_000);
      expect(order).toEqual([]);
      expect(getRestartResume(stmts(), S)?.state).toBe('stopped');
      expect(isBootResumePending(S)).toBe(false);

      startTask('Go on');
      await endTurn();
      expect(order).toEqual(['finalize']);
    },
  );

  it('lets a replacing turn that ends before the resume start Finalize itself, once', async () => {
    fixTurn();
    stopHub();
    bootHub();
    startTask('Do it differently');
    await endTurn();
    expect(order).toEqual(['finalize']);
    await tick(10 * 60_000);
    expect(order).toEqual(['finalize']);
  });

  it('starts nothing after a second stop when the person stopped the later turn', async () => {
    fixTurn();
    stopHub();
    bootHub();
    startTask('Do it differently');
    await tick(5000);
    stmts().deleteActiveTask.run(S);
    notifyFinalizeSessionSpawnFailed(S, { terminationReason: 'user_cancel' });
    stopHub();
    bootHub();
    await tick(10 * 60_000);
    expect(order).toEqual([]);
  });

  it('is dropped over a second restart too', async () => {
    fixTurn({ level: 'manual' });
    stopHub();
    bootHub();
    addMessage('typed', 'user', 'Do it differently');
    addMessage('answer', 'assistant', 'Done differently.');
    stopHub();
    bootHub();
    await tick(10 * 60_000);
    expect(order).toEqual([]);
  });

  it('is not taken for outdated by what a guest reviewer wrote', async () => {
    startTask('Explain the change');
    stopHub();
    bootHub();
    stmts().addMessage.run(
      ...['review', S, 'assistant', 'Approved.', null, null, null, null, 'reviewer', 'R', null],
    );
    await tick(5000);
    expect(order).toEqual(['turn']);
  });
});

describe('ReapedRunNeverStrandsCard: a turn that cannot be resumed', () => {
  const notice = () => texts('system').filter((t) => t.includes('could not be resumed'));

  it('tries again while the session is held, then starts Finalize and says so', async () => {
    fixTurn();
    locked = true;
    stopHub();
    bootHub();
    await tick(4 * 60_000);
    expect(order).toEqual([]);
    await tick(2 * 60_000);
    expect(order).toEqual(['finalize']);
    expect(notice()).toEqual([expect.stringContaining('Finalize starts again now')]);
    await tick(10 * 60_000);
    expect(order).toEqual(['finalize']);
  });

  it('goes on with the turn when the session is free in time', async () => {
    fixTurn();
    locked = true;
    stopHub();
    bootHub();
    await tick(60_000);
    locked = false;
    await tick(5000);
    expect(order).toEqual(['turn']);
    expect(notice()).toEqual([]);
  });

  it.each<[string, () => Promise<void>]>([
    ['throws', async () => Promise.reject(new Error('worktree is gone'))],
    ['returns without a turn', async () => {}],
  ])('starts Finalize when the chat handler %s', async (_name, broken) => {
    fixTurn();
    chat = broken;
    stopHub();
    bootHub();
    await tick(5000);
    expect(order).toEqual(['finalize']);
    expect(notice()).toHaveLength(1);
  });

  it.each([
    ['failed to spawn', () => notifyFinalizeSessionSpawnFailed(S)],
    [
      'ran out of time',
      () => notifyFinalizeSessionSpawnFailed(S, { terminationReason: 'chat_wall_timeout' }),
    ],
    ['used up its retries', () => notifySessionTurnHalted(S)],
  ])('starts Finalize when the resumed turn %s', async (_name, fail) => {
    fixTurn();
    stopHub();
    bootHub();
    await tick(5000);
    stmts().deleteActiveTask.run(S);
    running.delete(S);
    fail();
    await tick(0);
    expect(order).toEqual(['turn', 'finalize']);
    expect(notice()).toHaveLength(1);
  });

  it('only says so when the level does not start Finalize', async () => {
    fixTurn({ level: 'manual' });
    chat = async () => {};
    stopHub();
    bootHub();
    await tick(10 * 60_000);
    expect(order).toEqual([]);
    expect(notice()).toEqual([expect.stringContaining('press Finalize')]);
  });

  it('lets waiting messages go before Finalize', async () => {
    fixTurn();
    stmts().enqueueMessage.run('q', S, 'agent', 'And this', null, 0, 0);
    chat = async () => {};
    stopHub();
    bootHub();
    await tick(5000);
    expect(order).toEqual([]);
    expect(notice()).toEqual([expect.stringContaining('after the next turn')]);
    stmts().dequeueMessage.run('q');
    startTask('And this');
    await endTurn();
    expect(order).toEqual(['finalize']);
  });

  it.each([
    ['merge', ['finalize'], 'Finalize starts again now'],
    ['manual', [], 'press Finalize'],
  ])('at the resume limit, level %s goes on as it allows', async (level, expected, text) => {
    fixTurn({ level });
    getDb().prepare('UPDATE sessions SET resume_attempts = ?').run(MAX_RESUME_ATTEMPTS);
    stopHub();
    bootHub();
    await tick(10 * 60_000);
    expect(order).toEqual(expected);
    expect(texts('assistant')).toEqual([expect.stringContaining(text)]);
  });

  it('finds the run of an earlier restart at the resume limit', async () => {
    fixTurn();
    for (let i = 0; i <= MAX_RESUME_ATTEMPTS; i++) {
      stopHub();
      bootHub();
      await tick(5000);
    }
    expect(order).toEqual([...Array(MAX_RESUME_ATTEMPTS).fill('turn'), 'finalize']);
  });
});
