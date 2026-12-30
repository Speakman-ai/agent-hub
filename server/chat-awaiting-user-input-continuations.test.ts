/**
 * Every host-scheduled continuation must stand down when the turn asked the
 * user for input. Each case makes one path eligible (ReAct hop, transient
 * error retry, engine failover, Finalize auto-start) and runs it twice: once
 * with a pending question, where the path must not fire, and once without,
 * as a control proving the setup really triggers it.
 *
 * Drives real handleChat turns against a fake CLI script; no real engine is
 * spawned (see server/test/setup.ts).
 */
import './test/setup.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type { ActiveChatProcess } from './active-chat-process.js';
import config from './config.js';
import { getDb, getStmts } from './db.js';
import {
  CURSOR_SPEND_ROW,
  SPEND_ROW_COLUMNS,
  cursorResultLine,
} from './test/cursor-result-line.js';
import { computeUsageByAgent } from './usage-aggregation.js';
import { getLinkTransfer, projectHasPreparingTurn } from './project-link-transfer.js';
import { linkLocalProject } from './remote-project-link.js';
import { remoteHubFetch, setRemoteHubBridge, type RemoteHubBridge } from './remote-hubs.js';
import { agentActivity } from './devtools/agent-activity.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import type { Agent, EnrichedAgent, MessageRow, Project, SessionRow } from './types.js';
import type { EngineAvailability, SupportedEngine } from './engine-availability.js';

vi.mock('./cursor-create-chat.js', () => ({
  createCursorChatBounded: vi.fn(async () => 'cursor-chat-1'),
}));
vi.mock('./cursor-auth-warm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cursor-auth-warm.js')>()),
  warmCursorAuthForSpawn: vi.fn(async () => {}),
}));

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
  userHasEngineCreds: vi.fn(() => false),
  resolveUserCliCredOverride: vi.fn(() => undefined),
}));

// Codex is the only other authenticated engine, so failover has somewhere to go.
vi.mock('./engine-availability.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./engine-availability.js')>();
  return {
    ...actual,
    probeAllEngineAvailability: vi.fn(async () => {
      const out = {} as Record<SupportedEngine, EngineAvailability>;
      for (const engine of actual.ALL_SUPPORTED_ENGINES) {
        out[engine] =
          engine === 'codex-cli'
            ? { engine, available: true }
            : { engine, available: false, reason: 'no-credentials', detail: 'none' };
      }
      return out;
    }),
  };
});

vi.mock('./remote-hubs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./remote-hubs.js')>()),
  remoteHubFetch: vi.fn(),
}));

const testPrefix = `await-cont-${randomUUID().slice(0, 8)}`;
const agentId = `${testPrefix}-agent`;
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'await-cont-'));
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

type AutoCommit = ChatHandlerDeps['autoCommitAndPR'];

function makeDeps(
  activeProcesses: Map<string, ActiveChatProcess>,
  bin: string,
  autoCommitAndPR: AutoCommit,
): ChatHandlerDeps {
  const agent = { id: agentId, name: 'Await target', engine: 'claude-code' } as Agent;
  const project = {
    id: `${testPrefix}-project`,
    name: 'Await target project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: 'dev',
    agents: [],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'Await target',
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
    autoCommitAndPR,
    tryAutonomousDispatch: vi.fn(),
  };
}

function seedSession(engine = 'claude-code', model = 'auto'): string {
  const sessionId = `${testPrefix}-session-${randomUUID().slice(0, 8)}`;
  getStmts().createSession.run(sessionId, agentId, 'Await', engine, model, 1, 0, 1);
  return sessionId;
}

async function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Fake claude-code CLI. Records each spawn's prompt, replays the stream lines
 * on the first spawn only (from a file, since fenced blocks contain
 * backticks), and exits with `firstExit` on that spawn and 0 afterwards.
 */
function makeFakeCli(
  streamJsonLines: string[],
  firstExit = 0,
  nextLines: string[] = [],
): { bin: string; argFile: string } {
  const id = randomUUID();
  const argFile = path.join(tmpRoot, `${id}.args`);
  const streamFile = path.join(tmpRoot, `${id}.jsonl`);
  const nextFile = path.join(tmpRoot, `${id}.next.jsonl`);
  writeFileSync(nextFile, nextLines.join('\n') + '\n');
  const onceFile = path.join(tmpRoot, `${id}.once`);
  const bin = path.join(tmpRoot, `${id}-fake-cli.sh`);
  writeFileSync(streamFile, streamJsonLines.map((line) => `${line}\n`).join(''));
  writeFileSync(
    bin,
    `#!/bin/sh\n` +
      `for a in "$@"; do last="$a"; done\n` +
      `printf '%s\\000' "$last" >> "${argFile}"\n` +
      `cat >/dev/null 2>&1\n` +
      `if [ ! -f "${onceFile}" ]; then\n` +
      `  : > "${onceFile}"\n` +
      `  cat "${streamFile}"\n` +
      `  exit ${firstExit}\n` +
      `fi\n` +
      `cat "${nextFile}"\n` +
      `exit 0\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, argFile };
}

function spawnCount(argFile: string): number {
  if (!existsSync(argFile)) return 0;
  return readFileSync(argFile, 'utf8').split('\u0000').length - 1;
}

interface TurnResult {
  sessionId: string;
  spawns: number;
  autoCommit: ReturnType<typeof vi.fn>;
}

/** Runs one user turn, then waits `settleMs` for anything the Hub schedules after it. */
async function runTurn(
  streamJsonLines: string[],
  opts: { firstExit?: number; settleMs?: number; engine?: string; model?: string } = {},
): Promise<TurnResult> {
  const sessionId = seedSession(opts.engine, opts.model);
  const { bin, argFile } = makeFakeCli(streamJsonLines, opts.firstExit ?? 0);
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const autoCommit = vi.fn(async () => undefined);
  const { handleChat } = createChatHandler(
    makeDeps(activeProcesses, bin, autoCommit as unknown as AutoCommit),
  );
  await handleChat(null, { type: 'chat', agentId, sessionId, content: 'Do the thing.' });
  await waitFor(() => spawnCount(argFile) >= 1);
  await waitFor(() => autoCommit.mock.calls.length >= 1);
  await new Promise((resolve) => setTimeout(resolve, opts.settleMs ?? 400));
  await waitFor(() => activeProcesses.size === 0);
  return { sessionId, spawns: spawnCount(argFile), autoCommit };
}

function textLine(text: string): string {
  return JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
}

function errorResultLine(text: string): string {
  return JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: text });
}

function systemKinds(sessionId: string): string[] {
  return (getStmts().getMessages.all(sessionId) as MessageRow[])
    .filter((m) => m.role === 'system' && m.metadata)
    .map((m) => String(JSON.parse(m.metadata as string).kind));
}

const ASK = [
  '```agenthub:ask',
  JSON.stringify({
    askId: 'env',
    question: 'Which environment?',
    header: 'Env',
    options: [
      { label: 'dev', description: 'Dev' },
      { label: 'prod', description: 'Prod' },
    ],
  }),
  '```',
].join('\n');

const CREDENTIAL = [
  '```agenthub:credential-request',
  JSON.stringify({
    requestId: 'login',
    service: 'Tracker',
    purpose: 'Sign in',
    fields: [{ key: 'password', label: 'Password', type: 'password' }],
  }),
  '```',
].join('\n');

// An unknown skill still injects a load-error block, which is enough context
// to make the ReAct chain eligible for another hop without any network.
const REACT = `<agenthub:react>${JSON.stringify({
  actions: [{ tool: 'skill', name: 'no-such-skill-for-await-test' }],
})}</agenthub:react>`;

describe('ReAct hop', () => {
  it('control: loaded context schedules a follow-up turn', async () => {
    const { spawns } = await runTurn([textLine(`Loading a skill.\n\n${REACT}`)]);
    expect(spawns).toBe(2);
  });

  it('is suppressed by a pending ask picker', async () => {
    const { spawns } = await runTurn([textLine(`Which one?\n\n${ASK}\n\n${REACT}`)]);
    expect(spawns).toBe(1);
  });

  it('is suppressed by a pending credential request', async () => {
    const { spawns } = await runTurn([textLine(`Need a login.\n\n${CREDENTIAL}\n\n${REACT}`)]);
    expect(spawns).toBe(1);
  });
});

describe('transient error retry', () => {
  const transient = errorResultLine('API Error: socket hang up');

  it('control: an errored turn with output schedules a retry', async () => {
    const { sessionId } = await runTurn([textLine('Working on it.'), transient], {
      firstExit: 1,
    });
    expect(systemKinds(sessionId)).toContain('turn_error_retry');
  });

  it('is suppressed by a pending ask picker', async () => {
    const { sessionId, spawns } = await runTurn([textLine(`Which one?\n\n${ASK}`), transient], {
      firstExit: 1,
      settleMs: 2_500,
    });
    expect(systemKinds(sessionId)).not.toContain('turn_error_retry');
    expect(spawns).toBe(1);
  });
});

describe('engine failover', () => {
  const usage = errorResultLine('Claude AI usage limit reached|1751500000');

  it('control: an exhausted engine fails over and continues', async () => {
    const { sessionId, spawns } = await runTurn([textLine('Working on it.'), usage], {
      firstExit: 1,
    });
    expect(systemKinds(sessionId)).toContain('engine_failover');
    expect((getStmts().getSession.get(sessionId) as SessionRow).engine).toBe('codex-cli');
    expect(spawns).toBe(2);
  });

  it('is suppressed by a pending credential request', async () => {
    const { sessionId, spawns } = await runTurn(
      [textLine(`Need a login.\n\n${CREDENTIAL}`), usage],
      { firstExit: 1 },
    );
    expect(systemKinds(sessionId)).not.toContain('engine_failover');
    expect((getStmts().getSession.get(sessionId) as SessionRow).engine).toBe('claude-code');
    expect(spawns).toBe(1);
  });
});

describe('Finalize auto-start', () => {
  function allowFinalize(autoCommit: ReturnType<typeof vi.fn>): unknown {
    const call = autoCommit.mock.calls.at(-1) as unknown[];
    return (call[call.length - 1] as { allowFinalizeAutoStart?: boolean }).allowFinalizeAutoStart;
  }

  it('control: a clean turn allows Finalize to auto-start', async () => {
    const { autoCommit } = await runTurn([textLine('All done.')]);
    expect(allowFinalize(autoCommit)).toBe(true);
  });

  it('is blocked by a pending ask picker', async () => {
    const { autoCommit } = await runTurn([textLine(`Ship to which env?\n\n${ASK}`)]);
    expect(allowFinalize(autoCommit)).toBe(false);
  });

  it('is blocked by a pending credential request', async () => {
    const { autoCommit } = await runTurn([textLine(`Need a login.\n\n${CREDENTIAL}`)]);
    expect(allowFinalize(autoCommit)).toBe(false);
  });
});

describe('model spend', () => {
  it('books the reported cost of a turn, and a turn without a result as unpriced', async () => {
    const spendOf = (sessionId: string) =>
      getDb()
        .prepare(
          'SELECT project_id, agent_id, engine, cost_usd FROM model_spend_turns WHERE session_id = ?',
        )
        .all(sessionId);
    const booked = {
      project_id: `${testPrefix}-project`,
      agent_id: agentId,
      engine: 'claude-code',
    };
    const done = JSON.stringify({ type: 'result', result: 'Done', total_cost_usd: 0.42 });

    const priced = await runTurn([textLine('Done'), done]);
    expect(spendOf(priced.sessionId)).toEqual([{ ...booked, cost_usd: 0.42 }]);
    const silent = await runTurn([textLine('Done')]);
    expect(spendOf(silent.sessionId)).toEqual([{ ...booked, cost_usd: null }]);
  });

  it('books the tokens of a Cursor turn, and shows chat and usage the figures it had', async () => {
    const { sessionId } = await runTurn([cursorResultLine('Done')], {
      engine: 'cursor-agent',
      model: 'composer-2.5',
    });
    expect(
      getDb()
        .prepare(`SELECT ${SPEND_ROW_COLUMNS} FROM model_spend_turns WHERE session_id = ?`)
        .all(sessionId),
    ).toEqual([CURSOR_SPEND_ROW]);
    const stored = getDb()
      .prepare(
        `SELECT payload FROM session_events WHERE event_type = 'result'
          AND parent_id IN (SELECT id FROM messages WHERE session_id = ?)`,
      )
      .pluck()
      .all(sessionId) as string[];
    expect(stored.map((payload) => JSON.parse(payload))).toMatchObject([
      { durationMs: 5234, costUsd: null, numTurns: null, inputTokens: null, outputTokens: null },
    ]);
    expect(
      computeUsageByAgent(getDb()).filter((row) => row.agent_id === agentId)[0]!.total_turns,
    ).toBe(0);
  });

  it('books the summary of a long reply once, beside the turn and not to its session', async () => {
    const rows = () =>
      getDb()
        .prepare(
          `SELECT session_id, epic_id, cost_usd FROM model_spend_turns
            WHERE project_id = ? AND engine = 'claude-code' ORDER BY rowid`,
        )
        .all(`${testPrefix}-project`) as Array<Record<string, unknown>>;
    const before = rows().length;
    const result = (text: string, cost: number) =>
      JSON.stringify({ type: 'result', subtype: 'success', result: text, total_cost_usd: cost });
    const summary = makeFakeCli([result('The short version.', 0.07)]);
    const claudeBin = config.claudeBin;
    config.claudeBin = summary.bin;
    try {
      const reply = 'A long reply. '.repeat(40);
      const { sessionId, spawns } = await runTurn([textLine(reply), result(reply, 0.42)]);
      await waitFor(() => rows().length >= before + 2);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(spawns).toBe(1);
      expect(spawnCount(summary.argFile)).toBe(1);
      expect(rows().slice(before)).toEqual(
        expect.arrayContaining([
          { session_id: sessionId, epic_id: null, cost_usd: 0.42 },
          { session_id: expect.stringMatching(/^run:/), epic_id: null, cost_usd: 0.07 },
        ]),
      );
      expect(rows()).toHaveLength(before + 2);
    } finally {
      config.claudeBin = claudeBin;
    }
  });
});

describe('linking during an admitted interaction', () => {
  it.each(['ReAct', 'transient retry'] as const)(
    '%s finishes before the transfer snapshot',
    async (kind) => {
      const priorMode = process.env.AGENT_HUB_MODE;
      process.env.AGENT_HUB_MODE = 'local';
      const sessionId = seedSession();
      const lines =
        kind === 'ReAct'
          ? [textLine(`Loading context.\n${REACT}`)]
          : [textLine('Partial work'), errorResultLine('API Error: socket hang up')];
      const { bin, argFile } = makeFakeCli(lines, 0, [
        textLine('Continuation completed before snapshot'),
      ]);
      const previousBridge = setRemoteHubBridge({
        available: () => true,
        request: (async () => [
          { id: 'test-hub', url: 'https://hub.test', status: 'ok' },
        ]) as RemoteHubBridge['request'],
      });
      execFileSync('git', ['init', '-q'], { cwd: tmpRoot });
      execFileSync('git', ['config', 'remote.origin.url', 'https://hub.test/git/target.git'], {
        cwd: tmpRoot,
      });
      const activeProcesses = new Map<string, ActiveChatProcess>();
      let finishFirst!: () => void;
      const firstTail = new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
      let finishSecond!: () => void;
      const secondTail = new Promise<void>((resolve) => {
        finishSecond = resolve;
      });
      let tails = 0;
      const autoCommit = vi.fn(async () => {
        tails++;
        await (tails === 1 ? firstTail : secondTail);
      });
      const deps = makeDeps(activeProcesses, bin, autoCommit as unknown as AutoCommit);
      const { project, agent } = deps.findAgent(agentId)!;
      project.id = `link-chain-${randomUUID()}`;
      project.agents = [agent];
      project.workInPlace = true;
      const { handleChat } = createChatHandler(deps);
      const link = () =>
        linkLocalProject(
          { saveProjects: vi.fn() },
          {
            project,
            hubId: 'test-hub',
            remoteProjectId: 'target',
          },
        );
      let exported = '';
      vi.mocked(remoteHubFetch).mockImplementation(async (_hub, route, init) => {
        if (route === '/api/projects') return Response.json([{ id: 'target', name: 'Target' }]);
        if (route.endsWith('/git-host')) return Response.json({ enabled: true, repoExists: true });
        for await (const chunk of init?.body as unknown as AsyncIterable<string>) exported += chunk;
        return Response.json({
          status: 'completed',
          bundleId: getLinkTransfer(project.id)!.bundleId,
        });
      });
      try {
        await handleChat(null, { type: 'chat', agentId, sessionId, content: 'Finish the chain' });
        await waitFor(() => tails === 1);
        // Link's persisted waiting transition occurs while the first CLI's
        // ReAct exit handler is still running, before it schedules the next hop.
        await expect(link()).rejects.toMatchObject({ code: 'sessions_running' });
        await handleChat(null, {
          type: 'chat',
          agentId,
          sessionId,
          content: 'NEW WORK MUST NOT RUN',
        });
        expect(spawnCount(argFile)).toBe(1);
        finishFirst();
        // Waiting-state polling must not mistake the scheduling gap or retry
        // backoff for idle and export the partial transcript.
        await waitFor(() => tails === 2, 8000);
        expect(spawnCount(argFile)).toBe(2);
        await expect(link()).rejects.toMatchObject({ code: 'sessions_running' });
        expect(exported).toBe('');
        finishSecond();
        await waitFor(
          () =>
            !agentActivity.busySessions().includes(sessionId) &&
            !projectHasPreparingTurn(project.id),
        );
        await link();
        expect(getLinkTransfer(project.id)?.phase).toBe('archived');
        expect(exported).toContain('Continuation completed before snapshot');
        expect(exported).not.toContain('NEW WORK MUST NOT RUN');
      } finally {
        finishFirst();
        finishSecond();
        getDb().prepare('DELETE FROM project_link_transfers WHERE project_id = ?').run(project.id);
        getDb()
          .prepare('DELETE FROM project_link_transfer_agents WHERE project_id = ?')
          .run(project.id);
        if (priorMode === undefined) delete process.env.AGENT_HUB_MODE;
        else process.env.AGENT_HUB_MODE = priorMode;
        setRemoteHubBridge(previousBridge);
        vi.mocked(remoteHubFetch).mockReset();
      }
    },
  );
});
