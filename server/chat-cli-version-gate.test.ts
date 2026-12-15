/**
 * A model the installed engine CLI cannot run must fail once, clearly, and
 * never as a string of spawned turns that each die on the CLI's version error.
 * `spawn` and the CLI version probe are mocked, so no executable ever runs.
 */
import './test/setup.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import type { ActiveChatProcess } from './active-chat-process.js';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { resetLearnedMinCliVersionsForTests } from './engine-cli-version.js';
import { finalizeTurnEndSubscriber } from './finalize/turn-end.js';
import { editQueuedMessage, QUEUED_MESSAGE_NOT_FOUND } from './queue-item-edit.js';
import { drainedQueueChatMessage, type DrainedQueueRow } from './queued-turn-kind.js';
import { buildTurnErrorHaltNotice } from './turn-error.js';
import type { Agent, EnrichedAgent, MessageRow, Project } from './types.js';

const FAKE_CLI = '/fake-cli/claude';
const VERSION_ERROR =
  "Prompt is too long · automatic compaction failed: API Error: 400 Claude Code 2.1.281 does not support this model; version 2.1.290 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.";

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = null;
  pid = undefined;
  kill() {
    return true;
  }
}

const procs: FakeProc[] = [];

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, ...rest: unknown[]) => {
      if (bin !== FAKE_CLI) return (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      const proc = new FakeProc();
      procs.push(proc);
      setImmediate(() => proc.emit('spawn'));
      return proc;
    }),
  };
});

const probe = vi.hoisted(() => vi.fn<(bin: string) => Promise<string | null>>());
vi.mock('./engine-cli-version-probe.js', () => ({
  probeEngineCliVersion: probe,
  forgetEngineCliVersion: vi.fn(),
  parseCliVersionOutput: vi.fn(),
}));

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const testPrefix = `cli-version-${randomUUID().slice(0, 8)}`;
const agentId = `${testPrefix}-agent`;
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'cli-version-'));
});
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});
beforeEach(() => {
  procs.length = 0;
  probe.mockReset();
  resetLearnedMinCliVersionsForTests();
});

function setup(model: string) {
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const frames: Array<Record<string, unknown>> = [];
  const agent = { id: agentId, name: 'Gate', engine: 'claude-code' } as Agent;
  const project = {
    id: `${testPrefix}-project`,
    name: 'Gate project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: 'dev',
    agents: [],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'Gate',
    engine: 'claude-code',
    projectId: project.id,
    cwd: tmpRoot,
    ahw: tmpRoot,
    workspace: tmpRoot,
  } as EnrichedAgent;
  const drainQueue = vi.fn();
  const deps: ChatHandlerDeps = {
    broadcast: (frame) => frames.push(frame as Record<string, unknown>),
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) => (id === agentId ? enriched : null),
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => FAKE_CLI,
    getCursorBin: () => FAKE_CLI,
    getGeminiBin: () => FAKE_CLI,
    getCodexBin: () => FAKE_CLI,
    getGrokBin: () => FAKE_CLI,
    uploadsDir: tmpRoot,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => tmpRoot),
    drainQueue,
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
  const sessionId = `${testPrefix}-s-${randomUUID().slice(0, 8)}`;
  getStmts().createSession.run(sessionId, agentId, 'Gate', 'claude-code', model, 1, 0, 1);
  return { handleChat: createChatHandler(deps).handleChat, frames, sessionId, drainQueue };
}

const messages = (sessionId: string) => getStmts().getMessages.all(sessionId) as MessageRow[];

async function waitFor(cond: () => boolean, ms = 10_000) {
  const start = Date.now();
  while (!cond() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 20));
}

describe('model vs installed CLI version', () => {
  it('refuses before spawn when the installed CLI is older than the model needs', async () => {
    probe.mockResolvedValue('2.1.281');
    const { handleChat, sessionId, frames } = setup('claude-fable-5-2');
    const outcomes: string[] = [];
    const unsubscribe = finalizeTurnEndSubscriber.subscribe(sessionId, (o) => outcomes.push(o));

    try {
      await handleChat(null, { type: 'chat', agentId, sessionId, content: 'continue' });
      await waitFor(() => messages(sessionId).some((m) => m.role === 'assistant'));
    } finally {
      unsubscribe();
    }

    // A Finalize wait settles now, and Finalize automation stays blocked.
    expect(outcomes).toEqual(['spawn_failed']);
    const row = getStmts().getSession.get(sessionId) as { last_turn_error: string | null };
    expect(row.last_turn_error).toContain('2.1.290 or newer');

    expect(procs).toHaveLength(0);
    expect(probe).toHaveBeenCalledWith(FAKE_CLI);
    const replies = messages(sessionId).filter((m) => m.role !== 'user');
    expect(replies).toHaveLength(1);
    expect(replies[0].content).toContain('Claude Code 2.1.281');
    expect(replies[0].content).toContain('2.1.290 or newer');
    expect(replies[0].content).toContain('claude update');
    expect(frames.some((f) => f.type === 'error' && f.sessionId === sessionId)).toBe(true);
  });

  it('spawns when the installed CLI is new enough', async () => {
    probe.mockResolvedValue('2.1.290');
    const { handleChat, sessionId } = setup('claude-fable-5-2');
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'continue' });
    await waitFor(() => procs.length > 0);
    expect(procs).toHaveLength(1);
  });

  it('reports the CLI version error once, not as a context-length error, and gates the next turn', async () => {
    // A model with no known minimum: the CLI's own error is the first signal.
    probe.mockResolvedValue('2.1.281');
    const { handleChat, sessionId } = setup('claude-opus-5-5');
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'hello' });
    await waitFor(() => procs.length > 0);
    const proc = procs[0];
    proc.stdout.write(
      `${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: VERSION_ERROR })}\n`,
    );
    proc.stdout.end();
    proc.stderr.end();
    setImmediate(() => proc.emit('close', 1, null));
    await waitFor(() => messages(sessionId).some((m) => m.role === 'assistant'));
    await new Promise((r) => setTimeout(r, 100));

    const after = messages(sessionId).filter((m) => m.role !== 'user');
    expect(after).toHaveLength(1);
    expect(after[0].content).toContain('Claude Code 2.1.281');
    expect(after[0].content).toContain('2.1.290 or newer');
    expect(after[0].content).not.toMatch(/prompt is too long/i);
    expect(after.some((m) => (m.metadata ?? '').includes('turn_error_halt'))).toBe(false);

    // The CLI told us the minimum: the next turn is refused without a spawn.
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'try again' });
    await waitFor(() => messages(sessionId).filter((m) => m.role === 'assistant').length > 1);
    expect(procs).toHaveLength(1);
  });

  it.each([
    ['a fresh turn', 0],
    ['a turn whose retry budget is spent', 2],
  ])(
    'never retries or fails over a version error whose numbers look like HTTP codes (%s)',
    async (_label, retriesSoFar) => {
      // 2.1.500 matches the transient "500" pattern once the text is rewritten.
      probe.mockResolvedValue(null);
      const { handleChat, sessionId } = setup('claude-opus-5-5');
      await handleChat(null, {
        type: 'chat',
        agentId,
        sessionId,
        content: 'hello',
        _transientErrorRetry: retriesSoFar,
      } as Parameters<typeof handleChat>[1]);
      await waitFor(() => procs.length > 0);
      const proc = procs[0];
      const error =
        'API Error: 400 Claude Code 2.1.500 does not support this model; version 2.1.501 or newer is required.';
      proc.stdout.write(
        `${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: error })}\n`,
      );
      proc.stdout.end();
      proc.stderr.end();
      setImmediate(() => proc.emit('close', 1, null));
      await waitFor(() => messages(sessionId).some((m) => m.role === 'assistant'));
      await new Promise((r) => setTimeout(r, 100));

      const kinds = messages(sessionId)
        .filter((m) => m.role === 'system')
        .map((m) => String(JSON.parse(m.metadata ?? '{}').kind));
      expect(kinds).not.toContain('turn_error_retry');
      expect(kinds).not.toContain('turn_error_halt');
      expect(kinds.filter((k) => k.startsWith('engine_failover'))).toEqual([]);
      const assistant = messages(sessionId).filter((m) => m.role === 'assistant');
      expect(assistant).toHaveLength(1);
      expect(assistant[0].content).toContain('2.1.501 or newer');
      expect(procs).toHaveLength(1);
    },
  );

  it('keeps a successful reply that quotes the version error', async () => {
    // Someone asks what the error means; the answer quotes it on a clean exit.
    probe.mockResolvedValue('2.1.281');
    const { handleChat, sessionId } = setup('claude-opus-5-5');
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'what does it mean?' });
    await waitFor(() => procs.length > 0);
    const reply = `The CLI said: "${VERSION_ERROR}" so it needs an update.`;
    const proc = procs[0];
    proc.stdout.write(
      `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } })}\n`,
    );
    proc.stdout.write(
      `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: reply })}\n`,
    );
    proc.stdout.end();
    proc.stderr.end();
    setImmediate(() => proc.emit('close', 0, null));
    await waitFor(() => messages(sessionId).some((m) => m.role === 'assistant'));
    await new Promise((r) => setTimeout(r, 100));

    const assistant = messages(sessionId).filter((m) => m.role === 'assistant');
    expect(assistant).toHaveLength(1);
    expect(assistant[0].content).toContain('so it needs an update');
    expect(assistant[0].content).not.toMatch(/^⚠️ Error/);
    const row = getStmts().getSession.get(sessionId) as { last_turn_error: string | null };
    expect(row.last_turn_error).toBeNull();

    // Nothing was learned: the next turn still spawns.
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'thanks' });
    await waitFor(() => procs.length > 1);
    expect(procs).toHaveLength(2);
  });
});

describe('system notices are never user turns', () => {
  it.each([
    ['a turn-error notice', buildTurnErrorHaltNotice(VERSION_ERROR, 0)],
    ['a notice with an emoji', '⚠️ **Preview stopped.** The dev server exited 🛑'],
  ])('refuses %s copied from far back in a long session', async (_label, notice) => {
    probe.mockResolvedValue(null);
    const { handleChat, sessionId } = setup('claude-opus-5-5');
    const add = (role: string, content: string) =>
      getStmts().addMessage.run(
        randomUUID(),
        sessionId,
        role,
        content,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      );
    add('system', notice);
    // Far more newer messages than any recent-window check would read.
    for (let i = 0; i < 60; i++) add(i % 2 ? 'assistant' : 'user', `message ${i}`);

    const sent: string[] = [];
    const ws = { send: (s: string) => sent.push(s), readyState: 1 };
    await handleChat(ws, {
      type: 'chat',
      agentId,
      sessionId,
      content: notice.replace(/\*\*/g, '').replace(/\s+/g, ' '),
    });
    await new Promise((r) => setTimeout(r, 100));

    expect(messages(sessionId).filter((m) => m.role === 'user')).toHaveLength(30);
    expect(procs).toHaveLength(0);
    expect(sent.some((s) => s.includes('system notice'))).toBe(true);
  });

  it('refuses a user message that only repeats a turn-error notice', async () => {
    probe.mockResolvedValue(null);
    const { handleChat, sessionId } = setup('claude-opus-5-5');
    const notice = buildTurnErrorHaltNotice(VERSION_ERROR, 0);
    getStmts().addMessage.run(
      randomUUID(),
      sessionId,
      'system',
      notice,
      null,
      null,
      null,
      JSON.stringify({ kind: 'turn_error_halt', retries: 0 }),
      null,
      null,
      null,
    );
    const sent: string[] = [];
    const ws = { send: (s: string) => sent.push(s), readyState: 1 };

    // What message #29 was: the notice copied off the page, whitespace collapsed.
    await handleChat(ws, {
      type: 'chat',
      agentId,
      sessionId,
      content: notice.replace(/\s+/g, ' '),
    });
    await new Promise((r) => setTimeout(r, 100));

    expect(messages(sessionId).filter((m) => m.role === 'user')).toHaveLength(0);
    expect(procs).toHaveLength(0);
    expect(sent.some((s) => s.includes('system notice'))).toBe(true);
  });

  it('still sends a message that quotes the notice inside the person’s own words', async () => {
    probe.mockResolvedValue(null);
    const { handleChat, sessionId } = setup('claude-opus-5-5');
    const notice = buildTurnErrorHaltNotice(VERSION_ERROR, 0);
    getStmts().addMessage.run(
      randomUUID(),
      sessionId,
      'system',
      notice,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );
    await handleChat(null, {
      type: 'chat',
      agentId,
      sessionId,
      content: `What does this mean? ${notice}`,
    });
    await waitFor(() => procs.length > 0);
    expect(messages(sessionId).filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('refuses a queued-message edit into a notice, so the drain runs the original', async () => {
    probe.mockResolvedValue(null);
    const { handleChat, sessionId } = setup('claude-opus-5-5');
    const notice = buildTurnErrorHaltNotice(VERSION_ERROR, 0);
    getStmts().addMessage.run(
      randomUUID(),
      sessionId,
      'system',
      notice,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    );

    // A turn is running, so the next message is queued.
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'first' });
    await waitFor(() => procs.length > 0);
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'second' });
    const queued = getStmts().getNextQueuedMessage.get(sessionId) as DrainedQueueRow;
    expect(queued.content).toBe('second');

    const broadcast = vi.fn();
    const refused = editQueuedMessage(
      { stmts: getStmts(), broadcast },
      sessionId,
      queued.id,
      notice.replace(/\s+/g, ' '),
    );
    expect(refused?.error).toMatch(/system notice/);
    expect(refused?.currentContent).toBe('second');
    expect(broadcast).not.toHaveBeenCalled();
    expect((getStmts().getNextQueuedMessage.get(sessionId) as DrainedQueueRow).content).toBe(
      'second',
    );

    // Finish the running turn, then drain the way index.ts does.
    const proc = procs[0];
    proc.stdout.write(
      `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' })}\n`,
    );
    proc.stdout.end();
    proc.stderr.end();
    setImmediate(() => proc.emit('close', 0, null));
    await waitFor(() => messages(sessionId).some((m) => m.role === 'assistant'));
    const next = getStmts().getNextQueuedMessage.get(sessionId) as DrainedQueueRow;
    getStmts().dequeueMessage.run(next.id);
    await handleChat(
      null,
      drainedQueueChatMessage(next) as unknown as Parameters<typeof handleChat>[1],
    );
    await waitFor(() => procs.length > 1);

    const userTexts = messages(sessionId)
      .filter((m) => m.role === 'user')
      .map((m) => m.content);
    expect(userTexts).toEqual(['first', 'second']);
  });

  it('applies an ordinary queued-message edit', () => {
    const sessionId = `${testPrefix}-edit-${randomUUID().slice(0, 8)}`;
    getStmts().createSession.run(
      sessionId,
      agentId,
      'Gate',
      'claude-code',
      'claude-opus-5-5',
      1,
      0,
      1,
    );
    const id = randomUUID();
    getStmts().enqueueMessage.run(id, sessionId, agentId, 'old', null, 0, 0);
    const broadcast = vi.fn();
    expect(editQueuedMessage({ stmts: getStmts(), broadcast }, sessionId, id, 'new')).toBeNull();
    expect((getStmts().getNextQueuedMessage.get(sessionId) as DrainedQueueRow).content).toBe('new');
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: 'queue_item_edited' }));
  });

  it.each([
    ['a copy of the caller’s own notice', true],
    ['ordinary text', false],
  ])(
    'a message id from another session, with %s, reveals and changes nothing',
    (_label, useNotice) => {
      const mine = `${testPrefix}-mine-${randomUUID().slice(0, 8)}`;
      const theirs = `${testPrefix}-theirs-${randomUUID().slice(0, 8)}`;
      for (const id of [mine, theirs]) {
        getStmts().createSession.run(
          id,
          agentId,
          'Gate',
          'claude-code',
          'claude-opus-5-5',
          1,
          0,
          1,
        );
      }
      const notice = buildTurnErrorHaltNotice(VERSION_ERROR, 0);
      getStmts().addMessage.run(
        randomUUID(),
        mine,
        'system',
        notice,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      );
      const victimId = randomUUID();
      getStmts().enqueueMessage.run(victimId, theirs, agentId, 'their secret', null, 0, 0);
      getStmts().addMessage.run(
        victimId,
        theirs,
        'user',
        'their secret',
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      );

      const broadcast = vi.fn();
      const result = editQueuedMessage(
        { stmts: getStmts(), broadcast },
        mine,
        victimId,
        useNotice ? notice : 'overwritten',
      );

      expect(result).toEqual({ error: QUEUED_MESSAGE_NOT_FOUND, currentContent: null });
      expect(JSON.stringify(result)).not.toContain('their secret');
      expect(broadcast).not.toHaveBeenCalled();
      expect((getStmts().getNextQueuedMessage.get(theirs) as DrainedQueueRow).content).toBe(
        'their secret',
      );
      expect(messages(theirs).map((m) => m.content)).toEqual(['their secret']);
    },
  );
});
