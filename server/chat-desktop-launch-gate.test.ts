/**
 * Desktop-run turns: a mode switch during turn preparation keeps the turn from
 * reaching the machine, and a mode switch during a running machine turn tells
 * the machine why it was stopped. Preparation is paused inside the wiki-RAG
 * step, which the desktop branch awaits before it dispatches.
 */
import './test/setup.js';
import { beforeAll, describe, it, expect, vi, afterEach } from 'vitest';
import { randomUUID } from 'crypto';
import { getStmts } from './db.js';
import createChatHandler, { type ChatHandlerDeps } from './chat.js';
import type { ActiveChatProcess } from './active-chat-process.js';
import { setSessionOwner } from './session-ownership.js';
import { desktopRunnerRegistry, type RunnerRegistration } from './desktop-runner/registry.js';
import type {
  DesktopRunnerCapability,
  HubToRunnerFrame,
} from '../shared/utils/desktopRunnerProtocol.js';
import type { Agent, EnrichedAgent, MessageRow, Project } from './types.js';
import { cancelSessionChatRun } from './session-chat-cancel.js';
import { getRequest } from './test/helpers.js';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const duringPrep = vi.hoisted(() => ({ hook: null as null | (() => void) }));

vi.mock('./wiki-rag.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./wiki-rag.js')>();
  return {
    ...actual,
    runWikiHybridRagForUserTurn: async (
      ...a: Parameters<typeof actual.runWikiHybridRagForUserTurn>
    ) => {
      duringPrep.hook?.();
      return actual.runWikiHybridRagForUserTurn(...a);
    },
  };
});

const uploadRead = vi.hoisted(() => ({
  pending: null as null | { called: () => void; release: Promise<string> },
}));

vi.mock('./chat-image-staging.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./chat-image-staging.js')>();
  return {
    ...actual,
    ensureLocalUpload: async (...a: Parameters<typeof actual.ensureLocalUpload>) => {
      if (!uploadRead.pending) return actual.ensureLocalUpload(...a);
      uploadRead.pending.called();
      return uploadRead.pending.release;
    },
  };
});

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

let registration: RunnerRegistration | null = null;
afterEach(() => {
  registration?.unregister();
  registration = null;
  duringPrep.hook = null;
  uploadRead.pending = null;
});

function setup(capabilities: DesktopRunnerCapability[] = ['turn-access']) {
  const prefix = `dlg-${randomUUID().slice(0, 8)}`;
  const agentId = `${prefix}-agent`;
  const sessionId = `${prefix}-sess`;
  const projectId = `${prefix}-proj`;
  const stmts = getStmts();
  stmts.createSession.run(sessionId, agentId, 'desktop', 'claude-code', 'opus', 0, 0, 1);
  stmts.setSessionDesktopRunner.run('mac-1', 'Alice Mac', sessionId);
  setSessionOwner(sessionId, 'alice');
  const sent: HubToRunnerFrame[] = [];
  registration = desktopRunnerRegistry.register(
    {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders: [{ remoteProjectId: projectId, folderName: 'proj' }],
      capabilities,
    },
    { send: (f) => (sent.push(f), true), close: () => {} },
  );
  const agent = { id: agentId, name: 'Dev', engine: 'claude-code', role: 'dev' } as Agent;
  const project = {
    id: projectId,
    name: 'p',
    cwd: '/tmp',
    ahw: '/tmp',
    agents: [],
  } as unknown as Project;
  const broadcasts: Array<Record<string, unknown>> = [];
  const activeProcesses = new Map<string, ActiveChatProcess>();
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
  const ws = { send: vi.fn(), readyState: 1, _authUserId: 'alice', _clientMachineId: 'mac-1' };
  return {
    ...createChatHandler(deps),
    agentId,
    projectId,
    sessionId,
    stmts,
    sent,
    broadcasts,
    activeProcesses,
    ws,
  };
}

/** What a current desktop app sends once it has dropped its conversation id. */
function ackReset(turnId: string, sessionId: string) {
  registration!.handleFrame({
    type: 'event',
    turnId,
    sessionId,
    event: { type: 'conversation_reset', sessionId },
  });
}

beforeAll(async () => {
  await getRequest();
}, 60_000);

describe('desktop-run turns and mode changes', () => {
  it('does not dispatch to the machine when the mode is switched while the turn prepares', async () => {
    const t = setup();
    duringPrep.hook = () => {
      t.stmts.updateSessionMode.run('consult', t.sessionId);
      cancelSessionChatRun({
        sessionId: t.sessionId,
        activeProcesses: t.activeProcesses,
        reason: 'mode_change',
      });
    };

    await t.handleChat(t.ws as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'build it',
    });

    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
    expect(t.broadcasts.some((b) => b.type === 'interrupted')).toBe(true);
    const lines = (t.stmts.getMessages.all(t.sessionId) as MessageRow[]).filter(
      (m) => m.role === 'system' && m.content.includes('session mode changed'),
    );
    expect(lines).toHaveLength(1);
  }, 20_000);

  it('does not dispatch when Stop lands while an attachment is still being read', async () => {
    const t = setup(['turn-access', 'turn-attachments']);
    const dir = mkdtempSync(path.join(tmpdir(), 'dlg-upload-'));
    const file = path.join(dir, 'a1.png');
    writeFileSync(file, 'fake-png-bytes');
    let release!: (p: string) => void;
    let markCalled!: () => void;
    const called = new Promise<void>((r) => (markCalled = r));
    uploadRead.pending = {
      called: markCalled,
      release: new Promise<string>((r) => (release = r)),
    };
    try {
      const run = t.handleChat(t.ws as never, {
        type: 'chat',
        agentId: t.agentId,
        sessionId: t.sessionId,
        content: 'look at this',
        images: [
          {
            id: 'a1',
            filename: 'a1.png',
            originalName: 'Shot.png',
            contentType: 'image/png',
            url: '/uploads/a1.png',
          },
        ],
      });
      await called;
      cancelSessionChatRun({ sessionId: t.sessionId, activeProcesses: t.activeProcesses });
      release(file);
      await run;
      expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
      expect(t.broadcasts.some((b) => b.type === 'interrupted')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('tells the machine to start a new conversation on the first turn after a switch', async () => {
    const t = setup(['turn-access', 'turn-mode']);
    t.stmts.updateSessionEngineSessionId.run('thread-1', t.sessionId);
    t.stmts.updateSessionMode.run('consult', t.sessionId);
    const turnFrames = () =>
      t.sent.filter((f) => f.type === 'turn') as Array<Extract<HubToRunnerFrame, { type: 'turn' }>>;
    const runTurn = async (content: string, cancelled = false) => {
      const count = turnFrames().length;
      const run = t.handleChat(t.ws as never, {
        type: 'chat',
        agentId: t.agentId,
        sessionId: t.sessionId,
        content,
      });
      await vi.waitFor(() => expect(turnFrames()).toHaveLength(count + 1), { timeout: 10_000 });
      const frame = turnFrames()[count]!;
      if (frame.newConversation) ackReset(frame.turnId, t.sessionId);
      registration!.handleFrame({
        type: 'turn-done',
        turnId: frame.turnId,
        sessionId: t.sessionId,
        ...(cancelled ? { cancelled: true } : {}),
      });
      await run;
      return frame;
    };

    // Stopped on the machine after it confirmed dropping its conversation id,
    // so the reset is done.
    const first = await runTurn('next step', true);
    expect(first.newConversation).toBe(true);
    expect(first.cliSessionId ?? null).toBeNull();
    expect(first.sessionMode).toBe('consult');
    expect(first.systemPrompt).toContain('This turn runs in **Consult** mode');
    const row = t.stmts.getSession.get(t.sessionId) as { conversation_reset_pending: number };
    expect(row.conversation_reset_pending).toBe(0);

    const second = await runTurn('and then');
    expect(second.newConversation).toBeUndefined();
  }, 30_000);

  it('keeps a reset requested while a desktop turn runs', async () => {
    const t = setup(['turn-access', 'turn-mode']);
    t.stmts.updateSessionEngineSessionId.run('thread-1', t.sessionId);
    t.stmts.updateSessionMode.run('consult', t.sessionId);
    const turnFrames = () =>
      t.sent.filter((f) => f.type === 'turn') as Array<Extract<HubToRunnerFrame, { type: 'turn' }>>;

    const first = t.handleChat(t.ws as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'consult this',
    });
    await vi.waitFor(() => expect(turnFrames()).toHaveLength(1), { timeout: 10_000 });
    expect(turnFrames()[0]!.newConversation).toBe(true);
    ackReset(turnFrames()[0]!.turnId, t.sessionId);
    // Back to Build while the Consult turn runs; the machine stops it.
    t.stmts.updateSessionMode.run('chat', t.sessionId);
    registration!.handleFrame({
      type: 'turn-done',
      turnId: turnFrames()[0]!.turnId,
      sessionId: t.sessionId,
      cancelled: true,
    });
    await first;

    const second = t.handleChat(t.ws as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'build it',
    });
    await vi.waitFor(() => expect(turnFrames()).toHaveLength(2), { timeout: 10_000 });
    expect(turnFrames()[1]!.newConversation).toBe(true);
    expect(turnFrames()[1]!.sessionMode).toBe('chat');
    ackReset(turnFrames()[1]!.turnId, t.sessionId);
    registration!.handleFrame({
      type: 'turn-done',
      turnId: turnFrames()[1]!.turnId,
      sessionId: t.sessionId,
    });
    await second;
    const row = t.stmts.getSession.get(t.sessionId) as { conversation_reset_pending: number };
    expect(row.conversation_reset_pending).toBe(0);
  }, 30_000);

  it('keeps the reset due when the machine refuses the turn before applying it', async () => {
    const t = setup(['turn-access', 'turn-mode']);
    t.stmts.updateSessionEngineSessionId.run('thread-1', t.sessionId);
    t.stmts.updateSessionMode.run('consult', t.sessionId);
    const run = t.handleChat(t.ws as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'next step',
    });
    await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    // Busy on the machine: refused before it dropped its conversation id.
    registration!.handleFrame({
      type: 'turn-error',
      turnId: turn.turnId,
      sessionId: t.sessionId,
      code: 'busy',
      message: 'A turn is already running for this session on this computer.',
    });
    await run;
    const row = t.stmts.getSession.get(t.sessionId) as { conversation_reset_pending: number };
    expect(row.conversation_reset_pending).toBe(1);
  }, 20_000);

  it('refuses an older app while a mode switch is waiting to reset its conversation', async () => {
    const t = setup(['turn-access']);
    t.stmts.updateSessionEngineSessionId.run('thread-1', t.sessionId);
    t.stmts.updateSessionMode.run('skill-builder', t.sessionId);
    await t.handleChat(t.ws as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'next step',
    });
    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
    const errors = t.broadcasts.filter((b) => b.type === 'error');
    expect(String(errors.at(-1)?.error)).toMatch(/to switch modes/);
    // Still due: the reset reaches the machine once the app is updated.
    const row = t.stmts.getSession.get(t.sessionId) as { conversation_reset_pending: number };
    expect(row.conversation_reset_pending).toBe(1);
  }, 20_000);

  it('refuses an older app that reconnects after a switch made while it was offline', async () => {
    const t = setup(['turn-access']);
    t.stmts.updateSessionEngineSessionId.run('thread-1', t.sessionId);
    const runnerInfo = {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders: [{ remoteProjectId: t.projectId, folderName: 'proj' }],
      capabilities: ['turn-access'] as DesktopRunnerCapability[],
    };
    // Offline: the route has no app to check, so it takes the switch.
    registration!.unregister();
    registration = null;
    const request = await getRequest();
    await request.put(`/api/sessions/${t.sessionId}/mode`).send({ mode: 'consult' }).expect(200);

    registration = desktopRunnerRegistry.register(runnerInfo, {
      send: (f) => (t.sent.push(f), true),
      close: () => {},
    });
    await t.handleChat(t.ws as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'next step',
    });
    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
    const errors = t.broadcasts.filter((b) => b.type === 'error');
    expect(String(errors.at(-1)?.error)).toMatch(/to switch modes/);
  }, 20_000);

  it('runs an older app as before when the mode has not changed', async () => {
    const t = setup(['turn-access']);
    t.stmts.updateSessionEngineSessionId.run('thread-1', t.sessionId);
    const run = t.handleChat(t.ws as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'next step',
    });
    await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    expect(turn.cliSessionId).toBe('thread-1');
    expect(turn.newConversation).toBeUndefined();
    registration!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: t.sessionId });
    await run;
  }, 20_000);

  it('sends the mode on the frame, untagged, to an app that tags it itself', async () => {
    const t = setup(['turn-access', 'turn-mode']);
    t.stmts.updateSessionMode.run('consult', t.sessionId);
    t.stmts.updateSessionFinalizeAutomation.run('push', t.sessionId);
    const run = t.handleChat(t.ws as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'next step',
    });
    await vi.waitFor(() => expect(t.sent.some((f) => f.type === 'turn')).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    expect(turn.sessionMode).toBe('consult');
    expect(turn.finalizeAutomation).toBe('push');
    expect(turn.message).not.toContain('this turn runs in');
    registration!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: t.sessionId });
    await run;
  }, 20_000);

  it('tells the machine a running turn was stopped by a mode change', async () => {
    const t = setup();
    const run = t.handleChat(t.ws as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'long job',
    });
    await vi.waitFor(() => expect(t.activeProcesses.has(t.sessionId)).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;

    cancelSessionChatRun({
      sessionId: t.sessionId,
      activeProcesses: t.activeProcesses,
      reason: 'mode_change',
      scheduleEscalation: () => {},
    });
    expect(t.sent).toContainEqual({ type: 'cancel', turnId: turn.turnId, reason: 'mode_change' });

    registration!.handleFrame({
      type: 'turn-done',
      turnId: turn.turnId,
      sessionId: t.sessionId,
      cancelled: true,
    });
    await run;
    // The machine's own cancel wrote the line, so the Hub adds none.
    expect(modeLines(t)).toHaveLength(0);
  }, 20_000);

  it('writes the mode-change line when the machine stopped the turn before its chat ran', async () => {
    const t = setup();
    const run = t.handleChat(t.ws as never, {
      type: 'chat',
      agentId: t.agentId,
      sessionId: t.sessionId,
      content: 'long job',
    });
    await vi.waitFor(() => expect(t.activeProcesses.has(t.sessionId)).toBe(true), {
      timeout: 10_000,
    });
    const turn = t.sent.find((f) => f.type === 'turn') as Extract<
      HubToRunnerFrame,
      { type: 'turn' }
    >;
    cancelSessionChatRun({
      sessionId: t.sessionId,
      activeProcesses: t.activeProcesses,
      reason: 'mode_change',
      scheduleEscalation: () => {},
    });
    registration!.handleFrame({
      type: 'turn-done',
      turnId: turn.turnId,
      sessionId: t.sessionId,
      cancelled: true,
      unexplainedCancel: 'mode_change',
    });
    await run;
    expect(modeLines(t)).toHaveLength(1);
  }, 20_000);
});

function modeLines(t: ReturnType<typeof setup>): MessageRow[] {
  return (t.stmts.getMessages.all(t.sessionId) as MessageRow[]).filter(
    (m) => m.role === 'system' && m.content.includes('session mode changed'),
  );
}
