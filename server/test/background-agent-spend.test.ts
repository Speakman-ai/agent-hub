/**
 * A background agent runs as a one-shot prompt or as a session. Either way the
 * run is in the spend ledger exactly once, and an ordinary project notices
 * nothing. No CLI is started: `spawn` is an in-memory process.
 */
import { randomUUID } from 'crypto';
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createProject, getRequest } from './helpers.js';
import config from '../config.js';
import { getDb } from '../db.js';
import { dispatchBackgroundCustomAgent } from '../heartbeat.js';
import { automaticWorkRefusal } from '../project-autonomy.js';
import { findProject } from '../project-model.js';
import { createSpendRecorder } from '../spend-ledger.js';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), dispatchSession: vi.fn() }));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: (bin: string, args: string[], opts: object) =>
      args?.[0] === '--print' ? mocks.spawn(bin, args, opts) : actual.spawn(bin, args, opts),
  };
});
vi.mock('../background-agent-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../background-agent-session.js')>()),
  dispatchBackgroundAgentSession: mocks.dispatchSession,
}));
vi.mock('../engine-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-resolver.js')>()),
  resolveOneShotEngine: async () => ({ engine: 'claude-code', model: 'claude-haiku-4-5' }),
}));
vi.mock('../worktree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worktree.js')>()),
  getOrCreateProcessWorktree: async (cwd: string) => cwd,
}));

const cwd = mkdtempSync(path.join(tmpdir(), 'bg-spend-'));
const claudeBin = config.claudeBin;
let request: Awaited<ReturnType<typeof getRequest>>;
beforeAll(async () => {
  request = await getRequest();
  config.claudeBin = process.execPath;
}, 60_000);
afterAll(() => {
  config.claudeBin = claudeBin;
  rmSync(cwd, { recursive: true, force: true });
});
beforeEach(() => {
  mocks.spawn.mockReset().mockImplementation(() => {
    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    Object.assign(proc, { stdout, stderr: new PassThrough() });
    setImmediate(() => {
      stdout.write(
        `${JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', total_cost_usd: 0.1 })}\n`,
      );
      setImmediate(() => proc.emit('close', 0));
    });
    return proc;
  });
});

async function projectWithAgent(runAsSession: boolean): Promise<string> {
  const { id } = (await createProject()) as { id: string };
  const project = findProject(id)!;
  project.cwd = cwd;
  project.backgroundAgents = {
    custom: [
      { id: 'nightly', name: 'Nightly', enabled: true, prompt: 'Look around', runAsSession },
    ],
  } as typeof project.backgroundAgents;
  return id;
}

const rows = (projectId: string) =>
  getDb()
    .prepare('SELECT agent_id, cost_usd FROM model_spend_turns WHERE project_id = ?')
    .all(projectId);

it('records a one-shot run once, under the background agent', async () => {
  const id = await projectWithAgent(false);
  expect(await dispatchBackgroundCustomAgent(id, 'nightly')).toEqual({
    status: 'completed',
    ok: true,
  });
  expect(mocks.spawn).toHaveBeenCalledTimes(1);
  expect(rows(id)).toEqual([{ agent_id: 'nightly', cost_usd: 0.1 }]);
});

it('leaves a run that opens a session to that session', async () => {
  const id = await projectWithAgent(true);
  mocks.dispatchSession.mockImplementation(() => {
    // What the chat turn of the opened session writes.
    const sessionId = randomUUID();
    createSpendRecorder(getDb(), {
      turnId: randomUUID(),
      projectId: id,
      sessionId,
      agentId: 'dev',
      engine: 'claude-code',
      model: 'claude-haiku-4-5',
    }).onEvent({
      type: 'result',
      text: 'ok',
      durationMs: null,
      costUsd: 0.1,
      numTurns: 1,
      isError: false,
    });
    return { sessionId, agentId: 'dev', skippedSkills: [] };
  });
  expect(await dispatchBackgroundCustomAgent(id, 'nightly')).toMatchObject({ status: 'session' });
  expect(mocks.spawn).not.toHaveBeenCalled();
  expect(rows(id)).toEqual([{ agent_id: 'dev', cost_usd: 0.1 }]);
});

it('shows an ordinary project nothing of what is recorded for it', async () => {
  const id = await projectWithAgent(false);
  const before = await request.get(`/api/projects/${id}`);
  await dispatchBackgroundCustomAgent(id, 'nightly');
  expect(rows(id)).toHaveLength(1);
  await request.get(`/api/projects/${id}/spend`).expect(404);
  expect((await request.get(`/api/projects/${id}`)).body).toEqual(before.body);
  expect(automaticWorkRefusal(findProject(id)!, 'background_agent', 'nightly')).toBeNull();
});
