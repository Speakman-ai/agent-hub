/**
 * A person cannot write to the QA agent, also not in a session from when they
 * could, and not through a REST route, which starts turns without a socket as the
 * server does. Turns in the hidden sessions the server opened go through.
 */
import './test/setup.js';
import { randomUUID } from 'crypto';
import { expect, it, vi } from 'vitest';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { getStmts } from './db.js';
import { QA_AGENT_CHAT_REFUSAL } from './session-mode.js';
import type { Agent, Project } from './types.js';

const agent = { id: 'p-qa', name: 'QA', engine: 'claude-code', role: 'qa' } as Agent;
const project = { id: 'p', name: 'P', cwd: '/tmp', ahw: '/tmp', agents: [agent] } as Project;

function session(mode: string, hidden: boolean): string {
  const id = randomUUID();
  const s = getStmts();
  s.createSession.run(id, agent.id, 'QA', 'claude-code', 'm', 0, 0, 1);
  s.updateSessionMode.run(mode, id);
  if (hidden) s.markSessionHidden.run(id);
  return id;
}

/** Send one message; `went on` when the turn got past the refusals. */
async function turn(sessionId: string, socket: boolean) {
  const send = vi.fn();
  const persisted = vi.fn();
  const { handleChat } = createChatHandler({
    broadcast: () => {},
    findAgent: () => ({ project, agent }),
    // The first thing a turn does after the refusals.
    getEnrichedAgent: () => {
      throw new Error('went on');
    },
    activeProcesses: new Map(),
    autonomousProjects: new Set(),
  } as unknown as ChatHandlerDeps);
  const outcome = await handleChat((socket ? { send } : null) as never, {
    type: 'chat',
    agentId: agent.id,
    sessionId,
    content: 'Write a plan',
    _onUserMessagePersisted: persisted,
  }).then(
    () => 'refused',
    (e: Error) => e.message,
  );
  return { outcome, sent: send.mock.calls.map(([raw]) => JSON.parse(raw as string)), persisted };
}

it('takes a turn the server starts in a session it opened, and no message from a client there', async () => {
  const id = session('qa', true);
  expect((await turn(id, false)).outcome).toBe('went on');
  const typed = await turn(id, true);
  expect(typed.outcome).toBe('refused');
  expect(typed.sent).toEqual([
    { type: 'error', sessionId: id, error: QA_AGENT_CHAT_REFUSAL.error },
  ]);
});

it.each([
  ['a session where people wrote plans', () => session('qa', false)],
  ['a SideBar', () => session('consult', true)],
  ['a session that does not exist', () => randomUUID()],
])('refuses %s, with or without a socket', async (_name, make) => {
  const id = make();
  for (const socket of [true, false]) {
    const { outcome, persisted } = await turn(id, socket);
    expect(outcome).toBe('refused');
    // Whoever waits for the message to be stored hears that it was not.
    expect(persisted).toHaveBeenCalledWith(false);
  }
  expect(getStmts().getMessages.all(id)).toEqual([]);
});
