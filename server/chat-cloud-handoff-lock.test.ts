/**
 * A local session handed off to the cloud refuses new agent turns: the branch
 * it pushed now belongs to the cloud session.
 */
import './test/setup.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import type { ChildProcess } from 'child_process';
import type { ActiveChatProcess } from './active-chat-process.js';
import { wrapHostChildProcess } from './active-chat-process.js';
import {
  CLOUD_HANDOFF_LOCK_MESSAGE,
  CLOUD_HANDOFF_PENDING_MESSAGE,
  admittedTurnsInFolder,
  getCloudHandoff,
  setCloudFinalizeDb,
} from './local-cloud-finalize.js';
import type { Agent, EnrichedAgent, MessageRow, Project } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

let mem: Database.Database;
let prevMode: string | undefined;

beforeEach(async () => {
  prevMode = process.env.AGENT_HUB_MODE;
  process.env.AGENT_HUB_MODE = 'local';
  mem = new Database(':memory:');
  setCloudFinalizeDb(mem);
  await getCloudHandoff('init'); // creates the table
});

afterEach(() => {
  setCloudFinalizeDb(null);
  mem.close();
  if (prevMode === undefined) delete process.env.AGENT_HUB_MODE;
  else process.env.AGENT_HUB_MODE = prevMode;
});

function markHandedOff(sessionId: string, status = 'handed_off') {
  mem
    .prepare(
      `INSERT INTO local_cloud_handoffs (local_session_id, hub_url, remote_project_id,
         remote_project_name, branch, base_branch, pushed_sha, automation, status, cloud_session_id)
       VALUES (?, 'https://hub.example.com', 'acme', 'Acme', 'feature', 'main', ?, 'merge', ?, 'cloud-1')`,
    )
    .run(sessionId, 'a'.repeat(40), status);
}

function setup(busy: boolean) {
  const prefix = `lock-${randomUUID().slice(0, 8)}`;
  const agentId = `${prefix}-agent`;
  const sessionId = `${prefix}-sess`;
  const stmts = getStmts();
  stmts.createSession.run(
    sessionId,
    agentId,
    'lock test',
    'claude-code',
    'claude-opus-4-8',
    0,
    0,
    1,
  );
  const activeProcesses = new Map<string, ActiveChatProcess>(
    busy ? [[sessionId, wrapHostChildProcess({ pid: 4242 } as ChildProcess)]] : [],
  );
  const agent = { id: agentId, name: 'Lock agent', engine: 'claude-code' } as Agent;
  const project = {
    id: `${prefix}-proj`,
    name: 'p',
    cwd: '/tmp',
    ahw: '/tmp',
    agents: [],
    workInPlace: true,
  } as unknown as Project;
  const broadcasts: Array<Record<string, unknown>> = [];
  const deps: ChatHandlerDeps = {
    broadcast: (d: Record<string, unknown>) => {
      broadcasts.push(d);
    },
    createCursorChat: undefined,
    findAgent: (id) => (id === agentId ? { project, agent } : null),
    getEnrichedAgent: (id) =>
      id === agentId
        ? ({ ...agent, projectId: project.id, cwd: '/tmp', ahw: '/tmp' } as EnrichedAgent)
        : null,
    activeProcesses,
    autonomousProjects: new Set(),
    getClaudeBin: () => '/bin/true',
    getCursorBin: () => '/bin/true',
    getGeminiBin: () => '/bin/true',
    getCodexBin: () => '/bin/true',
    getGrokBin: () => '/bin/true',
    uploadsDir: '/tmp',
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => '/tmp'),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
  return { ...createChatHandler(deps), agentId, sessionId, stmts, broadcasts, deps };
}

describe('handleChat on a session handed off to the cloud', () => {
  it('refuses the turn and stores no message', async () => {
    const { handleChat, agentId, sessionId, stmts, broadcasts } = setup(false);
    markHandedOff(sessionId);
    const ws = { send: vi.fn(), readyState: 1 };
    await handleChat(ws as never, { type: 'chat', agentId, sessionId, content: 'one more fix' });

    const sent = ws.send.mock.calls.map(([raw]) => JSON.parse(String(raw)));
    expect(sent).toContainEqual({ type: 'error', sessionId, error: CLOUD_HANDOFF_LOCK_MESSAGE });
    expect(stmts.getMessages.all(sessionId) as MessageRow[]).toHaveLength(0);
    expect(broadcasts.some((b) => b.type === 'message')).toBe(false);
  });

  it('refuses the turn while a pushed handoff is unconfirmed', async () => {
    const { handleChat, agentId, sessionId, stmts } = setup(false);
    markHandedOff(sessionId, 'pushed');
    const ws = { send: vi.fn(), readyState: 1 };
    await handleChat(ws as never, { type: 'chat', agentId, sessionId, content: 'edit more' });
    const sent = ws.send.mock.calls.map(([raw]) => JSON.parse(String(raw)));
    expect(sent).toContainEqual({
      type: 'error',
      sessionId,
      error: CLOUD_HANDOFF_PENDING_MESSAGE,
    });
    expect(stmts.getMessages.all(sessionId) as MessageRow[]).toHaveLength(0);
  });

  it('lets a session without a handoff through', async () => {
    const { handleChat, agentId, sessionId, stmts } = setup(true);
    await handleChat(null, { type: 'chat', agentId, sessionId, content: 'keep going' });
    expect(stmts.getQueuedMessages.all(sessionId)).toHaveLength(1);
    // The turn's folder reservation does not outlive handleChat.
    expect(admittedTurnsInFolder('/tmp')).toBe(0);
  });
});
