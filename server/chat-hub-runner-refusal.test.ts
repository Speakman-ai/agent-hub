import './test/setup.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import {
  setDesktopRunnerSystemPrompt,
  clearDesktopRunnerSystemPrompt,
} from './desktop-runner/turn-context.js';
import type { ActiveChatProcess } from './active-chat-process.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';

function setup() {
  const frames: Array<Record<string, unknown>> = [];
  const deps: ChatHandlerDeps = {
    broadcast: (frame) => frames.push(frame as Record<string, unknown>),
    createCursorChat: undefined,
    findAgent: () => null,
    getEnrichedAgent: () => null,
    activeProcesses: new Map<string, ActiveChatProcess>(),
    autonomousProjects: new Set(),
    getClaudeBin: () => '/none/claude',
    getCursorBin: () => '/none/cursor',
    getGeminiBin: () => '/none/gemini',
    getCodexBin: () => '/none/codex',
    getGrokBin: () => '/none/grok',
    uploadsDir: '/tmp',
    resolveSlashSkill: vi.fn(),
    ensureWorktree: vi.fn(async () => '/tmp'),
    drainQueue: vi.fn(),
    autoCommitAndPR: vi.fn(async () => undefined),
    tryAutonomousDispatch: vi.fn(),
  };
  return { handleChat: createChatHandler(deps).handleChat, frames };
}

const sessionId = `hub-refusal-${randomUUID().slice(0, 8)}`;
afterEach(() => clearDesktopRunnerSystemPrompt(sessionId));

describe('handleChat refusals for a turn the desktop runner runs for the Hub', () => {
  it('broadcasts the refusal with a message id so the runner relays it to the Hub', async () => {
    const t = setup();
    setDesktopRunnerSystemPrompt(sessionId, 'Hub prompt');
    await t.handleChat(null, { type: 'chat', agentId: 'missing-agent', sessionId, content: 'hi' });
    const error = t.frames.find((f) => f.type === 'error');
    expect(error).toMatchObject({ sessionId, error: 'Unknown agent: missing-agent' });
    expect(typeof error?.messageId).toBe('string');
  });

  it('stays quiet for a server-started turn that is not a Hub runner turn', async () => {
    const t = setup();
    await t.handleChat(null, { type: 'chat', agentId: 'missing-agent', sessionId, content: 'hi' });
    expect(t.frames.some((f) => f.type === 'error')).toBe(false);
  });

  it('still answers the sending socket directly', async () => {
    const t = setup();
    const sent: string[] = [];
    await t.handleChat({ send: (d: string) => sent.push(d) } as never, {
      type: 'chat',
      agentId: 'missing-agent',
      sessionId,
      content: 'hi',
    });
    expect(JSON.parse(sent[0]!)).toMatchObject({
      type: 'error',
      error: 'Unknown agent: missing-agent',
    });
    expect(t.frames.some((f) => f.type === 'error')).toBe(false);
  });
});
