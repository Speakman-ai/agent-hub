/**
 * A message the user sends while a turn runs is queued. Stopping that run
 * used to clear the queue and leave the message in the transcript looking
 * sent, so the agent never saw it. The next turn the user starts must carry
 * it, and the transcript must say it was held.
 *
 * Fake CLI is a shell script that records its prompt argument; no real
 * engine CLI is spawned (see server/test/setup.ts).
 */
import './test/setup.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type { ChildProcess } from 'child_process';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import { wrapHostChildProcess, type ActiveChatProcess } from './active-chat-process.js';
import {
  HELD_QUEUED_NOTE_KIND,
  holdQueuedMessagesOnStop,
  peekHeldQueuedMessages,
} from './held-queued-messages.js';
import type { Agent, EnrichedAgent, MessageRow, Project } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

const prefix = `held-q-${randomUUID().slice(0, 8)}`;
const agentId = `${prefix}-agent`;
let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(path.join(tmpdir(), 'held-queued-'));
});
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function makeDeps(activeProcesses: Map<string, ActiveChatProcess>, bin: string): ChatHandlerDeps {
  const agent = { id: agentId, name: 'Held', engine: 'claude-code' } as Agent;
  const project = {
    id: `${prefix}-project`,
    name: 'Held project',
    cwd: tmpRoot,
    ahw: tmpRoot,
    mode: 'dev',
    agents: [],
  } as Project;
  const enriched = {
    id: agentId,
    name: 'Held',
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

const SEP = '\u0000';

function makeFakeCli(): { bin: string; argFile: string } {
  const argFile = path.join(tmpRoot, `${randomUUID()}.args`);
  const bin = path.join(tmpRoot, `${randomUUID()}-fake-cli.sh`);
  writeFileSync(
    bin,
    `#!/bin/sh\nfor a in "$@"; do last="$a"; done\n` +
      `printf '%s\\000' "$last" >> "${argFile}"\ncat >/dev/null 2>&1\nexit 0\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, argFile };
}

function prompts(argFile: string): string[] {
  if (!existsSync(argFile)) return [];
  return readFileSync(argFile, 'utf8').split(SEP).slice(0, -1);
}

async function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function runTurn(sessionId: string, content: string): Promise<string> {
  const { bin, argFile } = makeFakeCli();
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const { handleChat } = createChatHandler(makeDeps(activeProcesses, bin));
  await handleChat(null, { type: 'chat', agentId, sessionId, content });
  await waitFor(() => prompts(argFile).length >= 1);
  await waitFor(() => activeProcesses.size === 0);
  await new Promise((r) => setTimeout(r, 250));
  await waitFor(() => activeProcesses.size === 0);
  const all = prompts(argFile);
  return all[all.length - 1] ?? '';
}

describe('Stop with a message queued mid-turn', () => {
  it('carries the queued message into the next turn and marks it held until then', async () => {
    const stmts = getStmts();
    const sessionId = `${prefix}-sess-${randomUUID().slice(0, 8)}`;
    stmts.createSession.run(sessionId, agentId, 'Held', 'claude-code', 'auto', 1, 0, 1);
    // A resumed engine session: the CLI gets only the new turn's content, not a
    // replay of the transcript, so a held message reaches it only if carried.
    stmts.updateSessionEngineSessionId.run(randomUUID(), sessionId);

    // A turn is running: the mid-turn message goes to the queue.
    const busy = new Map<string, ActiveChatProcess>([
      [sessionId, wrapHostChildProcess({ pid: 4501, kill: () => true } as unknown as ChildProcess)],
    ]);
    const { bin } = makeFakeCli();
    const queuedText = 'kevin makes it clear that he would be completely lost without agent hub';
    await createChatHandler(makeDeps(busy, bin)).handleChat(null, {
      type: 'chat',
      agentId,
      sessionId,
      content: queuedText,
    });
    expect(stmts.getQueuedMessages.all(sessionId)).toHaveLength(1);

    // Stop: the queue is cleared, the message is held and the transcript says so.
    const broadcasts: Array<Record<string, unknown>> = [];
    const held = holdQueuedMessagesOnStop({
      stmts,
      broadcast: (m) => broadcasts.push(m),
      sessionId,
    });
    expect(held).toBe(1);
    expect(stmts.getQueuedMessages.all(sessionId)).toHaveLength(0);
    expect(peekHeldQueuedMessages(sessionId).map((m) => m.content)).toEqual([queuedText]);
    const note = (stmts.getMessages.all(sessionId) as MessageRow[]).find(
      (m) => m.role === 'system' && (m.metadata ?? '').includes(HELD_QUEUED_NOTE_KIND),
    );
    expect(note?.content).toMatch(/sent with your next message/);
    expect(broadcasts.some((b) => b.type === 'queue_updated')).toBe(true);

    // The next message the user sends reaches the CLI together with the held one.
    const next = await runTurn(sessionId, 'are you there?');
    expect(next).toContain(queuedText);
    expect(next).toContain('are you there?');
    expect(next.indexOf(queuedText)).toBeLessThan(next.indexOf('are you there?'));
    expect(peekHeldQueuedMessages(sessionId)).toEqual([]);

    // Delivered once: the turn after that does not repeat it.
    const after = await runTurn(sessionId, 'thanks');
    expect(after).not.toContain(queuedText);
  }, 30_000);

  it('stages a held message attachment for the next turn', async () => {
    const stmts = getStmts();
    const sessionId = `${prefix}-sess-${randomUUID().slice(0, 8)}`;
    stmts.createSession.run(sessionId, agentId, 'Held', 'claude-code', 'auto', 1, 0, 1);
    stmts.updateSessionEngineSessionId.run(randomUUID(), sessionId);
    const filename = `held-${randomUUID().slice(0, 8)}.png`;
    writeFileSync(path.join(tmpRoot, filename), 'png-bytes');

    const busy = new Map<string, ActiveChatProcess>([
      [sessionId, wrapHostChildProcess({ pid: 4502, kill: () => true } as unknown as ChildProcess)],
    ]);
    const { bin } = makeFakeCli();
    await createChatHandler(makeDeps(busy, bin)).handleChat(null, {
      type: 'chat',
      agentId,
      sessionId,
      content: 'what is wrong in this screenshot?',
      images: [{ filename, originalName: 'shot.png', contentType: 'image/png' }],
    } as Parameters<ReturnType<typeof createChatHandler>['handleChat']>[1]);
    holdQueuedMessagesOnStop({ stmts, broadcast: () => {}, sessionId });

    const next = await runTurn(sessionId, 'hello?');
    expect(next).toContain('what is wrong in this screenshot?');
    const staged = path.join(tmpRoot, '.agent-hub-images', filename);
    expect(next).toContain(staged);
    expect(readFileSync(staged, 'utf8')).toBe('png-bytes');
    expect(peekHeldQueuedMessages(sessionId)).toEqual([]);
  }, 30_000);

  it('does nothing when the queue is empty', () => {
    const stmts = getStmts();
    const sessionId = `${prefix}-sess-${randomUUID().slice(0, 8)}`;
    stmts.createSession.run(sessionId, agentId, 'Held', 'claude-code', 'auto', 1, 0, 1);
    expect(holdQueuedMessagesOnStop({ stmts, broadcast: () => {}, sessionId })).toBe(0);
    const notes = (stmts.getMessages.all(sessionId) as MessageRow[]).filter(
      (m) => m.role === 'system',
    );
    expect(notes).toHaveLength(0);
  });
});
