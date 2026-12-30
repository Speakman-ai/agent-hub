import { describe, it, expect, vi } from 'vitest';
import { DesktopRunnerRegistry, type RunnerRegistration } from './registry.js';
import {
  desktopTurnNeverRan,
  desktopTurnNoReplyMessage,
  runDesktopRunnerTurn,
  withAutomation,
  type DesktopTurnArgs,
  type DesktopTurnDeps,
} from './cloud-turn.js';
import {
  parseHubToRunnerFrame,
  RUNNER_FRAME_MAX_CHARS,
  turnRulesFitTransport,
  type DesktopRunnerCapability,
  type HubToRunnerFrame,
  type TurnRulesContext,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { ActiveChatProcess } from '../active-chat-process.js';
import { loadTurnAttachments } from './turn-attachments.js';
import { SESSION_RULES_PLACEHOLDER } from '../rules-resolver.js';
import { buildSessionRules } from '../session-rules.js';
import { mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const target = { kind: 'desktop' as const, machineId: 'mac-1', machineName: 'Alice Mac' };

function setup(opts: { connect?: boolean; capabilities?: DesktopRunnerCapability[] } = {}) {
  const registry = new DesktopRunnerRegistry();
  const sent: HubToRunnerFrame[] = [];
  let reg: RunnerRegistration | null = null;
  if (opts.connect !== false) {
    reg = registry.register(
      {
        userId: 'alice',
        machineId: 'mac-1',
        machineName: 'Alice Mac',
        appVersion: '1',
        folders: [{ remoteProjectId: 'proj', folderName: 'proj' }],
        ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
      },
      { send: (f) => (sent.push(f), true), close: () => {} },
    );
  }
  const messages: unknown[][] = [];
  const sessionEvents: unknown[][] = [];
  const broadcasts: Record<string, unknown>[] = [];
  const activeProcesses = new Map<string, ActiveChatProcess>();
  const deps: DesktopTurnDeps = {
    registry,
    stmts: {
      addMessage: { run: (...a: unknown[]) => messages.push(a) },
      addSessionEvent: { run: (...a: unknown[]) => sessionEvents.push(a) },
      touchSession: { run: () => {} },
      insertActiveTask: { run: vi.fn() },
      deleteActiveTask: { run: vi.fn() },
    },
    broadcast: (e) => broadcasts.push(e as Record<string, unknown>),
    activeProcesses,
    recomputeState: vi.fn(),
    drainQueue: vi.fn(),
    logger: { warn: () => {} },
  };
  const args: DesktopTurnArgs = {
    sessionId: 's1',
    ownerUserId: 'alice',
    target,
    remoteProjectId: 'proj',
    agent: { id: 'proj-dev', name: 'Dev', role: 'dev' },
    engine: 'claude-code',
    model: 'opus',
    message: 'hello plus hub context',
    content: 'hello',
    systemPrompt: 'SYSTEM',
    cliSessionId: null,
  };
  return { registry, sent, reg, messages, sessionEvents, broadcasts, activeProcesses, deps, args };
}

const tick = () => new Promise((r) => setImmediate(r));

describe('runDesktopRunnerTurn attachments', () => {
  const png = Buffer.from('fake-png-bytes');
  const refs = [{ filename: 'a1.png', originalName: 'Screenshot.png', contentType: 'image/png' }];
  const sentTurn = (t: ReturnType<typeof setup>) =>
    t.sent.find((f) => f.type === 'turn') as Extract<HubToRunnerFrame, { type: 'turn' }>;

  it('sends the attached files inline, without yielding between call and send', async () => {
    const t = setup({ capabilities: ['turn-attachments'] });
    const attachments = await loadTurnAttachments(refs, async () => png);
    void runDesktopRunnerTurn(t.deps, { ...t.args, attachments });
    // No tick: the caller's launch gate is the last check before the send,
    // so nothing may await in between.
    const turn = sentTurn(t);
    expect(turn).toBeDefined();
    expect(turn.message).toBe('hello plus hub context');
    expect(parseHubToRunnerFrame(JSON.stringify(turn))).toMatchObject({
      ok: true,
      frame: {
        attachments: [
          {
            filename: 'a1.png',
            originalName: 'Screenshot.png',
            contentType: 'image/png',
            data: png.toString('base64'),
          },
        ],
      },
    });
  });

  it('tells the agent the files did not arrive when the app is too old to take them', async () => {
    const t = setup();
    const attachments = await loadTurnAttachments(refs, async () => png);
    void runDesktopRunnerTurn(t.deps, { ...t.args, attachments });
    const turn = sentTurn(t);
    expect(turn.attachments).toBeUndefined();
    expect(turn.message).toContain('"Screenshot.png"');
    expect(turn.message).toContain('too old to receive attachments');
  });

  it('keeps the frame under the cap with a nearly full payload and many missed files', async () => {
    // Names that grow under JSON escaping, long enough to blow a fixed slack.
    const longName = (i: number) => `${i}"\\\u0001`.padEnd(255, 'x');
    const missedRefs = Array.from({ length: 40 }, (_, i) => ({
      filename: `gone${i}.png`,
      originalName: longName(i),
    }));
    // From what fit the old fixed budget down past the notice reserve.
    const oldRoomBytes = Math.floor((RUNNER_FRAME_MAX_CHARS - 8192 - 600) / 4) * 3;
    for (const step of [0, 1, 2, 4, 8, 16, 32]) {
      const t = setup({ capabilities: ['turn-attachments'] });
      const big = Buffer.alloc(oldRoomBytes - step * 1024);
      const attachments = await loadTurnAttachments(
        [{ filename: 'big.png' }, ...missedRefs],
        async (name) => (name === 'big.png' ? big : null),
      );
      void runDesktopRunnerTurn(t.deps, { ...t.args, attachments });
      const turn = sentTurn(t);
      const raw = JSON.stringify(turn);
      expect(raw.length).toBeLessThanOrEqual(RUNNER_FRAME_MAX_CHARS);
      expect(parseHubToRunnerFrame(raw).ok).toBe(true);
      expect(turn.message).toContain('did not reach this computer');
      expect(turn.message).toContain('more files');
      if (!turn.attachments) expect(turn.message).toContain('"big.png" (too large');
    }
  });

  it('names a file too large for the frame instead of sending a frame the machine refuses', async () => {
    const t = setup({ capabilities: ['turn-attachments'] });
    const huge = Buffer.alloc(RUNNER_FRAME_MAX_CHARS);
    const attachments = await loadTurnAttachments(
      [...refs, { filename: 'big.png', originalName: 'Big.png' }],
      async (name) => (name === 'big.png' ? huge : png),
    );
    void runDesktopRunnerTurn(t.deps, { ...t.args, attachments });
    const turn = sentTurn(t);
    expect(JSON.stringify(turn).length).toBeLessThanOrEqual(RUNNER_FRAME_MAX_CHARS);
    expect(turn.attachments?.map((a) => a.filename)).toEqual(['a1.png']);
    expect(turn.message).toContain('"Big.png" (too large to send to this computer)');
    expect(parseHubToRunnerFrame(JSON.stringify(turn)).ok).toBe(true);
  });
});

describe('runDesktopRunnerTurn', () => {
  it('sends the turn, relays chat events, stores assistant messages and drops local state', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const turn = t.sent.find((f) => f.type === 'turn');
    expect(turn).toMatchObject({
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'proj-dev',
      engine: 'claude-code',
      message: 'hello plus hub context',
      systemPrompt: 'SYSTEM',
    });
    const turnId = (turn as { turnId: string }).turnId;
    expect(t.activeProcesses.has('s1')).toBe(true);
    expect(t.deps.stmts.insertActiveTask.run).toHaveBeenCalled();

    const event = (e: Record<string, unknown>) =>
      t.reg!.handleFrame({ type: 'event', turnId, sessionId: 's1', event: e });
    event({
      type: 'message',
      sessionId: 's1',
      message: { id: 'u-local', role: 'user', content: 'x' },
    });
    event({ type: 'session-updated', sessionId: 's1', session: { id: 's1', name: 'local' } });
    event({ type: 'stream', sessionId: 's1', messageId: 'a1', chunk: 'hi' });
    event({
      type: 'done',
      sessionId: 's1',
      ownerUserId: null,
      message: { id: 'a1', role: 'assistant', content: 'hi there', metadata: { k: 1 } },
    });
    t.reg!.handleFrame({ type: 'turn-done', turnId, sessionId: 's1' });
    // A clean finish is what lets Finalize automation look at the turn.
    expect(await run).toEqual({ status: 'completed' });

    const types = t.broadcasts.map((b) => b.type);
    expect(types).toEqual(['stream', 'done']);
    expect(t.broadcasts[1]).toMatchObject({ ownerUserId: 'alice' });
    expect(t.messages).toHaveLength(1);
    expect(t.messages[0]!.slice(0, 4)).toEqual(['a1', 's1', 'assistant', 'hi there']);
    expect(t.messages[0]![7]).toBe('{"k":1}');
    expect(t.activeProcesses.has('s1')).toBe(false);
    expect(t.deps.stmts.deleteActiveTask.run).toHaveBeenCalledWith('s1');
    expect(t.deps.drainQueue).toHaveBeenCalledWith('s1');
  });

  it("stores the machine's turn events so the Hub can read its forward cards", async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const turnId = (t.sent.find((f) => f.type === 'turn') as { turnId: string }).turnId;
    const forward = {
      type: 'session_forward',
      forwardId: 'fwd-1',
      projectId: 'proj',
      agentId: 'proj-dev',
      name: 'E6',
      summary: 'Fix RECIST',
      prompt: 'Fix RECIST',
      mode: 'merge',
      cardId: 'card-1',
    };
    const relay = (seq: number) =>
      t.reg!.handleFrame({
        type: 'event',
        turnId,
        sessionId: 's1',
        event: { type: 'session-event', sessionId: 's1', messageId: 'a1', seq, event: forward },
      });
    relay(4);
    // A repeated frame is stored once.
    relay(4);
    t.reg!.handleFrame({ type: 'turn-done', turnId, sessionId: 's1' });
    await run;

    expect(t.sessionEvents).toHaveLength(1);
    const [kind, parent, seq, type, payload] = t.sessionEvents[0]!;
    expect([kind, parent, seq, type]).toEqual(['message', 'a1', 4, 'session_forward']);
    expect(JSON.parse(payload as string)).toMatchObject({ cardId: 'card-1' });
    // Clients still get the live event.
    expect(t.broadcasts.some((b) => b.type === 'session-event')).toBe(true);
  });

  it("stores an image read on the machine in the Hub's uploads and serves it from there", async () => {
    const uploadsDir = mkdtempSync(path.join(tmpdir(), 'hub-uploads-'));
    try {
      const t = setup();
      const run = runDesktopRunnerTurn({ ...t.deps, uploadsDir }, t.args);
      await tick();
      const turn = t.sent.find((f) => f.type === 'turn') as {
        turnId: string;
        toolImages?: boolean;
      };
      expect(turn.toolImages).toBe(true);
      expect(parseHubToRunnerFrame(JSON.stringify(turn))).toMatchObject({
        ok: true,
        frame: { toolImages: true },
      });
      const dataBase64 = Buffer.from('fake-png-bytes').toString('base64');
      t.reg!.handleFrame({
        type: 'event',
        turnId: turn.turnId,
        sessionId: 's1',
        event: {
          type: 'session-event',
          sessionId: 's1',
          messageId: 'a1',
          seq: 2,
          event: {
            type: 'tool_result',
            toolUseId: 'tu1',
            output: '',
            isError: false,
            images: [{ mediaType: 'image/png', dataBase64 }],
          },
        },
      });
      t.reg!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: 's1' });
      await run;

      const files = readdirSync(uploadsDir);
      expect(files).toHaveLength(1);
      const served = { mediaType: 'image/png', url: `/uploads/${files[0]}` };
      const stored = JSON.parse(t.sessionEvents[0]![4] as string);
      expect(stored.images).toEqual([served]);
      const live = t.broadcasts.find((b) => b.type === 'session-event') as {
        event: { images: unknown[] };
      };
      expect(live.event.images).toEqual([served]);
    } finally {
      rmSync(uploadsDir, { recursive: true, force: true });
    }
  });

  it("sends the turn's access to an app that applies it", async () => {
    const t = setup({ capabilities: ['turn-access'] });
    const access = { readOnly: false, blockCodeMutationTools: true, blockGitWrites: true };
    const run = runDesktopRunnerTurn(t.deps, { ...t.args, access });
    await tick();
    const turn = t.sent.find((f) => f.type === 'turn') as { turnId: string; access?: unknown };
    expect(turn.access).toEqual(access);
    t.reg!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: 's1' });
    await run;
  });

  it('refuses a restricted turn to an app that would drop the access', async () => {
    const t = setup();
    const access = { readOnly: true, blockCodeMutationTools: false, blockGitWrites: true };
    expect(await runDesktopRunnerTurn(t.deps, { ...t.args, access })).toEqual({
      status: 'failed',
      disconnected: false,
      delivered: false,
    });
    expect(t.sent.some((f) => f.type === 'turn')).toBe(false);
    const error = t.broadcasts.find((b) => b.type === 'error');
    expect(error?.error).toMatch(/^Update the Agent Hub desktop app/);
  });

  it('refuses a turn whose approvals the Hub must decide to an app that cannot ask it', async () => {
    const approvals = { approvals: 'hub' as const, requiresHubApprovals: true };
    const old = setup({ capabilities: ['turn-access'] });
    expect(await runDesktopRunnerTurn(old.deps, { ...old.args, ...approvals })).toMatchObject({
      status: 'failed',
      delivered: false,
    });
    expect(old.sent.some((f) => f.type === 'turn')).toBe(false);
    expect(old.broadcasts.find((b) => b.type === 'error')?.error).toContain(
      'always asks a person before some actions',
    );

    const current = setup({ capabilities: ['hub-approvals'] });
    void runDesktopRunnerTurn(current.deps, { ...current.args, ...approvals });
    await tick();
    expect(current.sent.find((f) => f.type === 'turn')).toMatchObject({ approvals: 'hub' });

    const ordinary = setup();
    void runDesktopRunnerTurn(ordinary.deps, { ...ordinary.args, approvals: 'local' });
    await tick();
    expect(ordinary.sent.some((f) => f.type === 'turn')).toBe(true);
  });

  it('still sends an unrestricted turn to an older app, without access', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const turn = t.sent.find((f) => f.type === 'turn') as { turnId: string };
    expect(turn).not.toHaveProperty('access');
    t.reg!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: 's1' });
    await run;
  });

  it('reports a turn the machine ended with an error as failed', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const { turnId } = t.sent.find((f) => f.type === 'turn') as { turnId: string };
    t.reg!.handleFrame({
      type: 'event',
      turnId,
      sessionId: 's1',
      event: { type: 'error', sessionId: 's1', messageId: 'e1', error: 'API Error' },
    });
    t.reg!.handleFrame({ type: 'turn-done', turnId, sessionId: 's1' });
    expect(await run).toEqual({ status: 'failed', disconnected: false, delivered: true });
  });

  it('says so in the session when the machine ends a turn with no reply or error', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const { turnId } = t.sent.find((f) => f.type === 'turn') as { turnId: string };
    // The local echo of the user message is all the machine sent.
    t.reg!.handleFrame({
      type: 'event',
      turnId,
      sessionId: 's1',
      event: {
        type: 'message',
        sessionId: 's1',
        message: { id: 'u', role: 'user', content: 'hi' },
      },
    });
    t.reg!.handleFrame({ type: 'turn-done', turnId, sessionId: 's1' });
    expect(await run).toEqual({ status: 'completed' });
    expect(t.messages).toHaveLength(1);
    expect(t.messages[0]![2]).toBe('system');
    expect(t.messages[0]![3]).toBe(desktopTurnNoReplyMessage(target));
    expect(t.messages[0]![3]).toMatch(/^Alice Mac ended the turn without a reply/);
    const note = t.broadcasts.find((b) => b.type === 'message');
    expect((note?.message as { role: string }).role).toBe('system');
  });

  it('adds no note when the turn only streamed', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const { turnId } = t.sent.find((f) => f.type === 'turn') as { turnId: string };
    t.reg!.handleFrame({
      type: 'event',
      turnId,
      sessionId: 's1',
      event: { type: 'stream', sessionId: 's1', messageId: 'a1', chunk: 'partial' },
    });
    t.reg!.handleFrame({ type: 'turn-done', turnId, sessionId: 's1' });
    await run;
    expect(t.messages.some((m) => m[2] === 'system')).toBe(false);
  });

  it('still adds the note when the only stream event carried no text', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const { turnId } = t.sent.find((f) => f.type === 'turn') as { turnId: string };
    t.reg!.handleFrame({
      type: 'event',
      turnId,
      sessionId: 's1',
      event: { type: 'stream', sessionId: 's1', messageId: 'a1', chunk: '', content: '' },
    });
    t.reg!.handleFrame({ type: 'turn-done', turnId, sessionId: 's1' });
    expect(await run).toEqual({ status: 'completed' });
    expect(t.messages).toHaveLength(1);
    expect(t.messages[0]![2]).toBe('system');
    expect(t.messages[0]![3]).toBe(desktopTurnNoReplyMessage(target));
  });

  it('still adds the note when the machine sent only an empty assistant message', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const { turnId } = t.sent.find((f) => f.type === 'turn') as { turnId: string };
    t.reg!.handleFrame({
      type: 'event',
      turnId,
      sessionId: 's1',
      event: {
        type: 'done',
        sessionId: 's1',
        message: { id: 'a1', role: 'assistant', content: '' },
      },
    });
    t.reg!.handleFrame({ type: 'turn-done', turnId, sessionId: 's1' });
    expect(await run).toEqual({ status: 'completed' });
    expect(t.messages.map((m) => m[2])).toEqual(['assistant', 'system']);
    expect(t.messages[1]![3]).toBe(desktopTurnNoReplyMessage(target));
  });

  it('maps Stop to the turn cancel', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const turnId = (t.sent.find((f) => f.type === 'turn') as { turnId: string }).turnId;
    t.activeProcesses.get('s1')!.kill('SIGTERM');
    expect(t.sent).toContainEqual({ type: 'cancel', turnId });
    t.reg!.handleFrame({ type: 'turn-done', turnId, sessionId: 's1', cancelled: true });
    await run;
    expect(t.broadcasts).toContainEqual({ type: 'interrupted', sessionId: 's1' });
  });

  it('records a stop made at the machine as a normal cancellation with a note', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, {
      ...t.args,
      automation: { source: 'poller', actingForUserId: 'alice', ref: 'p1' },
    });
    await tick();
    const turnId = (t.sent.find((f) => f.type === 'turn') as { turnId: string }).turnId;
    t.reg!.handleFrame({
      type: 'turn-done',
      turnId,
      sessionId: 's1',
      cancelled: true,
      stoppedOnMachine: true,
    });
    await run;
    expect(t.broadcasts).toContainEqual({ type: 'interrupted', sessionId: 's1' });
    expect(t.messages).toHaveLength(1);
    expect(t.messages[0]!.slice(2, 4)).toEqual([
      'system',
      'Stopped on Alice Mac from the desktop app.',
    ]);
    expect(t.broadcasts.some((b) => b.type === 'error')).toBe(false);
  });

  it("names the session in the turn frame for the machine's indicator", async () => {
    const t = setup();
    t.registry.setSessionNameLookup((id) => (id === 's1' ? 'Fix login' : null));
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const turn = t.sent.find((f) => f.type === 'turn') as { turnId: string; sessionName?: string };
    expect(turn.sessionName).toBe('Fix login');
    t.reg!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: 's1' });
    await run;
  });

  it('leaves an offline message and spawns nothing when the machine is not connected', async () => {
    const t = setup({ connect: false });
    await runDesktopRunnerTurn(t.deps, t.args);
    expect(t.broadcasts).toHaveLength(1);
    expect(t.broadcasts[0]).toMatchObject({ type: 'error', sessionId: 's1' });
    expect(String(t.broadcasts[0]!.error)).toMatch(/^Offline: Alice Mac is not connected/);
    expect(t.messages[0]![3]).toMatch(/Offline: Alice Mac/);
    expect(t.activeProcesses.size).toBe(0);
    expect(t.deps.stmts.insertActiveTask.run).not.toHaveBeenCalled();
  });

  it('hands an undelivered turn to onUndelivered instead of writing an error', async () => {
    const offline = setup({ connect: false });
    const onUndelivered = vi.fn();
    await runDesktopRunnerTurn(offline.deps, { ...offline.args, onUndelivered });
    expect(onUndelivered).toHaveBeenCalledWith({
      code: 'offline',
      reason: 'Alice Mac went offline as the run started.',
    });
    expect(offline.broadcasts).toHaveLength(0);
    expect(offline.messages).toHaveLength(0);

    const old = setup();
    const refused = vi.fn();
    const access = { readOnly: true, blockCodeMutationTools: false, blockGitWrites: true };
    await runDesktopRunnerTurn(old.deps, { ...old.args, access, onUndelivered: refused });
    expect(refused).toHaveBeenCalledWith(expect.objectContaining({ code: 'update_app' }));
    expect(old.sent.some((f) => f.type === 'turn')).toBe(false);
    expect(old.broadcasts).toHaveLength(0);
  });

  it('reports a disconnect during the turn and clears the busy state', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    t.reg!.unregister();
    await run;
    const err = t.broadcasts.find((b) => b.type === 'error');
    expect(String(err?.error)).toMatch(/Alice Mac disconnected/);
    expect(t.activeProcesses.size).toBe(0);
  });

  it('stores a runner error under its message id', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const turnId = (t.sent.find((f) => f.type === 'turn') as { turnId: string }).turnId;
    t.reg!.handleFrame({
      type: 'event',
      turnId,
      sessionId: 's1',
      event: { type: 'error', sessionId: 's1', messageId: 'e1', error: 'CLI not logged in' },
    });
    t.reg!.handleFrame({ type: 'turn-done', turnId, sessionId: 's1' });
    await run;
    expect(t.messages[0]!.slice(0, 4)).toEqual([
      'e1',
      's1',
      'assistant',
      '⚠️ Error: CLI not logged in',
    ]);
  });

  it('marks a refused turn undelivered, so a finished worker gets its slot back', async () => {
    const old = setup();
    const access = { readOnly: true, blockCodeMutationTools: false, blockGitWrites: true };
    const outcome = await runDesktopRunnerTurn(old.deps, {
      ...old.args,
      access,
      onUndelivered: vi.fn(),
    });
    expect(outcome).toEqual({ status: 'failed', disconnected: false, delivered: false });
    expect(desktopTurnNeverRan(outcome)).toBe(true);
  });

  it('marks a turn that failed while running delivered, so its slot stays taken', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const turnId = (t.sent.find((f) => f.type === 'turn') as { turnId: string }).turnId;
    t.reg!.handleFrame({
      type: 'turn-error',
      turnId,
      sessionId: 's1',
      code: 'failed',
      message: 'CLI crashed',
    });
    const outcome = await run;
    expect(outcome).toEqual({ status: 'failed', disconnected: false, delivered: true });
    expect(desktopTurnNeverRan(outcome)).toBe(false);
  });

  it('hands a busy refusal to onMachineBusy and writes no error when the message was kept', async () => {
    const t = setup();
    const onMachineBusy = vi.fn(() => true);
    const run = runDesktopRunnerTurn(t.deps, { ...t.args, onMachineBusy });
    await tick();
    const turnId = (t.sent.find((f) => f.type === 'turn') as { turnId: string }).turnId;
    t.reg!.handleFrame({
      type: 'turn-error',
      turnId,
      sessionId: 's1',
      code: 'busy',
      message: 'A turn is already running for this session on this computer (running for 4 min).',
    });
    const outcome = await run;
    expect(onMachineBusy).toHaveBeenCalledWith(expect.stringContaining('running for 4 min'));
    expect(outcome).toEqual({
      status: 'failed',
      disconnected: false,
      delivered: false,
      requeued: true,
    });
    expect(t.messages).toEqual([]);
    expect(t.broadcasts.some((b) => b.type === 'error')).toBe(false);
    expect(t.activeProcesses.has('s1')).toBe(false);
    expect(t.deps.drainQueue).toHaveBeenCalledWith('s1');
  });

  it('still reports a busy refusal as an error when the caller could not keep the message', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, { ...t.args, onMachineBusy: () => false });
    await tick();
    const turnId = (t.sent.find((f) => f.type === 'turn') as { turnId: string }).turnId;
    t.reg!.handleFrame({
      type: 'turn-error',
      turnId,
      sessionId: 's1',
      code: 'busy',
      message: 'A turn is already running for this session on this computer.',
    });
    await run;
    expect(t.broadcasts.some((b) => b.type === 'error')).toBe(true);
  });

  it("names the machine once when the session's engine cannot start there", async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const turnId = (t.sent.find((f) => f.type === 'turn') as { turnId: string }).turnId;
    t.reg!.handleFrame({
      type: 'turn-error',
      turnId,
      sessionId: 's1',
      code: 'engine_unavailable',
      message: 'Codex could not start on this computer.',
      engineFailure: { engine: 'codex-cli', kind: 'broken_install', ref: 'ab12cd34' },
    });
    await run;
    const errors = t.broadcasts.filter((b) => b.type === 'error');
    expect(errors).toHaveLength(1);
    expect(String(errors[0]!.error)).toContain(
      'Codex could not start on Alice Mac. Its install looks incomplete. Reinstall the Codex CLI on that computer, or switch this session to another engine.',
    );
  });

  it('never gives the slot back for an offline machine', () => {
    expect(desktopTurnNeverRan({ status: 'failed', disconnected: true, delivered: false })).toBe(
      false,
    );
    expect(desktopTurnNeverRan({ status: 'completed' })).toBe(false);
  });

  it('keeps streamed text in the transcript when the runner disconnects before done', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, t.args);
    await tick();
    const turnId = (t.sent.find((f) => f.type === 'turn') as { turnId: string }).turnId;
    const stream = (chunk: string, content: string) =>
      t.reg!.handleFrame({
        type: 'event',
        turnId,
        sessionId: 's1',
        event: { type: 'stream', sessionId: 's1', messageId: 'a1', chunk, content },
      });
    stream('Half ', 'Half ');
    stream('a reply', 'Half a reply');
    t.reg!.unregister();
    await run;
    expect(t.messages[0]!.slice(0, 4)).toEqual(['a1', 's1', 'assistant', 'Half a reply']);
    expect(String(t.messages[1]![3])).toMatch(/Alice Mac disconnected/);
  });
});

describe('automated turns', () => {
  const automation = { source: 'poller' as const, actingForUserId: 'alice', ref: 'p1' };

  it('sends what started the turn and stores it on the replies', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, { ...t.args, automation });
    await tick();
    const turn = t.sent.find((f) => f.type === 'turn') as { turnId: string; automation?: unknown };
    expect(turn.automation).toEqual(automation);
    t.reg!.handleFrame({
      type: 'event',
      turnId: turn.turnId,
      sessionId: 's1',
      event: {
        type: 'done',
        sessionId: 's1',
        message: { id: 'a1', role: 'assistant', content: 'checked', metadata: { tools: 1 } },
      },
    });
    t.reg!.handleFrame({ type: 'turn-done', turnId: turn.turnId, sessionId: 's1' });
    await run;
    const stored = t.messages.find((m) => m[0] === 'a1')!;
    expect(JSON.parse(stored[7] as string)).toEqual({
      tools: 1,
      desktopTurnSource: { kind: 'poller', actingForUserId: 'alice', ref: 'p1' },
    });
  });

  it('reports the machine refusing an automated turn', async () => {
    const t = setup();
    const run = runDesktopRunnerTurn(t.deps, { ...t.args, automation });
    await tick();
    const turn = t.sent.find((f) => f.type === 'turn') as { turnId: string };
    t.reg!.handleFrame({
      type: 'turn-error',
      turnId: turn.turnId,
      sessionId: 's1',
      code: 'automation_disabled',
      message: 'Automated turns are turned off in the desktop app on Alice Mac.',
    });
    await run;
    expect(t.broadcasts).toContainEqual(
      expect.objectContaining({
        type: 'error',
        error: 'Automated turns are turned off in the desktop app on Alice Mac.',
      }),
    );
  });

  it('leaves metadata alone for a typed turn', () => {
    expect(withAutomation('{"a":1}', null)).toBe('{"a":1}');
    expect(withAutomation(null, null)).toBeNull();
  });
});

describe('runDesktopRunnerTurn skill paths', () => {
  const prompt = [
    '## Loaded Skill: demo',
    'Source: default',
    '',
    'body',
    '',
    '### References',
    '- references/a.md — 1 bytes — `/hub/default-skills/demo/references/a.md`',
  ].join('\n');

  async function sentPrompt(capabilities: string[] | null) {
    const t = setup({ connect: false });
    t.reg = t.registry.register(
      {
        userId: 'alice',
        machineId: 'mac-1',
        machineName: 'Alice Mac',
        appVersion: '1',
        folders: [{ remoteProjectId: 'proj', folderName: 'proj' }],
        ...(capabilities ? { capabilities: capabilities as never } : {}),
      },
      { send: (f) => (t.sent.push(f), true), close: () => {} },
    );
    void runDesktopRunnerTurn(t.deps, {
      ...t.args,
      systemPrompt: prompt,
      skillRoots: { defaultSkillsDir: '/hub/default-skills', repoDir: null },
    });
    await tick();
    return t.sent.find((f) => f.type === 'turn') as { systemPrompt: string };
  }

  it('sends placeholder skill roots to a machine that resolves them', async () => {
    const turn = await sentPrompt(['skill-paths']);
    expect(turn.systemPrompt).toContain('`{{agent-hub-skill-root:default}}/demo/references/a.md`');
    expect(turn.systemPrompt).not.toContain('/hub/default-skills');
  });

  it('sends the prompt unchanged to an app without the capability', async () => {
    const turn = await sentPrompt(null);
    expect(turn.systemPrompt).toBe(prompt);
  });
});

describe('runDesktopRunnerTurn session rules', () => {
  const personal = {
    name: 'personal:terse',
    source: 'personal' as const,
    path: '',
    description: 'Keep it short',
    globs: [],
    alwaysApply: false,
    mode: 'agent' as const,
    bytes: 5,
    parseError: null,
    body: 'TERSE',
  };
  const rules = {
    context: { personalRules: [personal], cardDescription: 'Touch server/chat.ts' },
    hubRulesPrompt: '\n\n## Project rules\nHUB-CHECKOUT-RULE',
  };

  async function sentTurn(
    capabilities: string[] | null,
    turnRules: { context: TurnRulesContext; hubRulesPrompt: string } = rules,
  ) {
    const t = setup({ connect: false });
    t.reg = t.registry.register(
      {
        userId: 'alice',
        machineId: 'mac-1',
        machineName: 'Alice Mac',
        appVersion: '1',
        folders: [{ remoteProjectId: 'proj', folderName: 'proj' }],
        ...(capabilities ? { capabilities: capabilities as never } : {}),
      },
      { send: (f) => (t.sent.push(f), true), close: () => {} },
    );
    void runDesktopRunnerTurn(t.deps, {
      ...t.args,
      systemPrompt: `# Agent${SESSION_RULES_PLACEHOLDER}\n\n## Tail`,
      rules: turnRules,
    });
    await tick();
    return t.sent.find((f) => f.type === 'turn') as {
      systemPrompt: string;
      rules?: unknown;
    };
  }

  it('leaves the rules to a machine that resolves them, with the Hub-only inputs', async () => {
    const turn = await sentTurn(['session-rules']);
    expect(turn.systemPrompt).toContain(SESSION_RULES_PLACEHOLDER);
    expect(turn.systemPrompt).not.toContain('HUB-CHECKOUT-RULE');
    expect(turn.rules).toEqual(rules.context);
  });

  it("fills in the Hub checkout's rules for an older app", async () => {
    const turn = await sentTurn(null);
    expect(turn.systemPrompt).not.toContain(SESSION_RULES_PLACEHOLDER);
    expect(turn.systemPrompt).toContain('HUB-CHECKOUT-RULE');
    expect(turn.rules).toBeUndefined();
  });

  const many = (count: number, bodyBytes: number) => ({
    context: {
      personalRules: Array.from({ length: count }, (_, i) => ({
        ...personal,
        name: `personal:r${i}`,
        body: 'x'.repeat(bodyBytes),
        bytes: bodyBytes,
      })),
      cardDescription: null,
    },
    hubRulesPrompt: '\n\n## Personal rules\nHUB-RESOLVED-ALL',
  });

  it('sends hundreds of small personal rules in a frame the runner accepts', async () => {
    const turn = await sentTurn(['session-rules'], many(500, 10));
    expect((turn.rules as TurnRulesContext).personalRules).toHaveLength(500);
    const parsed = parseHubToRunnerFrame(JSON.stringify(turn));
    expect(parsed.ok).toBe(true);
  });

  it('falls back to Hub-resolved rules when they exceed the turn budget, so the turn still runs', async () => {
    const big = many(40, 32 * 1024);
    expect(turnRulesFitTransport(big.context)).toBe(false);
    const turn = await sentTurn(['session-rules'], big);
    expect(turn.rules).toBeUndefined();
    expect(turn.systemPrompt).not.toContain(SESSION_RULES_PLACEHOLDER);
    expect(turn.systemPrompt).toContain('HUB-RESOLVED-ALL');
    expect(parseHubToRunnerFrame(JSON.stringify(turn)).ok).toBe(true);
  });

  it('falls back when the card description is over its limit', async () => {
    const turn = await sentTurn(['session-rules'], {
      context: { personalRules: [], cardDescription: 'd'.repeat(70 * 1024) },
      hubRulesPrompt: '',
    });
    expect(turn.rules).toBeUndefined();
    expect(parseHubToRunnerFrame(JSON.stringify(turn)).ok).toBe(true);
  });

  it("keeps an indexed personal rule's body reachable when the Hub fills the rules", async () => {
    const checkout = mkdtempSync(path.join(tmpdir(), 'cloud-turn-rules-'));
    try {
      const indexed = { ...personal, body: 'INDEXED-PERSONAL-BODY' };
      const hub = await buildSessionRules({
        projectId: 'proj',
        engine: 'codex-cli',
        checkoutRoot: checkout,
        isWorktree: false,
        baseBranch: null,
        ownerUserId: null,
        userMessage: '',
        cardDescription: null,
        personalRules: [indexed],
      });
      // The normal prompt only indexes it; the machine would load it on demand.
      expect(hub.prompt).not.toContain('INDEXED-PERSONAL-BODY');
      const oversized = {
        context: {
          personalRules: [indexed, ...many(40, 32 * 1024).context.personalRules],
          cardDescription: null,
        },
        hubRulesPrompt: hub.selfContainedPrompt,
      };
      for (const caps of [['session-rules'], null]) {
        const turn = await sentTurn(caps, oversized);
        expect(turn.rules).toBeUndefined();
        expect(turn.systemPrompt).toContain('INDEXED-PERSONAL-BODY');
      }
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });
});
