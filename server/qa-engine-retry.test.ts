/**
 * A QA run whose engine CLI dies, from the CLI's output to the end of the run: the
 * real chat handler, turn-end bus, agent activity and run watcher, with shell
 * scripts for the CLIs (never the real ones). Only the clock the watcher checks by
 * is moved by hand; the turns themselves run in real time.
 */
import './test/setup.js';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { ActiveChatProcess } from './active-chat-process.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { getDb, getStmts } from './db.js';
import {
  QA_ENVIRONMENT_RUN_IDLE_MS,
  initQaEnvironmentRuns,
  type QaEnvironmentRunDeps,
} from './qa-environment-runs.js';
import { launchQaRun, type QaRunLaunchDeps } from './qa-run-launch.js';
import { addQaCase, approveQaPlan, completeQaRunIfCovered, recordQaResult } from './qa-status.js';
import type { Agent, EnrichedAgent, Project } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));
vi.mock('./effective-model.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./effective-model.js')>()),
  resolveAgentSpawnEngineAndModel: () => ({ engine: 'claude-code', model: 'claude-opus-4-8' }),
}));
vi.mock('./engine-availability.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./engine-availability.js')>();
  return {
    ...actual,
    probeAllEngineAvailability: async () =>
      Object.fromEntries(
        actual.ALL_SUPPORTED_ENGINES.map((e) => [e, { available: e === 'codex-cli' }]),
      ),
  };
});
// Agent activity counts a session as busy for five real seconds after each turn.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SHA = 'c'.repeat(40);
const ENV = 'env-1';
vi.mock('./finalize/qa-environment-setup.js', () => {
  const env = {
    ...{ id: 'env-1', projectId: 'proj', headSha: 'c'.repeat(40), status: 'ready' },
    ...{ deadlineAt: Number.MAX_SAFE_INTEGER, createdAt: 0, readyAt: 0, ports: [], detail: null },
  };
  const service = {
    get: () => env,
    status: async () => env,
    upstream: () => ({ host: '10.0.0.4', port: 1 }),
    logs: () => [],
  };
  return { finalizeQaEnvironments: () => service };
});

const DIAGNOSTIC = '[claude-code:unrecognized_model] {"model":"m","query_source":"sdk"}';
const INIT = '{"type":"system","subtype":"init","session_id":"s","model":"m"}';
const TEXT = '{"type":"assistant","message":{"content":[{"type":"text","text":"Looking."}]}}';
const RESULT = '{"type":"result","subtype":"success","is_error":false,"result":"Looking."}';
const CUT = '{"type":"user","message":{"content":[{"type":"tool_res';

const agent = { id: 'proj-qa', name: 'QA', role: 'qa', engine: 'claude-code' } as Agent;
const project = {
  ...{ id: 'proj', name: 'Proj', cwd: '/tmp', ahw: '' },
  agents: [agent],
} as unknown as Project;

let dir: string;
let calls: string;
let gate: string;
const activeProcesses = new Map<string, ActiveChatProcess>();

/**
 * A CLI that notes its start, waits for the gate file, prints its lines and exits
 * cleanly. The n-th start of a CLI prints the n-th list; the last one repeats.
 */
function cli(name: string, ...turns: string[][]): string {
  const bin = path.join(dir, `${name}.sh`);
  const count = path.join(dir, `${name}.count`);
  const cases = turns.map(
    (lines, i) =>
      `${i === turns.length - 1 ? '*' : i + 1}) ${lines.map((l) => `printf '%s\\n' '${l}'`).join('; ') || ':'} ;;`,
  );
  writeFileSync(
    bin,
    [
      '#!/bin/sh',
      `echo ${name} >> '${calls}'`,
      `echo x >> '${count}'`,
      `n=$(wc -l < '${count}' | tr -d ' ')`,
      `while [ ! -f '${gate}' ]; do sleep 0.02; done`,
      `case $n in`,
      ...cases,
      'esac',
      `echo '${DIAGNOSTIC}' >&2`,
      'exit 0',
      '',
    ].join('\n'),
  );
  chmodSync(bin, 0o755);
  return bin;
}
const started = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);
const openGate = () => writeFileSync(gate, '');
const closeGate = () => rmSync(gate, { force: true });

async function until(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; !cond(); i++) {
    if (i > 2_000) throw new Error(`never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
/** Let the watcher check until `cond`, without the whole quiet period passing. */
async function checkUntil(what: string, cond: () => boolean): Promise<void> {
  await until(what, () => {
    if (cond()) return true;
    if (activeProcesses.size === 0) vi.advanceTimersByTime(5_000);
    return cond();
  });
}

let bins: { claude: string; codex: string };
let deps: QaEnvironmentRunDeps & QaRunLaunchDeps;

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'qa-engine-retry-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach((ctx) => {
  calls = path.join(dir, `${ctx.task.id}.calls`);
  gate = path.join(dir, `${ctx.task.id}.gate`);
  for (const name of ['claude', 'codex']) rmSync(path.join(dir, `${name}.count`), { force: true });
  // `setTimeout` stays real: chat and the CLIs run in real time.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const { handleChat } = createChatHandler({
    broadcast: () => {},
    findAgent: () => ({ project, agent }),
    getEnrichedAgent: () =>
      ({ ...agent, projectId: 'proj', cwd: '/tmp', ahw: '', workspace: '/tmp' }) as EnrichedAgent,
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => bins.claude,
    getCodexBin: () => bins.codex,
    getCursorBin: () => bins.claude,
    getGeminiBin: () => bins.claude,
    getGrokBin: () => bins.claude,
    uploadsDir: '/tmp',
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => '/tmp'),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  } as unknown as ChatHandlerDeps);
  deps = {
    findProject: () => project,
    broadcast: vi.fn(),
    handleChat,
    config: {},
    activeProcesses,
  } as unknown as typeof deps;
  initQaEnvironmentRuns(deps);
});
afterEach(async () => {
  openGate();
  await until('the last CLI ended', () => activeProcesses.size === 0);
  vi.useRealTimers();
});

async function launch() {
  const id = `plan-${Math.random().toString(36).slice(2)}`;
  getStmts().insertQaPlan.run(id, 'proj', 'finalize', 'Checkout', '', null, null);
  const caseIds = ['Login', 'Pay'].map((title) => addQaCase(id, { title }).id);
  const res = await launchQaRun(deps, approveQaPlan(id), {
    ...{ startedBy: null, ownerUserId: null, environmentId: ENV },
  });
  if (!res.ok) throw new Error(res.error);
  await until('the first CLI started', () => started().length === 1);
  return { runId: res.run.id, sessionId: res.sessionId, caseIds };
}
const runOf = (id: string) => getStmts().getQaRun.get(id)!;
const results = (id: string) => getStmts().listQaResultsByRun.all(id);
const engineOf = (sessionId: string) =>
  (getStmts().getSession.get(sessionId) as { engine: string }).engine;
const replies = (sessionId: string) =>
  getDb()
    .prepare("SELECT content FROM messages WHERE session_id = ? AND role = 'assistant'")
    .pluck()
    .all(sessionId) as string[];

it.each([
  ['with only a diagnostic line', []],
  ['in the middle of its output', [INIT, CUT]],
  ['after some text', [INIT, TEXT]],
])('a CLI that dies %s is replaced, and the run can pass', async (_how, lines) => {
  bins = { claude: cli('claude', lines, [INIT, TEXT, RESULT]), codex: cli('codex', []) };
  const { runId, sessionId, caseIds } = await launch();
  recordQaResult(runId, caseIds[0]!, { verdict: 'pass' });
  openGate();
  await until('the first CLI ended', () => activeProcesses.size === 0);
  closeGate();
  await checkUntil('a fresh CLI started', () => started().length === 2);

  const next = runOf(runId).session_id!;
  expect(next).not.toBe(sessionId);
  expect(engineOf(next)).toBe('claude-code');
  expect(runOf(runId)).toMatchObject({ status: 'running', head_sha: SHA });
  expect(results(runId)).toMatchObject([{ case_id: caseIds[0], verdict: 'pass' }]);
  expect(replies(sessionId).join()).not.toContain('unrecognized_model');

  // The fresh agent takes its time: the run waits for as long as it works.
  vi.advanceTimersByTime(5 * QA_ENVIRONMENT_RUN_IDLE_MS);
  expect(runOf(runId)).toMatchObject({ status: 'running', session_id: next });
  recordQaResult(runId, caseIds[1]!, { verdict: 'pass' });
  completeQaRunIfCovered(runId);
  expect(runOf(runId)).toMatchObject({ status: 'passed', agent_error: null });
});

it('goes over to the fallback engine, and ends as a fault in QA when that dies too', async () => {
  bins = { claude: cli('claude', [INIT, CUT]), codex: cli('codex', []) };
  const { runId, caseIds } = await launch();
  recordQaResult(runId, caseIds[0]!, { verdict: 'pass' });
  openGate();
  await checkUntil('the run ended', () => runOf(runId).status !== 'running');

  expect(started()).toEqual(['claude', 'claude', 'codex']);
  expect(engineOf(runOf(runId).session_id!)).toBe('codex-cli');
  expect(runOf(runId)).toMatchObject({
    status: 'failed',
    agent_error: expect.stringMatching(/failed 3 times in a row.*codex-cli stopped before/),
  });
  expect(Object.fromEntries(results(runId).map((r) => [r.case_id, r.verdict]))).toEqual({
    [caseIds[0]!]: 'pass',
    [caseIds[1]!]: 'blocked',
  });
});

it('an agent that finished its turn is not replaced', async () => {
  bins = { claude: cli('claude', [INIT, TEXT, RESULT]), codex: cli('codex', []) };
  const { runId } = await launch();
  openGate();
  await until('the CLI ended', () => activeProcesses.size === 0);
  await checkUntil('the run ended', () => runOf(runId).status !== 'running');
  expect(started()).toEqual(['claude']);
  expect(runOf(runId).agent_error).toBeNull();
  expect(results(runId)[0]!.actual).toBe('The QA agent stopped before testing this case.');
});
