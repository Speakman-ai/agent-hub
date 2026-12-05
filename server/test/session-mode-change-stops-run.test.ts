/**
 * Switching a session's mode stops the run in progress: the CLI gets SIGTERM
 * with a `mode_change` reason and queued messages are dropped, so no turn keeps
 * running under the old mode's rules. Re-sending the same mode is a no-op.
 */
import './setup.js';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type TestAgent from 'supertest/lib/agent.js';
import { getRequest, createAgent, createSession } from './helpers.js';
import { getStmts } from '../db.js';
import { activeProcesses } from '../index.js';
import { consumeSessionTermination } from '../process-termination.js';

let request: TestAgent;
let agentId: string;

beforeAll(async () => {
  request = await getRequest();
  const agent = await createAgent({
    id: 'mode-change-stop-agent',
    name: 'Mode Change Stop Agent',
    engine: 'claude-code',
  });
  agentId = agent.id as string;
});

const fakeProcs: string[] = [];
afterEach(() => {
  for (const id of fakeProcs.splice(0)) {
    activeProcesses.delete(id);
    consumeSessionTermination(id);
  }
});

async function busySession(name: string) {
  const sessionId = (await createSession({ agentId, name })).id as string;
  const proc = { kind: 'host' as const, kill: vi.fn() };
  activeProcesses.set(sessionId, proc);
  fakeProcs.push(sessionId);
  getStmts().enqueueMessage.run(randomUUID(), sessionId, agentId, 'queued', null, 0, 0);
  return { sessionId, proc };
}

function queued(sessionId: string): unknown {
  return getStmts().getNextQueuedMessage.get(sessionId);
}

describe('mode change stops the running turn', () => {
  it('PUT /mode to a different mode sends SIGTERM and clears the queue', async () => {
    const { sessionId, proc } = await busySession('mode-put');
    await request.put(`/api/sessions/${sessionId}/mode`).send({ mode: 'consult' }).expect(200);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(consumeSessionTermination(sessionId)).toBe('mode_change');
    expect(queued(sessionId)).toBeUndefined();
  });

  it('PATCH with a new session_mode stops the run', async () => {
    const { sessionId, proc } = await busySession('mode-patch');
    await request.patch(`/api/sessions/${sessionId}`).send({ session_mode: 'consult' }).expect(200);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(consumeSessionTermination(sessionId)).toBe('mode_change');
  });

  it('PUT /ask-mode stops the run', async () => {
    const { sessionId, proc } = await busySession('mode-ask');
    await request.put(`/api/sessions/${sessionId}/ask-mode`).send({ enabled: true }).expect(200);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(consumeSessionTermination(sessionId)).toBe('mode_change');
  });

  it('leaves the run alone when the mode does not change', async () => {
    const { sessionId, proc } = await busySession('mode-same');
    await request.put(`/api/sessions/${sessionId}/mode`).send({ mode: 'chat' }).expect(200);
    await request.patch(`/api/sessions/${sessionId}`).send({ name: 'renamed' }).expect(200);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(queued(sessionId)).toBeDefined();
  });
});
