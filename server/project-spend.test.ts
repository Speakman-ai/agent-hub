import './test/setup.js';
import { randomUUID } from 'crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { getDb, getStmts } from './db.js';
import {
  currentSpendWindow,
  epicSpend,
  parseSpendWindow,
  projectSpend,
  spendQuery,
} from './project-spend.js';
import { backfillSpendLedger, createSpendRecorder, type SpendRun } from './spend-ledger.js';
import { pruneOrphanSessionEvents } from './session-events-store.js';
import { createStreamParser } from './stream-parser.js';
import { CURSOR_SPEND_ROW, CURSOR_USAGE, cursorResultLine } from './test/cursor-result-line.js';
import type { StreamEvent } from './types.js';

let project: string;
let agent: string;
let board: string;

const id = (kind: string) => `${kind}-${randomUUID()}`;
const lastRow = (turnId: string) =>
  getDb().prepare('SELECT * FROM model_spend_turns WHERE turn_id = ?').get(turnId) as Record<
    string,
    unknown
  >;

function session(engine = 'claude-code', model = 'claude-opus-5-6'): string {
  const sessionId = id('session');
  getStmts().createSession.run(sessionId, agent, 'S', engine, model, 0, 0, 1);
  return sessionId;
}

function epic(managerSessionId: string | null = null): string {
  const epicId = id('epic');
  getDb()
    .prepare(
      'INSERT INTO kanban_epics (id, board_id, name, manager_session_id) VALUES (?, ?, ?, ?)',
    )
    .run(epicId, board, `Epic ${epicId}`, managerSessionId);
  return epicId;
}

function workerCard(epicId: string | null, sessionId: string, link: 'worker' | 'card'): string {
  const cardId = id('card');
  getDb()
    .prepare(
      `INSERT INTO kanban_cards (id, column_id, board_id, title, epic_id, session_id)
       VALUES (?, ?, ?, 'Card', ?, ?)`,
    )
    .run(cardId, `${board}-col`, board, epicId, link === 'card' ? sessionId : null);
  if (link === 'worker') getStmts().setSessionWorkerCard.run(cardId, sessionId);
  return cardId;
}

const result = (fields: Partial<Extract<StreamEvent, { type: 'result' }>>): StreamEvent => ({
  type: 'result',
  text: '',
  durationMs: null,
  costUsd: null,
  numTurns: null,
  isError: false,
  ...fields,
});

/** One CLI run as chat.ts does it: events stored as they stream, the message at the end. */
function turn(
  sessionId: string,
  events: StreamEvent[],
  opts: { engine?: string; model?: string; ledger?: boolean; at?: string } = {},
): string {
  const turnId = id('message');
  const engine = opts.engine ?? 'claude-code';
  const model = opts.model ?? 'claude-opus-5-6';
  const run: SpendRun = {
    turnId,
    projectId: project,
    sessionId,
    agentId: agent,
    engine,
    model,
  };
  const spend =
    opts.ledger === false
      ? null
      : createSpendRecorder(getDb(), run, opts.at ? { replayedAt: () => opts.at! } : {});
  events.forEach((event, seq) => {
    getStmts().addSessionEvent.run('message', turnId, seq, event.type, JSON.stringify(event));
    spend?.onEvent(event);
  });
  spend?.finish();
  getStmts().addMessage.run(
    ...[turnId, sessionId, 'assistant', 'ok', engine, model, null, null, null, null, null],
  );
  return turnId;
}

const codexTurn = (thread: string, usage: Record<string, number>) => {
  const parser = createStreamParser('codex-cli');
  return parser.feed(
    Buffer.from(
      [
        JSON.stringify({ type: 'thread.started', thread_id: thread }),
        JSON.stringify({ type: 'turn.completed', usage }),
        '',
      ].join('\n'),
    ),
  );
};

beforeEach(() => {
  project = id('project');
  agent = id('agent');
  board = id('board');
  const db = getDb();
  db.prepare('INSERT INTO kanban_boards (id, project_id, name) VALUES (?, ?, ?)').run(
    ...[board, project, 'Board'],
  );
  db.prepare('INSERT INTO kanban_columns (id, board_id, name) VALUES (?, ?, ?)').run(
    ...[`${board}-col`, board, 'To Do'],
  );
});

describe('project spend', () => {
  it('equals the result events of three sessions, one of them deleted', () => {
    const [a, b, gone] = [session(), session(), session()];
    turn(a, [result({ costUsd: 1.25 })]);
    turn(a, [result({ costUsd: 0.5 })]);
    // One process reports its running total on every result.
    turn(b, [result({ costUsd: 2 }), result({ costUsd: 2.5 })]);
    turn(gone, [result({ costUsd: 4 })]);

    getStmts().deleteSession.run(gone);
    pruneOrphanSessionEvents(getDb());
    expect(getStmts().getMessages.all(gone)).toEqual([]);

    const spend = projectSpend(getDb(), project);
    expect(spend.totals.total_usd).toBeCloseTo(1.25 + 0.5 + 2.5 + 4);
    expect(spend.totals.priced).toMatchObject({ turns: 4 });
    expect(spend.totals.complete).toBe(true);
    expect(spend.by_agent).toMatchObject([{ agent_id: agent, priced: { turns: 4 } }]);
    expect(spend.by_epic).toMatchObject([{ epic_id: null, name: null }]);
  });

  it('counts only the runs inside the window, and groups them by day', () => {
    const s = session();
    turn(s, [result({ costUsd: 1 })], { at: '2026-11-30 23:59:59' });
    turn(s, [result({ costUsd: 2 })], { at: '2026-12-01 00:00:00' });
    turn(s, [result({ costUsd: 4 })], { at: '2026-12-02 12:00:00' });
    const month = projectSpend(
      getDb(),
      project,
      currentSpendWindow('month', new Date('2026-12-30T10:00:00Z')),
    );
    expect(month.totals.total_usd).toBe(6);
    expect(month.by_day.map((d) => [d.day, d.total_usd])).toEqual([
      ['2026-12-01', 2],
      ['2026-12-02', 4],
    ]);
    const firstDay = parseSpendWindow('2026-12-01', '2026-12-01')!;
    expect(projectSpend(getDb(), project, firstDay).totals.total_usd).toBe(2);
  });
});

describe('runs without a reported cost', () => {
  it('counts an engine that reports nothing as unpriced, not as zero', () => {
    turn(session('cursor-agent', 'composer-2.5'), [result({})], {
      engine: 'cursor-agent',
      model: 'composer-2.5',
    });
    const { totals } = projectSpend(getDb(), project);
    expect(totals).toMatchObject({
      total_usd: 0,
      complete: false,
      unpriced: { turns: 1, turns_without_tokens: 1 },
    });
  });

  describe('Cursor', () => {
    const run = (model: string, usage: object | null = CURSOR_USAGE) => {
      const parser = createStreamParser('cursor-agent');
      const events = parser.feed(`${cursorResultLine('ok', usage)}\n`);
      return lastRow(
        turn(session('cursor-agent', model), events, { engine: 'cursor-agent', model }),
      );
    };

    it('keeps the tokens of a model without a list price', () => {
      expect(run('unlisted-model')).toMatchObject({ ...CURSOR_SPEND_ROW, estimated_usd: null });
      expect(projectSpend(getDb(), project).totals.unpriced).toMatchObject({
        turns: 1,
        turns_without_tokens: 0,
      });
    });

    it('estimates a listed model, counting cached input once', () => {
      const usd = (7 * 2 + 147695 * 0.5 + 39331 * 2 + 548 * 6) / 1_000_000;
      expect(run('grok-4.7-high').estimated_usd).toBeCloseTo(usd, 9);
    });

    it('leaves a run stored before its model had a price unpriced', () => {
      run('grok-4.7-high');
      getDb()
        .prepare('UPDATE model_spend_turns SET estimated_usd = NULL WHERE project_id = ?')
        .run(project);
      run('grok-4.7-high');
      const { totals } = projectSpend(getDb(), project);
      expect(totals.unpriced.turns).toBe(1);
      expect(totals.estimated.turns).toBe(1);
    });

    it('leaves a run unpriced when input or output is missing', () => {
      const { inputTokens: _input, ...noInput } = CURSOR_USAGE;
      const { outputTokens: _output, ...noOutput } = CURSOR_USAGE;
      for (const usage of [null, {}, noInput, noOutput]) {
        expect(run('grok-4.7-high', usage)).toMatchObject({
          cost_usd: null,
          estimated_usd: null,
          input_tokens: null,
          output_tokens: null,
        });
      }
      expect(projectSpend(getDb(), project).totals.unpriced.turns_without_tokens).toBe(4);
    });
  });

  it('keeps the tokens of a model without a known price', () => {
    turn(
      session('codex-cli', 'unknown-model'),
      codexTurn('t', { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 }),
      { engine: 'codex-cli', model: 'unknown-model' },
    );
    expect(projectSpend(getDb(), project).totals.unpriced).toEqual({
      turns: 1,
      turns_without_tokens: 0,
      input_tokens: 600,
      cached_input_tokens: 400,
      cache_write_tokens: 0,
      output_tokens: 50,
    });
  });

  it('estimates a Codex run from its tokens, cached ones at their own rate', () => {
    turn(
      session('codex-cli', 'gpt-6.2-sol'),
      codexTurn('t', {
        input_tokens: 1_000_000,
        cached_input_tokens: 900_000,
        output_tokens: 10_000,
      }),
      { engine: 'codex-cli', model: 'gpt-6.2-sol' },
    );
    const { totals } = projectSpend(getDb(), project);
    expect(totals.estimated.turns).toBe(1);
    expect(totals.estimated.usd).toBeCloseTo(0.1 * 2 + 0.9 * 0.1 + 0.01 * 10);
    expect(totals.priced.turns).toBe(0);
    expect(totals.complete).toBe(true);
  });

  it('charges a resumed Codex thread only for what each run added', () => {
    const s = session('codex-cli', 'gpt-6.2-sol');
    const codex = { engine: 'codex-cli', model: 'gpt-6.2-sol' };
    const usage = (input: number, output: number) => ({
      input_tokens: input,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: output,
    });
    turn(s, codexTurn('one', usage(10_000, 100)), codex);
    const second = turn(s, codexTurn('one', usage(25_000, 300)), codex);
    const fresh = turn(s, codexTurn('two', usage(40_000, 900)), codex);
    expect(lastRow(second)).toMatchObject({ input_tokens: 15_000, output_tokens: 200 });
    expect(lastRow(fresh)).toMatchObject({ input_tokens: 40_000, output_tokens: 900 });
  });

  it('uses the cost Grok reports, and estimates when it leaves it out', () => {
    const grok = (end: object) =>
      createStreamParser('grok-cli').feed(
        Buffer.from(`${JSON.stringify({ type: 'end', stopReason: 'end_turn', ...end })}\n`),
      );
    const usage = { input_tokens: 7210, cache_read_input_tokens: 41_000, output_tokens: 1893 };
    const opts = { engine: 'grok-cli', model: 'grok-4.7' };
    const s = session('grok-cli', 'grok-4.7');
    turn(s, grok({ usage, total_cost_usd: 0.0127, num_turns: 7 }), opts);
    turn(s, grok({ usage }), opts);
    const { totals } = projectSpend(getDb(), project);
    expect(totals.priced).toEqual({ turns: 1, usd: 0.0127 });
    expect(totals.estimated.usd).toBeCloseTo((7210 * 2 + 41_000 * 0.5 + 1893 * 6) / 1e6);
    expect(totals.estimated).toMatchObject({ input_tokens: 7210, cached_input_tokens: 41_000 });
  });

  it('counts a run stopped before its result, but not one that never started', () => {
    const s = session();
    turn(s, [{ type: 'assistant_text', text: 'Working', partial: true }]);
    turn(s, []);
    expect(projectSpend(getDb(), project).totals.unpriced.turns).toBe(1);
  });
});

describe('epic spend', () => {
  it('includes the manager and every worker, deleted ones too', () => {
    const manager = session();
    const epicId = epic(manager);
    const workers = [session(), session(), session()];
    workerCard(epicId, workers[0]!, 'worker');
    workerCard(epicId, workers[1]!, 'card');
    workerCard(epicId, workers[2]!, 'worker');
    turn(manager, [result({ costUsd: 1 })]);
    workers.forEach((w, i) => turn(w, [result({ costUsd: 10 ** (i + 1) })]));
    turn(session(), [result({ costUsd: 5 })]);
    turn(workers[0]!, [result({})]);
    getStmts().deleteSession.run(workers[2]);

    expect(epicSpend(getDb(), epicId)).toMatchObject({
      total_usd: 1111,
      complete: false,
      priced: { turns: 4 },
      unpriced: { turns: 1 },
    });
    const { by_epic } = projectSpend(getDb(), project);
    expect(by_epic.map((e) => [e.epic_id, e.total_usd])).toEqual([
      [epicId, 1111],
      [null, 5],
    ]);
  });

  it('leaves past spend with the epic when the card moves to another one', () => {
    const [from, to] = [epic(), epic()];
    const worker = session();
    const cardId = workerCard(from, worker, 'worker');
    const move = (epicId: string | null) =>
      getDb().prepare('UPDATE kanban_cards SET epic_id = ? WHERE id = ?').run(epicId, cardId);
    turn(worker, [result({ costUsd: 3 })]);
    move(null);
    turn(worker, [result({ costUsd: 7 })]);
    move(to);
    turn(worker, [result({ costUsd: 20 })]);

    expect(epicSpend(getDb(), from).total_usd).toBe(3);
    expect(epicSpend(getDb(), to).total_usd).toBe(20);
    expect(projectSpend(getDb(), project).totals.total_usd).toBe(30);
  });

  it('keeps a run with the epic it started under when the card moves while it runs', () => {
    const [from, to] = [epic(), epic()];
    const worker = session();
    // An earlier run the ledger does not have yet stays with the old epic too.
    turn(worker, [result({ costUsd: 1 })], { ledger: false });
    const cardId = workerCard(from, worker, 'worker');
    const start = () =>
      createSpendRecorder(getDb(), {
        turnId: id('message'),
        projectId: project,
        sessionId: worker,
        agentId: agent,
        engine: 'claude-code',
        model: null,
      });
    const move = (epicId: string | null) =>
      getDb().prepare('UPDATE kanban_cards SET epic_id = ? WHERE id = ?').run(epicId, cardId);

    const first = start();
    first.onEvent({ type: 'assistant_text', text: 'Working', partial: true });
    move(null);
    first.onEvent(result({ costUsd: 3 }));
    const outside = start();
    move(to);
    outside.onEvent(result({ costUsd: 7 }));

    expect(epicSpend(getDb(), from).total_usd).toBe(4);
    expect(epicSpend(getDb(), to).total_usd).toBe(0);
    expect(projectSpend(getDb(), project).totals.total_usd).toBe(11);
  });

  it('adds the run during which the epic was created', () => {
    const planner = session();
    turn(planner, [result({ costUsd: 2 })]);
    const run = createSpendRecorder(getDb(), {
      turnId: id('message'),
      projectId: project,
      sessionId: planner,
      agentId: agent,
      engine: 'claude-code',
      model: null,
    });
    const epicId = epic(planner);
    run.onEvent(result({ costUsd: 3 }));
    expect(epicSpend(getDb(), epicId).total_usd).toBe(5);
  });

  it('adds the planning turns from before the epic existed', () => {
    const planner = session();
    turn(planner, [result({ costUsd: 2 })]);
    const epicId = epic(planner);
    turn(planner, [result({ costUsd: 3 })]);
    expect(epicSpend(getDb(), epicId).total_usd).toBe(5);
  });

  const moveCard = (cardId: string, epicId: string) =>
    getStmts().updateKanbanCardEpic.run(epicId, cardId);

  it.each<[string, (sessionId: string, epicId: string) => void]>([
    ['is linked to it in Epic mode', (s, e) => getStmts().updateSessionLinkedEpic.run(e, s)],
    ['becomes its manager', (s, e) => getStmts().setEpicManagerSession.run(s, e)],
    ['becomes the worker of one of its cards', (s, e) => void workerCard(e, s, 'worker')],
    ['is linked to one of its cards', (s, e) => void workerCard(e, s, 'card')],
    ['has its worker card moved into it', (s, e) => moveCard(workerCard(null, s, 'worker'), e)],
    ['has its linked card moved into it', (s, e) => moveCard(workerCard(null, s, 'card'), e)],
  ])('adds earlier spend, without another run, when a session %s', (_how, link) => {
    const [planner, other, epicId] = [session(), session(), epic()];
    turn(other, [result({ costUsd: 9 })]);
    [2, 3, 4].forEach((costUsd) => turn(planner, [result({ costUsd })]));
    link(planner, epicId);
    expect(epicSpend(getDb(), epicId)).toMatchObject({ total_usd: 9, priced: { turns: 3 } });
  });

  it('decides for each session of a card on its own when the card moves into an epic', () => {
    const [earlier, epicId] = [epic(), epic()];
    const [linked, worker, settled] = [session(), session(), session()];
    const cardId = workerCard(null, linked, 'card');
    for (const s of [linked, worker, settled]) {
      turn(s, [result({ costUsd: 2 })]);
      turn(s, [result({ costUsd: 3 })]);
    }
    getStmts().updateSessionLinkedEpic.run(earlier, settled);
    getStmts().updateSessionLinkedEpic.run(null, settled);
    turn(settled, [result({ costUsd: 7 })]);
    getStmts().setSessionWorkerCard.run(cardId, worker);
    getStmts().setSessionWorkerCard.run(cardId, settled);

    moveCard(cardId, epicId);
    expect(epicSpend(getDb(), epicId).total_usd).toBe(10);
    expect(epicSpend(getDb(), earlier).total_usd).toBe(5);
  });

  it('leaves spend with the first epic when the session is linked to a second', () => {
    const [first, second] = [epic(), epic()];
    const planner = session();
    const link = getStmts().updateSessionLinkedEpic;
    turn(planner, [result({ costUsd: 2 })]);
    link.run(first, planner);
    link.run(null, planner);
    // Outside any epic, but not from before the first one.
    turn(planner, [result({ costUsd: 5 })]);
    link.run(second, planner);
    getStmts().setEpicManagerSession.run(planner, second);

    expect(epicSpend(getDb(), first).total_usd).toBe(2);
    expect(epicSpend(getDb(), second).total_usd).toBe(0);
  });

  it('adds a run in progress to the first epic when the session moves on before it ends', () => {
    const [first, second] = [epic(), epic()];
    const planner = session();
    turn(planner, [result({ costUsd: 2 })]);
    const run = createSpendRecorder(getDb(), {
      turnId: id('message'),
      projectId: project,
      sessionId: planner,
      agentId: agent,
      engine: 'claude-code',
      model: null,
    });
    getStmts().updateSessionLinkedEpic.run(first, planner);
    getStmts().updateSessionLinkedEpic.run(second, planner);
    run.onEvent(result({ costUsd: 3 }));
    expect(epicSpend(getDb(), first).total_usd).toBe(5);
    expect(epicSpend(getDb(), second).total_usd).toBe(0);
  });
});

describe('spend from before the ledger', () => {
  const usage = (input: number) => ({
    input_tokens: input,
    cached_input_tokens: 0,
    output_tokens: 0,
  });

  it('is recorded before the first new run, so a Codex thread keeps its count', () => {
    const s = session('codex-cli', 'gpt-6.2-sol');
    const codex = { engine: 'codex-cli', model: 'gpt-6.2-sol' };
    turn(s, codexTurn('one', usage(10_000)), { ...codex, ledger: false });
    const next = turn(s, codexTurn('one', usage(12_000)), codex);
    expect(lastRow(next)).toMatchObject({ input_tokens: 2_000 });
    expect(projectSpend(getDb(), project).totals.estimated.input_tokens).toBe(12_000);
  });

  it('counts stored runs that stopped before a result as unpriced', async () => {
    getDb().prepare('DELETE FROM model_spend_backfill').run();
    const s = session();
    const text: StreamEvent = { type: 'assistant_text', text: 'Working', partial: true };
    turn(s, [text], { ledger: false });
    turn(s, [{ type: 'system', sessionId: 'cli' } as StreamEvent, text], { ledger: false });
    // Failed to start: nothing but an error.
    turn(s, [{ type: 'error', message: 'no CLI' } as unknown as StreamEvent], { ledger: false });
    await backfillSpendLedger(getDb(), (agentId) => (agentId === agent ? project : null));
    expect(projectSpend(getDb(), project).totals).toMatchObject({
      complete: false,
      unpriced: { turns: 2, turns_without_tokens: 2 },
    });
  });

  it('is recorded once for every session, at the time it happened', async () => {
    const db = getDb();
    db.prepare('DELETE FROM model_spend_backfill').run();
    const s = session();
    const old = turn(s, [result({ costUsd: 6 })], { ledger: false });
    db.prepare(
      "UPDATE session_events SET timestamp = '2026-01-02 03:04:05' WHERE parent_id = ?",
    ).run(old);
    // The stored form of a result whose text was too long to keep.
    const cut = turn(s, [], { ledger: false });
    const long = JSON.stringify(result({ text: 'x'.repeat(9000), costUsd: 2 }));
    getStmts().addSessionEvent.run(
      ...['message', cut, 1, 'result', JSON.stringify({ head: 'x', tail: long.slice(-4096) })],
    );
    const projectOf = (agentId: string) => (agentId === agent ? project : null);
    await backfillSpendLedger(db, projectOf);
    await backfillSpendLedger(db, projectOf);

    const spend = projectSpend(db, project);
    expect(spend.totals.priced).toEqual({ turns: 2, usd: 8 });
    expect(spend.by_day[0]).toMatchObject({ day: '2026-01-02', total_usd: 6 });
  });
});

describe('the spend query', () => {
  it.each(['project_id', 'epic_id'] as const)('finds rows by %s through an index', (scope) => {
    const { sql, params } = spendQuery(scope, 'x', { from: '2026-01-01', to: '2026-02-01' });
    const plan = getDb()
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params) as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join('\n')).toMatch(
      new RegExp(
        `SEARCH model_spend_turns USING INDEX \\w+ \\(${scope}=\\? AND recorded_at>\\? AND recorded_at<\\?\\)`,
      ),
    );
  });
});

describe('parseSpendWindow', () => {
  it('reads days and times', () => {
    expect(parseSpendWindow(undefined, undefined)).toEqual({});
    expect(parseSpendWindow('2026-12-01', '2026-12-31')).toEqual({
      from: '2026-12-01 00:00:00',
      to: '2027-01-01 00:00:00',
    });
    expect(parseSpendWindow('2026-12-01T10:00:00+02:00', '2026-12-01T09:00:00Z')).toEqual({
      from: '2026-12-01 08:00:00',
      to: '2026-12-01 09:00:00',
    });
  });

  it.each([
    ['yesterday', undefined],
    ['2026-02-30', undefined],
    ['2026-12-01T10:00:00', undefined],
    ['2026-12-02', '2026-12-01'],
    [['2026-12-01'], undefined],
  ])('refuses %j to %j', (from, to) => {
    expect(parseSpendWindow(from, to)).toBeNull();
  });
});
