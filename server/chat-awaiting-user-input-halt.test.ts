/**
 * When a turn asks the user for input (an `agenthub:ask` picker or an
 * `agenthub:credential-request` card), the Hub must stop driving the session:
 * no host-scheduled continuation, and a run that keeps calling tools after
 * asking is stopped so the question is the last thing on screen.
 *
 * Uses the argv-recording fake CLI pattern from
 * `chat-ephemeral-background-bash-wiring.test.ts` — no real `claude` is ever
 * spawned (see the guard in `server/test/setup.ts`).
 */
import './test/setup.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type { ActiveChatProcess } from './active-chat-process.js';
import { getDb, getStmts } from './db.js';
import { getOrCreateBoard } from './routes/board.js';
import { computeSessionNeedsInput } from './session-needs-input.js';
import { sessionForwardDispatchKey } from '../shared/utils/sessionForwardDispatchKey.js';
import { MAX_FORWARD_CORRECTIONS } from './session-forward-check.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { _resetEphemeralBackgroundBashForTesting } from './ephemeral-background-bash.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

const hub = vi.hoisted(() => ({ ask: vi.fn() }));
vi.mock('./hub-forward-check.js', () => ({ askHubForwardRefusal: hub.ask }));
const cloudRun = vi.hoisted(() => new Set<string>());
vi.mock('./desktop-runner/turn-context.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./desktop-runner/turn-context.js')>()),
  isCloudRunLocalSession: (id: string) => cloudRun.has(id),
}));

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const testPrefix = `await-input-${randomUUID().slice(0, 8)}`;
const agentId = `${testPrefix}-agent`;
const PROJECT_ID = `${testPrefix}-project`;
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'await-input-'));
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  _resetEphemeralBackgroundBashForTesting();
});

function makeDeps(activeProcesses: Map<string, ActiveChatProcess>, bin: string): ChatHandlerDeps {
  const agent = { id: agentId, name: 'BG target', engine: 'claude-code' } as Agent;
  const project = {
    id: PROJECT_ID,
    name: 'BG target project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: 'dev',
    agents: [agent],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'BG target',
    engine: 'claude-code',
    projectId: project.id,
    cwd: tmpRoot,
    ahw: tmpRoot,
    workspace: tmpRoot,
  } as EnrichedAgent;

  return {
    broadcast: () => {},
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) => (id === agentId ? enriched : null),
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => bin,
    getCursorBin: () => bin,
    getGeminiBin: () => bin,
    getCodexBin: () => bin,
    getGrokBin: () => bin,
    uploadsDir: tmpRoot,
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => tmpRoot),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
}

function seedSession(): string {
  const sessionId = `${testPrefix}-session-${randomUUID().slice(0, 8)}`;
  getStmts().createSession.run(sessionId, agentId, 'BG shells', 'claude-code', 'auto', 1, 0, 1);
  return sessionId;
}

async function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Delimiter between recorded prompts — no prompt can contain a NUL byte. */
const PROMPT_SEPARATOR = '\u0000';

/**
 * A fake claude-code CLI: appends the last argv element (the prompt) to a
 * shared record file and optionally replays canned stream-json lines on stdout.
 *
 * Appends rather than overwrites because a single `handleChat` call can spawn
 * the CLI more than once — a ReAct hop, an error retry, or the background-shell
 * recovery continuation. Tests need the whole sequence, not just the last one.
 */
function makeFakeCli(
  streamJsonLines: string[] = [],
  tail = 'cat >/dev/null 2>&1\nexit 0',
  everySpawn = false,
): { bin: string; argFile: string } {
  const argFile = path.join(tmpRoot, `${randomUUID()}.args`);
  // The stream lines carry fenced blocks, and backticks inside a shell string
  // would run as command substitution, so replay them from a file instead.
  const streamFile = path.join(tmpRoot, `${randomUUID()}.jsonl`);
  const onceFile = path.join(tmpRoot, `${randomUUID()}.once`);
  const bin = path.join(tmpRoot, `${randomUUID()}-fake-cli.sh`);
  writeFileSync(streamFile, streamJsonLines.map((line) => `${line}\n`).join(''));
  writeFileSync(
    bin,
    `#!/bin/sh\n` +
      `for a in "$@"; do last="$a"; done\n` +
      `printf '%s\\000' "$last" >> "${argFile}"\n` +
      `if [ ! -f "${onceFile}" ] || ${everySpawn}; then\n` +
      `  : > "${onceFile}"\n` +
      `  cat "${streamFile}"\n` +
      `fi\n` +
      `${tail}\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, argFile };
}

function recordedPrompts(argFile: string): string[] {
  if (!existsSync(argFile)) return [];
  return readFileSync(argFile, 'utf8').split(PROMPT_SEPARATOR).slice(0, -1);
}

/**
 * Runs one turn against a fake CLI and returns every prompt the CLI was
 * spawned with, in order. `expectedSpawns` is the number of spawns the turn is
 * expected to produce; the helper waits for that many and then for the session
 * to go quiet, so a continuation dispatched via `setImmediate` is never missed.
 */
async function runTurn(
  sessionId: string,
  content: string,
  streamJsonLines: string[] = [],
  expectedSpawns = 1,
  everySpawn = false,
): Promise<string[]> {
  const { bin, argFile } = makeFakeCli(streamJsonLines, undefined, everySpawn);
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const { handleChat } = createChatHandler(makeDeps(activeProcesses, bin));

  await handleChat(null, { type: 'chat', agentId, sessionId, content });
  await waitFor(() => recordedPrompts(argFile).length >= expectedSpawns);
  await waitFor(() => activeProcesses.size === 0);
  // A continuation is dispatched from `setImmediate` after the process map
  // empties, so "empty once" is not "done". Require it to stay empty.
  await new Promise((resolve) => setTimeout(resolve, 250));
  await waitFor(() => activeProcesses.size === 0);

  return recordedPrompts(argFile);
}

/** Claude stream-json for one `Bash` tool call. */
function bashToolUseLine(
  command: string,
  background: boolean,
  description?: string,
  toolUseId = `toolu_${randomUUID().slice(0, 8)}`,
): string {
  return JSON.stringify({
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          id: toolUseId,
          name: 'Bash',
          input: {
            command,
            description,
            ...(background ? { run_in_background: true } : {}),
          },
        },
      ],
    },
  });
}

function textLine(text: string): string {
  return JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
}

const ASK_TEXT = [
  'Which environment should I use?',
  '```agenthub:ask',
  JSON.stringify({
    askId: 'env-pick',
    question: 'Which environment?',
    header: 'Env',
    options: [
      { label: 'dev', description: 'Dev stack' },
      { label: 'prod', description: 'Production' },
    ],
  }),
  '```',
].join('\n');

const CREDENTIAL_TEXT = [
  'I need your login.',
  '```agenthub:credential-request',
  JSON.stringify({
    requestId: 'tracker-login',
    service: 'Tracker',
    purpose: 'Sign in',
    fields: [{ key: 'password', label: 'Password', type: 'password' }],
  }),
  '```',
].join('\n');

interface Row {
  role: string;
  content: string;
  metadata: string | null;
}

describe('a turn that asks the user for input stops the session', () => {
  it('does not dispatch a host continuation after an ask picker', async () => {
    const sessionId = seedSession();
    // Without the gate, the dangling background shell alone schedules a
    // recovery continuation that runs without the user's answer.
    const prompts = await runTurn(sessionId, 'Deploy it.', [
      textLine(ASK_TEXT),
      bashToolUseLine('npm run build', true, 'Build'),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(prompts).toHaveLength(1);
    // The parser lifts the fence out of the saved text, so the row carries a
    // metadata stamp that the background-shell watcher reads.
    const messages = getStmts().getMessages.all(sessionId) as Row[];
    const assistant = messages.filter((m) => m.role === 'assistant');
    expect(assistant).toHaveLength(1);
    const meta = JSON.parse(assistant[0].metadata ?? '{}');
    expect(meta.awaitingUserInput).toBe(true);
    expect(meta.awaitingUserInputKinds).toEqual(['ask']);
  });

  it('stamps a forward-card turn with its kind so pollers can tell it from a question', async () => {
    const sessionId = seedSession();
    const forward = [
      'Filed a card.',
      '```agenthub:forward',
      JSON.stringify({ agentId, projectId: PROJECT_ID, name: 'Fix it', prompt: 'Fix it' }),
      '```',
    ].join('\n');
    await runTurn(sessionId, 'Check intake.', [textLine(forward)]);
    const messages = getStmts().getMessages.all(sessionId) as Row[];
    const assistant = messages.filter((m) => m.role === 'assistant');
    expect(assistant).toHaveLength(1);
    const meta = JSON.parse(assistant[0].metadata ?? '{}');
    expect(meta.awaitingUserInput).toBe(true);
    expect(meta.awaitingUserInputKinds).toEqual(['forward']);
  });

  it('stops a run that keeps calling tools after requesting a credential', async () => {
    const sessionId = seedSession();
    const { bin, argFile } = makeFakeCli(
      [textLine(CREDENTIAL_TEXT), bashToolUseLine('sleep 60', false, 'Wait')],
      'exec sleep 60',
    );

    const activeProcesses = new Map<string, ActiveChatProcess>();
    const { handleChat } = createChatHandler(makeDeps(activeProcesses, bin));
    const started = Date.now();
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'Check my tickets.' });
    await waitFor(() => recordedPrompts(argFile).length >= 1);
    await waitFor(() => activeProcesses.size === 0, 15_000);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(Date.now() - started).toBeLessThan(20_000);
    expect(recordedPrompts(argFile)).toHaveLength(1);

    const messages = getStmts().getMessages.all(sessionId) as Row[];
    const assistant = messages.filter((m) => m.role === 'assistant');
    expect(assistant).toHaveLength(1);
    expect(assistant[0].content).toContain('agenthub:credential-request');
    expect(
      messages.some((m) => m.role === 'system' && m.metadata?.includes('awaiting_user_input_halt')),
    ).toBe(true);
    expect(messages.some((m) => m.content.startsWith('Run cancelled'))).toBe(false);
    const session = getStmts().getSession.get(sessionId) as { last_turn_error: string | null };
    expect(session.last_turn_error).toBeNull();
  });

  it('lets a run that did not ask anything finish normally', async () => {
    const sessionId = seedSession();
    const prompts = await runTurn(sessionId, 'Read it.', [
      textLine('Reading the file now.'),
      bashToolUseLine('cat README.md', false),
    ]);
    expect(prompts).toHaveLength(1);
    const messages = getStmts().getMessages.all(sessionId) as Row[];
    expect(messages.some((m) => m.metadata?.includes('awaiting_user_input_halt'))).toBe(false);
  });
});

describe('a forward card the press would refuse', () => {
  /** An epic manager chat, with one card on its epic and one on no epic. */
  function seedManager() {
    const sessionId = seedSession();
    const stmts = getStmts();
    const { board } = getOrCreateBoard(stmts, PROJECT_ID);
    const todo = (stmts.getKanbanColumns.all(board.id) as Array<{ id: string; name: string }>).find(
      (c) => c.name === 'To Do',
    )!;
    const epicId = randomUUID();
    stmts.createKanbanEpic.run(epicId, board.id, 'Checkout', null, '#123456', 0, null);
    stmts.setEpicManagerSession.run(sessionId, epicId);
    const card = (epic: string | null): string => {
      const id = randomUUID();
      const nulls = [null, null, null, null, null, null] as const;
      stmts.createKanbanCard.run(id, todo.id, board.id, 'Pay', null, 'medium', ...nulls, 0);
      getDb().prepare('UPDATE kanban_cards SET epic_id = ? WHERE id = ?').run(epic, id);
      return id;
    };
    return { sessionId, ownCard: card(epicId), foreignCard: card(null) };
  }

  function forwardText(name: string, cardId?: string): string {
    const fields = { projectId: PROJECT_ID, agentId, name, prompt: `Do ${name}`, cardId };
    return ['Starting it.', '```agenthub:forward', JSON.stringify(fields), '```'].join('\n');
  }

  function assistantRows(sessionId: string): Array<Row & { id: string }> {
    return (getStmts().getMessages.all(sessionId) as Array<Row & { id: string }>).filter(
      (m) => m.role === 'assistant',
    );
  }

  function forwardEvents(messageId: string): Array<{ name: string; refusedReason?: string }> {
    const rows = getStmts().getMessageSessionForwardEvents.all(messageId) as Array<{
      payload: string;
    }>;
    return rows.map((row) => JSON.parse(row.payload));
  }

  const NO_CARD = 'The forward card names no kanban card (cardId)';

  it('flags a manager card with no cardId on save and tells the agent in the same turn', async () => {
    const { sessionId } = seedManager();
    const prompts = await runTurn(sessionId, 'Start it.', [textLine(forwardText('Bug'))], 2);

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Session forward card refused');
    expect(prompts[1]).toContain(`"Bug": ${NO_CARD}`);
    const [first] = assistantRows(sessionId);
    expect(forwardEvents(first.id)).toMatchObject([{ name: 'Bug', refusedReason: NO_CARD }]);
    // Nothing to press, so the chat is not waiting on the person.
    expect(JSON.parse(first.metadata ?? '{}').awaitingUserInput).toBeUndefined();
    expect(computeSessionNeedsInput(getStmts(), sessionId)).toBeNull();
  });

  it('names a card that is not on the epic', async () => {
    const { sessionId, foreignCard } = seedManager();
    const text = forwardText('Bug', foreignCard);
    const prompts = await runTurn(sessionId, 'Start it.', [textLine(text)], 2);
    expect(prompts[1]).toContain(`Card ${foreignCard} is not on epic "Checkout"`);
  });

  it('leaves a valid manager card alone', async () => {
    const { sessionId, ownCard } = seedManager();
    const prompts = await runTurn(sessionId, 'Start it.', [textLine(forwardText('Pay', ownCard))]);
    expect(prompts).toHaveLength(1);
    const [first] = assistantRows(sessionId);
    const events = forwardEvents(first.id);
    expect(events).toHaveLength(1);
    expect(events[0].refusedReason).toBeUndefined();
    expect(JSON.parse(first.metadata ?? '{}').awaitingUserInputKinds).toEqual(['forward']);
    expect(computeSessionNeedsInput(getStmts(), sessionId)).toBe('question');
  });

  it('still corrects the refused card when another card in the reply is valid', async () => {
    const { sessionId, ownCard } = seedManager();
    const text = `${forwardText('Pay', ownCard)}\n\n${forwardText('Bug')}`;
    const prompts = await runTurn(sessionId, 'Start both.', [textLine(text)], 2);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('"Bug"');
    expect(prompts[1]).not.toContain('"Pay"');

    // The correction reply posted no card; the valid one still waits.
    const stmts = getStmts();
    const rows = assistantRows(sessionId);
    expect(rows).toHaveLength(2);
    expect(forwardEvents(rows[1].id)).toEqual([]);
    expect(computeSessionNeedsInput(stmts, sessionId)).toBe('question');

    const [pay] = stmts.getMessageSessionForwardEvents.all(rows[0].id) as Array<{
      payload: string;
    }>;
    const key = sessionForwardDispatchKey({
      sessionId,
      messageId: rows[0].id,
      forwardId: JSON.parse(pay.payload).forwardId,
      occurrence: 0,
    });
    stmts.claimSessionDispatchKey.run('owner', key, 'hash');
    const started = ['worker', agentId, PROJECT_ID, 'Pay', '[]', 'manual'];
    stmts.completeSessionDispatchKey.run(...started, 'owner', key);
    expect(computeSessionNeedsInput(stmts, sessionId)).toBeNull();
  });

  it('waits for the person when the same turn also asked a question', async () => {
    const { sessionId } = seedManager();
    const text = `${ASK_TEXT}\n\n${forwardText('Bug')}`;
    const prompts = await runTurn(sessionId, 'Start it.', [textLine(text)]);
    expect(prompts).toHaveLength(1);
  });

  it('checks a card that arrived only as partial text', async () => {
    const { sessionId } = seedManager();
    const partial = JSON.stringify({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: forwardText('Bug') },
      },
    });
    await runTurn(sessionId, 'Start it.', [partial], 2);
    const [first] = assistantRows(sessionId);
    expect(forwardEvents(first.id)).toMatchObject([{ refusedReason: NO_CARD }]);
    expect(first.content).not.toContain('agenthub:forward');
  });

  describe('in a Hub session run on this computer', () => {
    // The epic and its cards are on the Hub, so nothing local can judge these.
    function seedCloudRun(): string {
      const sessionId = seedSession();
      cloudRun.add(sessionId);
      hub.ask.mockReset();
      return sessionId;
    }

    it("posts the card with the Hub's reason and has the agent correct it", async () => {
      const sessionId = seedCloudRun();
      hub.ask.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return NO_CARD;
      });
      const prompts = await runTurn(sessionId, 'Start it.', [textLine(forwardText('Bug'))], 2);
      expect(prompts[1]).toContain(`"Bug": ${NO_CARD}`);
      const [first] = assistantRows(sessionId);
      expect(forwardEvents(first.id)).toMatchObject([{ name: 'Bug', refusedReason: NO_CARD }]);
      expect(JSON.parse(first.metadata ?? '{}').awaitingUserInput).toBeUndefined();
      expect(hub.ask).toHaveBeenCalledTimes(1);
    });

    it('takes the Hub over what this computer knows', async () => {
      const sessionId = seedCloudRun();
      hub.ask.mockResolvedValue(null);
      const text = forwardText('Bug').replace(agentId, 'only-on-the-hub');
      const prompts = await runTurn(sessionId, 'Start it.', [textLine(text)]);
      expect(prompts).toHaveLength(1);
      const [first] = assistantRows(sessionId);
      expect(forwardEvents(first.id)[0].refusedReason).toBeUndefined();
      expect(JSON.parse(first.metadata ?? '{}').awaitingUserInputKinds).toEqual(['forward']);
    });

    /** The CLI posts `text`, calls a tool at once, then keeps running until stopped. */
    async function runThenTool(sessionId: string, text: string) {
      const lines = [textLine(text), bashToolUseLine('npm test', false)];
      const { bin, argFile } = makeFakeCli(lines, 'exec sleep 3');
      const active = new Map<string, ActiveChatProcess>();
      const { handleChat } = createChatHandler(makeDeps(active, bin));
      const startedAt = Date.now();
      await handleChat(null, { type: 'chat', agentId, sessionId, content: 'Start it.' });
      await waitFor(() => assistantRows(sessionId).length > 0);
      const elapsed = Date.now() - startedAt;
      await new Promise((resolve) => setTimeout(resolve, 300));
      const spawns = recordedPrompts(argFile).length;
      await waitFor(() => active.size === 0);
      const halted = (getStmts().getMessages.all(sessionId) as Row[]).some((m) =>
        (m.metadata ?? '').includes('awaiting_user_input_halt'),
      );
      return { elapsed, spawns, halted };
    }
    const answerLate = (byName: Record<string, string | null>) =>
      hub.ask.mockImplementation(async (_project, _session, forward: { name: string }) => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return byName[forward.name];
      });

    it('stops a run that called a tool before the Hub accepted its card', async () => {
      const sessionId = seedCloudRun();
      answerLate({ Pay: null });
      const run = await runThenTool(sessionId, forwardText('Pay'));
      expect(run).toMatchObject({ halted: true, spawns: 1 });
      expect(run.elapsed).toBeLessThan(2_500);
      const [first] = assistantRows(sessionId);
      expect(JSON.parse(first.metadata ?? '{}').awaitingUserInputKinds).toEqual(['forward']);
    });

    it('lets the run go on when the Hub refuses the card, or one posted with it', async () => {
      for (const text of [forwardText('Bug'), `${forwardText('Pay')}\n\n${forwardText('Bug')}`]) {
        const sessionId = seedCloudRun();
        answerLate({ Pay: null, Bug: NO_CARD });
        const run = await runThenTool(sessionId, text);
        expect(run).toMatchObject({ halted: false, spawns: 2 });
      }
    }, 20_000);
  });

  it('stops after a few corrections that repeat the mistake', async () => {
    const { sessionId } = seedManager();
    const spawns = MAX_FORWARD_CORRECTIONS + 1;
    const lines = [textLine(forwardText('Bug'))];
    const prompts = await runTurn(sessionId, 'Start it.', lines, spawns, true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(prompts).toHaveLength(spawns);
  });

  it('checks the agent of an ordinary chat card', async () => {
    const sessionId = seedSession();
    const text = forwardText('Bug').replace(agentId, 'nobody');
    const prompts = await runTurn(sessionId, 'Start it.', [textLine(text)], 2);
    expect(prompts[1]).toContain('Agent "nobody" cannot host a background session');
  });
});
