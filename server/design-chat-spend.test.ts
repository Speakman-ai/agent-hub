/** Design Studio turns in the spend ledger. `spawn` is an in-memory process. */
import { randomUUID } from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from './db.js';
import { handleDesignCancel, handleDesignChat, initDesignChat } from './design-chat.js';
import type { AppConfig, DesignWithProjects, Stmts } from './types.js';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
}));
vi.mock('./process-groups.js', () => ({ trackChild: vi.fn(), killProcessGroup: vi.fn() }));
vi.mock('./cursor-auth-warm.js', () => ({ warmCursorAuthForSpawn: async () => {} }));
vi.mock('./cursor-create-chat.js', () => ({ createCursorChatBounded: async () => 'chat-1' }));
vi.mock('./per-user-cli-spawn.js', () => ({ resolveSessionCliSpawnEnv: () => ({}) }));
vi.mock('./designs-store.js', () => ({
  appendDesignMessage: (design_id: string, role: string, content: string) => ({
    id: role,
    design_id,
    role,
    content,
  }),
  listDesignMessages: () => [],
  listDesignFiles: () => [],
}));

let projectId: string;
let designId: string;
const broadcast = vi.fn();

beforeEach(() => {
  projectId = `project-${randomUUID()}`;
  designId = `design-${randomUUID()}`;
  broadcast.mockClear();
});

async function turn(
  engine: string,
  lines: object[],
  opts: { linked?: boolean; code?: number; during?: () => void } = {},
): Promise<void> {
  const project = { id: projectId, name: 'P', cwd: tmpdir(), agents: [] };
  const design = {
    id: designId,
    name: 'Landing',
    imported_session_id: null,
    agent_engine: engine,
    agent_model: null,
    engine_session_id: null,
    linkedProjects: opts.linked === false ? [] : [project],
  } as unknown as DesignWithProjects;
  vi.mocked(spawn).mockImplementationOnce(() => {
    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    Object.assign(proc, { stdout, stderr: new PassThrough() });
    setImmediate(() => {
      stdout.write(lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
      setImmediate(() => {
        opts.during?.();
        proc.emit('close', opts.code ?? 0);
      });
    });
    return proc;
  });
  const getBin = () => '/fake-cli';
  initDesignChat({
    stmts: { updateDesignEngineSessionId: { run: vi.fn() } } as unknown as Stmts,
    broadcast,
    getClaudeBin: getBin,
    getCursorBin: getBin,
    getGeminiBin: getBin,
    getCodexBin: getBin,
    getGrokBin: getBin,
    getConfig: () =>
      ({
        defaultTimeoutMs: 60_000,
        dataDir: tmpdir(),
        engineValidModels: { [engine]: ['m'] },
        engineDefaultModels: { [engine]: 'm' },
        defaultModel: 'm',
        allValidModels: ['m'],
      }) as unknown as AppConfig,
    getDesign: () => design,
    getDesignsRoot: tmpdir,
    getDefaultSkillsDir: tmpdir,
  });
  await handleDesignChat(null, { designId, content: 'make it blue' });
}

const rows = (id = projectId) =>
  getDb()
    .prepare(
      `SELECT agent_id, epic_id, engine, model, cost_usd, input_tokens AS input,
              cached_input_tokens AS cached, output_tokens AS output
         FROM model_spend_turns WHERE project_id = ? ORDER BY rowid`,
    )
    .all(id);

const said = { type: 'assistant', message: { content: [{ type: 'text', text: 'Blue.' }] } };
const priced = {
  type: 'result',
  result: 'Blue.',
  total_cost_usd: 0.5,
  usage: { input_tokens: 10, cache_read_input_tokens: 4, output_tokens: 2 },
};

describe('design turns', () => {
  it('records one row for a turn of a linked design and sends the same reply', async () => {
    await turn('claude-code', [said, priced]);
    expect(rows()).toEqual([
      {
        agent_id: '__design_studio__',
        epic_id: null,
        engine: 'claude-code',
        model: 'm',
        cost_usd: 0.5,
        input: 10,
        cached: 4,
        output: 2,
      },
    ]);
    const replies = broadcast.mock.calls.map(([e]) => e.message?.content).filter(Boolean);
    expect(replies).toEqual(['make it blue', 'Blue.']);
  });

  it('records it in the organization it started in', async () => {
    const own = getDb();
    const during = () => initDb(mkdtempSync(path.join(tmpdir(), 'design-org-')));
    await turn('claude-code', [said, priced], { during });
    try {
      expect(rows()).toEqual([]);
    } finally {
      initDb(path.dirname(own.name));
    }
    expect(rows()).toHaveLength(1);
  });

  it('records nothing for a design linked to no project', async () => {
    const all = () => getDb().prepare('SELECT COUNT(*) AS n FROM model_spend_turns').get();
    const before = all();
    await turn('claude-code', [said, priced], { linked: false });
    expect(all()).toEqual(before);
  });

  it('reads the tokens on the result of Cursor', async () => {
    const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 0 };
    await turn('cursor-agent', [said, { type: 'result', result: 'Blue.', usage }]);
    expect(rows()).toMatchObject([{ cost_usd: null, input: 10, cached: 20, output: 5 }]);
  });

  it("subtracts a Codex thread's earlier turns", async () => {
    const codex = (input_tokens: number, output_tokens: number) => [
      { type: 'thread.started', thread_id: 't1' },
      {
        type: 'turn.completed',
        usage: { input_tokens, cached_input_tokens: 0, output_tokens },
      },
    ];
    await turn('codex-cli', codex(100, 10));
    await turn('codex-cli', codex(250, 30));
    expect(rows()).toMatchObject([
      { input: 100, output: 10 },
      { input: 150, output: 20 },
    ]);
  });

  it.each([
    ['its last text', said],
    [
      'a file edit whose content comes later',
      {
        type: 'tool_call',
        subtype: 'started',
        call_id: 'c1',
        tool_call: { editToolCall: { args: { path: 'index.html' } } },
        timestamp_ms: 1,
      },
    ],
  ])('records a Cursor turn cancelled after %s as unpriced', async (_what, record) => {
    await turn('cursor-agent', [record], {
      code: 143,
      during: () => handleDesignCancel(designId),
    });
    expect(rows()).toMatchObject([{ engine: 'cursor-agent', cost_usd: null, output: null }]);
  });

  it('records a cancelled turn as unpriced', async () => {
    await turn('claude-code', [said], { code: 143, during: () => handleDesignCancel(designId) });
    expect(broadcast).toHaveBeenCalledWith({ type: 'design_cancelled', designId });
    expect(rows()).toMatchObject([{ cost_usd: null, output: null }]);
  });
});
