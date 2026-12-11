import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearHandoffAlias, setHandoffAlias } from './handoff-aliases.js';
import {
  clearDesktopRunnerSystemPrompt,
  desktopRunnerSystemPromptFor,
  desktopRunnerTurnAccessFor,
  setDesktopRunnerSystemPrompt,
} from './turn-context.js';
import { MovedBranchMissingError } from './local-worktree.js';
import { memoryAdoptedBranchStore } from './adopted-branches.js';
import {
  createLocalRunnerHost,
  DESKTOP_RUNNER_IPC_IN,
  attachLocalRunnerHostIpc,
  type HostOutboundMessage,
  type HostSessionRow,
  type LocalRunnerHostDeps,
} from './local-host.js';
import {
  DESKTOP_RUNNER_IPC_HUB_CLOSED,
  DESKTOP_RUNNER_IPC_PUSH,
  DESKTOP_RUNNER_IPC_FETCH,
  type HubTurnFrame,
  RUNNER_FRAME_MAX_CHARS,
  parseRunnerToHubFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';

const HUB = 'https://hub.example.com';
const OTHER_HUB = 'https://other.example.com';

function makeDeps(overrides: Partial<LocalRunnerHostDeps> = {}) {
  const sessions = new Map<string, HostSessionRow>();
  const taps = new Set<(d: Record<string, unknown>) => void>();
  const sent: HostOutboundMessage[] = [];
  let busy = false;
  const prompts = new Map<string, string>();
  const deps: LocalRunnerHostDeps = {
    getProjects: () => [
      {
        id: 'local-proj',
        agents: [
          { id: 'local-proj-dev', role: 'dev', engine: 'claude-code' },
          { id: 'local-proj-qa', role: 'qa' },
        ],
        remoteLink: { hubId: 'hub-1', hubUrl: `${HUB}/`, projectId: 'cloud-proj' },
      },
      {
        id: 'other-proj',
        agents: [{ id: 'other-proj-dev', role: 'dev' }],
        remoteLink: { hubId: 'hub-2', hubUrl: OTHER_HUB, projectId: 'other-cloud' },
      },
      { id: 'unlinked', agents: [{ id: 'unlinked-dev' }] },
    ],
    getSession: (id) => sessions.get(id),
    createSession: ({ id, agentId, engine, model }) => {
      sessions.set(id, { id, agent_id: agentId, engine, model });
    },
    setSessionEngine: (id, engine, model) => {
      const row = sessions.get(id)!;
      sessions.set(id, { ...row, engine, model });
    },
    setEngineSessionId: (id, cli) => {
      const row = sessions.get(id)!;
      sessions.set(id, { ...row, engine_session_id: cli });
    },
    isKnownEngine: (e) => e === 'claude-code' || e === 'codex',
    defaultModel: (e) => `${e}-default`,
    handleChat: vi.fn(async (msg) => {
      busy = true;
      for (const tap of taps)
        tap({ type: 'stream', sessionId: msg.sessionId, agentId: msg.agentId, chunk: 'hi' });
      for (const tap of taps) tap({ type: 'stream', sessionId: 'someone-else', chunk: 'no' });
      busy = false;
    }),
    handleCancel: vi.fn(),
    isSessionBusy: () => busy,
    addBroadcastTap: (tap) => {
      taps.add(tap);
      return () => taps.delete(tap);
    },
    setSystemPrompt: (id, p, access) => {
      prompts.set(id, p);
      setDesktopRunnerSystemPrompt(id, p, access);
    },
    clearSystemPrompt: clearDesktopRunnerSystemPrompt,
    ptyHost: {
      attach: vi.fn(),
      get: vi.fn(),
    },
    send: (msg) => sent.push(msg as HostOutboundMessage),
    idlePollMs: 1,
    idleChecks: 2,
    logger: { warn: () => {} },
    ...overrides,
  };
  return { deps, sessions, sent, prompts, taps, setBusy: (b: boolean) => (busy = b) };
}

function turn(overrides: Partial<HubTurnFrame> = {}): HubTurnFrame {
  return {
    type: 'turn',
    turnId: 't1',
    sessionId: 'cloud-s1',
    remoteProjectId: 'cloud-proj',
    agentId: 'cloud-proj-dev',
    agentRole: 'dev',
    engine: 'claude-code',
    model: 'opus',
    message: 'fix the bug',
    systemPrompt: 'HUB PROMPT',
    ...overrides,
  };
}

function inbound(frame: unknown, hubUrl = HUB, hubId: string | null = 'hub-1') {
  return { type: DESKTOP_RUNNER_IPC_IN, hubUrl, hubId, frame };
}

async function settle(sent: HostOutboundMessage[], turnId = 't1') {
  await vi.waitFor(() =>
    expect(
      sent.some(
        (m) =>
          (m.frame.type === 'turn-done' || m.frame.type === 'turn-error') &&
          'turnId' in m.frame &&
          m.frame.turnId === turnId,
      ),
    ).toBe(true),
  );
}

describe('local desktop runner host', () => {
  it("holds the turn's access for its spawns and drops it when the turn ends", async () => {
    const t = makeDeps();
    const access = { readOnly: true, blockCodeMutationTools: false, blockGitWrites: true };
    const seen: unknown[] = [];
    t.deps.handleChat = vi.fn(async (msg) => {
      seen.push(desktopRunnerTurnAccessFor(msg.sessionId));
    });
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(turn({ access })));
    await settle(t.sent);
    expect(seen).toEqual([access]);
    expect(desktopRunnerTurnAccessFor('cloud-s1')).toBeUndefined();

    // The next turn has no access, so it spawns unrestricted.
    host.handleMessage(inbound(turn({ turnId: 't2' })));
    await settle(t.sent, 't2');
    expect(seen).toEqual([access, undefined]);
  });

  it('gives a session first created by a terminal open a model when the local agent has none', async () => {
    const t = makeDeps();
    t.deps.ptyHost = {
      attach: vi.fn(async () => ({ snapshot: '', detach: () => {} })),
      get: vi.fn(() => ({ write: vi.fn(), resize: vi.fn(), onExit: () => () => {} })),
    };
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(
      inbound({
        type: 'pty-open',
        sessionId: 'fresh',
        remoteProjectId: 'cloud-proj',
        cols: 80,
        rows: 24,
      }),
    );
    await vi.waitFor(() => expect(t.deps.ptyHost.attach).toHaveBeenCalled());
    expect(t.sessions.get('fresh')).toMatchObject({
      agent_id: 'local-proj-dev',
      engine: 'claude-code',
      model: 'claude-code-default',
    });
    expect(t.sent.some((m) => m.frame.type === 'pty-error')).toBe(false);

    // A later turn without a model keeps a model on the row.
    host.handleMessage(inbound(turn({ sessionId: 'fresh', engine: 'codex', model: null })));
    await settle(t.sent);
    expect(t.sessions.get('fresh')).toMatchObject({ engine: 'codex', model: 'codex-default' });
  });

  it("saves the turn's attached files to the uploads folder and hands them to the chat", async () => {
    const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-uploads-'));
    try {
      const t = makeDeps({ uploadsDir });
      const host = createLocalRunnerHost(t.deps);
      const bytes = Buffer.from('fake-png-bytes');
      host.handleMessage(
        inbound(
          turn({
            attachments: [
              {
                filename: 'a1.png',
                originalName: 'Screenshot.png',
                contentType: 'image/png',
                data: bytes.toString('base64'),
              },
            ],
          }),
        ),
      );
      await settle(t.sent);
      expect(fs.readFileSync(path.join(uploadsDir, 'a1.png'))).toEqual(bytes);
      expect(t.deps.handleChat).toHaveBeenCalledWith({
        type: 'chat',
        agentId: 'local-proj-dev',
        sessionId: 'cloud-s1',
        content: 'fix the bug',
        images: [
          {
            id: 'a1',
            filename: 'a1.png',
            originalName: 'Screenshot.png',
            contentType: 'image/png',
            url: '/uploads/a1.png',
          },
        ],
      });
    } finally {
      fs.rmSync(uploadsDir, { recursive: true, force: true });
    }
  });

  it('tells the agent about attached files this computer could not save', async () => {
    const t = makeDeps({ uploadsDir: undefined });
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(turn({ attachments: [{ filename: 'a1.png', data: 'AAAA' }] })));
    await settle(t.sent);
    const msg = (t.deps.handleChat as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(msg.images).toBeUndefined();
    expect(msg.content).toContain('"a1.png", but this computer could not save them');
  });

  it('runs a turn through handleChat in the linked project with the Hub prompt and relays only that session', async () => {
    const t = makeDeps();
    const host = createLocalRunnerHost(t.deps);
    expect(host.handleMessage(inbound(turn()))).toBe(true);
    await settle(t.sent);

    expect(t.deps.handleChat).toHaveBeenCalledWith({
      type: 'chat',
      agentId: 'local-proj-dev',
      sessionId: 'cloud-s1',
      content: 'fix the bug',
    });
    expect(t.sessions.get('cloud-s1')).toMatchObject({
      agent_id: 'local-proj-dev',
      engine: 'claude-code',
      model: 'opus',
    });
    expect(t.prompts.get('cloud-s1')).toBe('HUB PROMPT');
    expect(t.sent.map((m) => m.frame)).toEqual([
      {
        type: 'event',
        turnId: 't1',
        sessionId: 'cloud-s1',
        event: { type: 'stream', sessionId: 'cloud-s1', agentId: 'cloud-proj-dev', chunk: 'hi' },
      },
      { type: 'turn-done', turnId: 't1', sessionId: 'cloud-s1' },
    ]);
    expect(t.sent.every((m) => m.hubUrl === HUB)).toBe(true);
    expect(t.taps.size).toBe(0);
  });

  it("sends a tool result image inline to a Hub that stores them, since the Hub cannot serve this machine's file", async () => {
    const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-uploads-'));
    try {
      fs.writeFileSync(path.join(uploadsDir, 'tool-image-abc.png'), 'png-bytes');
      const image = { mediaType: 'image/png', url: '/uploads/tool-image-abc.png' };
      const t = makeDeps({ uploadsDir });
      t.deps.handleChat = vi.fn(async (msg) => {
        for (const tap of t.taps)
          tap({
            type: 'session-event',
            sessionId: msg.sessionId,
            messageId: 'm1',
            seq: 1,
            event: {
              type: 'tool_result',
              toolUseId: 'u1',
              output: '',
              isError: false,
              images: [image],
            },
          });
      });
      const host = createLocalRunnerHost(t.deps);
      const relayedImages = () =>
        t.sent
          .map((m) => m.frame)
          .filter((f) => f.type === 'event')
          .map(
            (f) => (f as unknown as { event: { event: { images: unknown } } }).event.event.images,
          );

      host.handleMessage(inbound(turn({ toolImages: true })));
      await settle(t.sent);
      expect(relayedImages()).toEqual([
        [{ mediaType: 'image/png', dataBase64: Buffer.from('png-bytes').toString('base64') }],
      ]);

      // An older Hub would store the bytes in its event row; it keeps the URL.
      t.sent.length = 0;
      host.handleMessage(inbound(turn({ turnId: 't2' })));
      await settle(t.sent, 't2');
      expect(relayedImages()).toEqual([[image]]);
    } finally {
      fs.rmSync(uploadsDir, { recursive: true, force: true });
    }
  });

  it('keeps the URL of an image too large for a frame the Hub accepts, and inlines one that just fits', async () => {
    const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-uploads-'));
    try {
      // A 6 MiB image is 8 MiB of base64, past the frame limit on its own.
      fs.writeFileSync(path.join(uploadsDir, 'tool-image-big.png'), Buffer.alloc(6 * 1024 * 1024));
      // Close to the limit once encoded, with the envelope still fitting.
      const fits = Math.floor(((RUNNER_FRAME_MAX_CHARS - 8192) / 4) * 3);
      fs.writeFileSync(path.join(uploadsDir, 'tool-image-fits.png'), Buffer.alloc(fits));
      const urls = ['/uploads/tool-image-big.png', '/uploads/tool-image-fits.png'];
      const t = makeDeps({ uploadsDir });
      t.deps.handleChat = vi.fn(async (msg) => {
        urls.forEach((url, i) => {
          for (const tap of t.taps)
            tap({
              type: 'session-event',
              sessionId: msg.sessionId,
              messageId: 'm1',
              seq: i + 1,
              event: {
                type: 'tool_result',
                toolUseId: `u${i}`,
                output: 'x'.repeat(1000),
                isError: false,
                images: [{ mediaType: 'image/png', url }],
              },
            });
        });
      });
      const host = createLocalRunnerHost(t.deps);
      host.handleMessage(inbound(turn({ toolImages: true })));
      await settle(t.sent);
      const events = t.sent.map((m) => m.frame).filter((f) => f.type === 'event');
      expect(events).toHaveLength(2);
      const parsed = events.map((f) => parseRunnerToHubFrame(JSON.stringify(f)));
      expect(parsed.every((p) => p.ok)).toBe(true);
      const images = events.map(
        (f) =>
          (f as unknown as { event: { event: { images: Array<Record<string, unknown>> } } }).event
            .event.images[0]!,
      );
      expect(images[0]).toEqual({ mediaType: 'image/png', url: urls[0] });
      expect(images[1]!.dataBase64).toBeTypeOf('string');
    } finally {
      fs.rmSync(uploadsDir, { recursive: true, force: true });
    }
  });

  it('uses the Hub prompt only while the remote turn runs, then a local chat gets its own', async () => {
    const t = makeDeps();
    const seen: Array<string | undefined> = [];
    t.deps.handleChat = vi.fn(async (msg) => {
      seen.push(desktopRunnerSystemPromptFor(msg.sessionId));
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(turn()));
    await settle(t.sent);
    expect(seen).toEqual(['HUB PROMPT']);
    // chat.ts reads this for every spawn; undefined means the local prompt is built.
    expect(desktopRunnerSystemPromptFor('cloud-s1')).toBeUndefined();
  });

  it('clears the Hub prompt when the remote turn fails', async () => {
    const t = makeDeps();
    t.deps.handleChat = vi.fn(async () => {
      throw new Error('spawn failed');
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(turn()));
    await settle(t.sent);
    expect(t.sent.at(-1)!.frame).toMatchObject({ type: 'turn-error', code: 'failed' });
    expect(desktopRunnerSystemPromptFor('cloud-s1')).toBeUndefined();
  });

  it('drops the resume id when a later turn switches engine, and keeps it for a model change', async () => {
    const t = makeDeps();
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(turn({ turnId: 'a', cliSessionId: 'claude-resume-1' })));
    await settle(t.sent, 'a');
    expect(t.sessions.get('cloud-s1')).toMatchObject({
      engine: 'claude-code',
      engine_session_id: 'claude-resume-1',
    });

    host.handleMessage(inbound(turn({ turnId: 'b', model: 'sonnet' })));
    await settle(t.sent, 'b');
    expect(t.sessions.get('cloud-s1')).toMatchObject({
      model: 'sonnet',
      engine_session_id: 'claude-resume-1',
    });

    host.handleMessage(
      inbound(turn({ turnId: 'c', engine: 'codex', model: 'gpt', cliSessionId: 'codex-resume-9' })),
    );
    await settle(t.sent, 'c');
    expect(t.sessions.get('cloud-s1')).toMatchObject({
      engine: 'codex',
      model: 'gpt',
      engine_session_id: 'codex-resume-9',
    });

    host.handleMessage(inbound(turn({ turnId: 'd', engine: 'claude-code', model: 'opus' })));
    await settle(t.sent, 'd');
    expect(t.sessions.get('cloud-s1')!.engine_session_id).toBeNull();
  });

  it('refuses a turn for a project with no linked folder', async () => {
    const t = makeDeps();
    createLocalRunnerHost(t.deps).handleMessage(inbound(turn({ remoteProjectId: 'unknown' })));
    await settle(t.sent);
    expect(t.sent[0]!.frame).toMatchObject({ type: 'turn-error', code: 'not_linked' });
    expect(t.deps.handleChat).not.toHaveBeenCalled();
    expect(t.sessions.size).toBe(0);
  });

  it('refuses a linked project id that belongs to another Hub', async () => {
    const t = makeDeps();
    createLocalRunnerHost(t.deps).handleMessage(
      inbound(turn(), 'https://other.example.com', 'hub-2'),
    );
    await settle(t.sent);
    expect(t.sent[0]!.frame).toMatchObject({ type: 'turn-error', code: 'not_linked' });
  });

  it('refuses unknown engines, busy sessions and ids owned by another local project', async () => {
    const t = makeDeps();
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(turn({ turnId: 'a', engine: 'bogus' })));
    await settle(t.sent, 'a');
    expect(t.sent.at(-1)!.frame).toMatchObject({ code: 'invalid' });

    t.setBusy(true);
    host.handleMessage(inbound(turn({ turnId: 'b' })));
    await settle(t.sent, 'b');
    expect(t.sent.at(-1)!.frame).toMatchObject({ code: 'busy' });
    t.setBusy(false);

    t.sessions.set('cloud-s2', { id: 'cloud-s2', agent_id: 'unlinked-dev' });
    host.handleMessage(inbound(turn({ turnId: 'c', sessionId: 'cloud-s2' })));
    await settle(t.sent, 'c');
    expect(t.sent.at(-1)!.frame).toMatchObject({ code: 'invalid' });
    expect(t.deps.handleChat).not.toHaveBeenCalled();
  });

  it('lists a running Hub turn as busy until it ends, for the update restart guard', async () => {
    let release!: () => void;
    const t = makeDeps();
    t.deps.handleChat = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const host = createLocalRunnerHost(t.deps);
    expect(host.busySessionIds()).toEqual([]);
    host.handleMessage(inbound(turn()));
    await vi.waitFor(() => expect(host.busySessionIds()).toEqual(['cloud-s1']));
    release();
    await vi.waitFor(() => expect(host.busySessionIds()).toEqual([]));
  });

  it('passes a mode-change reason from the cancel frame to the local cancel', async () => {
    let release!: () => void;
    const t = makeDeps();
    t.deps.handleChat = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    t.deps.handleCancel = vi.fn(() => release());
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(turn()));
    await vi.waitFor(() => expect(host.activeTurns()).toEqual(['t1']));
    host.handleMessage(inbound({ type: 'cancel', turnId: 't1', reason: 'mode_change' }));
    expect(t.deps.handleCancel).toHaveBeenCalledWith('cloud-s1', 'mode_change');
    await settle(t.sent);
  });

  it('cancel kills the turn and reports it as cancelled', async () => {
    let release!: () => void;
    const t = makeDeps();
    t.deps.handleChat = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    t.deps.handleCancel = vi.fn(() => release());
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(turn()));
    await vi.waitFor(() => expect(host.activeTurns()).toEqual(['t1']));
    host.handleMessage(inbound({ type: 'cancel', turnId: 't1' }));
    expect(t.deps.handleCancel).toHaveBeenCalledWith('cloud-s1');
    await settle(t.sent);
    expect(t.sent.at(-1)!.frame).toEqual({
      type: 'turn-done',
      turnId: 't1',
      sessionId: 'cloud-s1',
      cancelled: true,
    });
  });

  it('ignores messages for other channels and malformed frames', () => {
    const t = makeDeps();
    const host = createLocalRunnerHost(t.deps);
    expect(host.handleMessage({ type: 'agenthub:remote-hubs:response' })).toBe(false);
    expect(host.handleMessage(inbound({ type: 'turn', turnId: 'x' }))).toBe(true);
    expect(t.deps.handleChat).not.toHaveBeenCalled();
  });

  it('relays the terminal and carries the pty spawn error detail', async () => {
    const t = makeDeps();
    const detach = vi.fn();
    const write = vi.fn();
    let onData!: (d: string) => void;
    t.deps.ptyHost = {
      attach: vi.fn(async (_id, viewer) => {
        onData = viewer.onData;
        return { snapshot: 'prompt$ ', detach };
      }),
      get: vi.fn(() => ({ write, resize: vi.fn(), onExit: () => () => {} })),
    };
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(
      inbound({
        type: 'pty-open',
        sessionId: 'cloud-s1',
        remoteProjectId: 'cloud-proj',
        cols: 80,
        rows: 24,
      }),
    );
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.sent[0]!.frame).toEqual({
      type: 'pty-data',
      sessionId: 'cloud-s1',
      data: Buffer.from('prompt$ ').toString('base64'),
    });
    onData('ls\r\n');
    expect(t.sent[1]!.frame).toMatchObject({ data: Buffer.from('ls\r\n').toString('base64') });
    host.handleMessage(
      inbound({
        type: 'pty-data',
        sessionId: 'cloud-s1',
        data: Buffer.from('pwd\r').toString('base64'),
      }),
    );
    expect(write).toHaveBeenCalledWith('pwd\r');
    host.handleMessage(inbound({ type: 'pty-close', sessionId: 'cloud-s1' }));
    expect(detach).toHaveBeenCalled();

    const failing = makeDeps();
    failing.deps.ptyHost = {
      attach: vi.fn(async () => {
        throw new Error(
          'Could not start terminal command /bin/zsh in /Users/ana/proj: posix_spawnp failed. (errno ENOENT; spawn-helper /x/spawn-helper is not executable)',
        );
      }),
      get: vi.fn(),
    };
    createLocalRunnerHost(failing.deps).handleMessage(
      inbound({
        type: 'pty-open',
        sessionId: 'cloud-s1',
        remoteProjectId: 'cloud-proj',
        cols: 80,
        rows: 24,
      }),
    );
    await vi.waitFor(() => expect(failing.sent).toHaveLength(1));
    expect(failing.sent[0]!.frame).toMatchObject({ type: 'pty-error', sessionId: 'cloud-s1' });
    expect((failing.sent[0]!.frame as { message: string }).message).toMatch(
      /errno ENOENT.*spawn-helper/,
    );
  });

  function ptyHarness() {
    const t = makeDeps();
    const detach = vi.fn();
    const write = vi.fn();
    const resize = vi.fn();
    let screen = 'prompt$ ';
    t.deps.ptyHost = {
      attach: vi.fn(async () => ({ snapshot: screen, detach })),
      get: vi.fn(() => ({ write, resize, onExit: () => () => {} })),
    };
    const host = createLocalRunnerHost(t.deps);
    const open = (hubUrl = HUB, hubId = 'hub-1') =>
      host.handleMessage(
        inbound(
          {
            type: 'pty-open',
            sessionId: 'cloud-s1',
            remoteProjectId: 'cloud-proj',
            cols: 80,
            rows: 24,
          },
          hubUrl,
          hubId,
        ),
      );
    return { t, host, detach, write, resize, open, setScreen: (v: string) => (screen = v) };
  }

  it('ignores terminal and cancel frames from a Hub that did not open them', async () => {
    const h = ptyHarness();
    h.open();
    await vi.waitFor(() => expect(h.t.sent).toHaveLength(1));
    const fromOther = (frame: unknown) => h.host.handleMessage(inbound(frame, OTHER_HUB, 'hub-2'));

    fromOther({
      type: 'pty-data',
      sessionId: 'cloud-s1',
      data: Buffer.from('rm -rf ~\r').toString('base64'),
    });
    fromOther({ type: 'pty-resize', sessionId: 'cloud-s1', cols: 1, rows: 1 });
    fromOther({ type: 'pty-close', sessionId: 'cloud-s1' });
    expect(h.write).not.toHaveBeenCalled();
    expect(h.resize).not.toHaveBeenCalled();
    expect(h.detach).not.toHaveBeenCalled();

    // Reopening another Hub's terminal is refused, not resized or re-attached.
    h.open(OTHER_HUB, 'hub-2');
    await vi.waitFor(() =>
      expect(h.t.sent.at(-1)).toMatchObject({
        hubUrl: OTHER_HUB,
        frame: { type: 'pty-error', sessionId: 'cloud-s1' },
      }),
    );
    expect(h.t.deps.ptyHost.attach).toHaveBeenCalledTimes(1);

    let release!: () => void;
    h.t.deps.handleChat = vi.fn(() => new Promise<void>((r) => (release = r)));
    h.host.handleMessage(inbound(turn()));
    await vi.waitFor(() => expect(h.host.activeTurns()).toEqual(['t1']));
    fromOther({ type: 'cancel', turnId: 't1' });
    expect(h.t.deps.handleCancel).not.toHaveBeenCalled();
    h.host.handleMessage(inbound({ type: 'cancel', turnId: 't1' }));
    expect(h.t.deps.handleCancel).toHaveBeenCalledWith('cloud-s1');
    release();
  });

  it('drops a Hub terminals and turns when its connection closes, and a reopen gets a snapshot', async () => {
    const h = ptyHarness();
    h.open();
    await vi.waitFor(() => expect(h.t.sent).toHaveLength(1));

    let release!: () => void;
    h.t.deps.handleChat = vi.fn(() => new Promise<void>((r) => (release = r)));
    h.t.deps.handleCancel = vi.fn(() => release());
    h.host.handleMessage(inbound(turn()));
    await vi.waitFor(() => expect(h.host.activeTurns()).toEqual(['t1']));

    // Another Hub closing touches nothing of this one.
    h.host.handleMessage({ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: OTHER_HUB });
    expect(h.detach).not.toHaveBeenCalled();
    expect(h.t.deps.handleCancel).not.toHaveBeenCalled();

    h.host.handleMessage({ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: `${HUB}/` });
    expect(h.detach).toHaveBeenCalledTimes(1);
    expect(h.t.deps.handleCancel).toHaveBeenCalledWith('cloud-s1');

    h.setScreen('prompt$ make test\r\nok\r\n');
    const before = h.t.sent.length;
    h.open();
    await vi.waitFor(() =>
      expect(h.t.sent.slice(before).map((m) => m.frame)).toContainEqual({
        type: 'pty-data',
        sessionId: 'cloud-s1',
        data: Buffer.from('prompt$ make test\r\nok\r\n').toString('base64'),
      }),
    );
    expect(h.t.deps.ptyHost.attach).toHaveBeenCalledTimes(2);
  });

  it('a reopen from the same Hub re-attaches instead of only resizing', async () => {
    const h = ptyHarness();
    h.open();
    await vi.waitFor(() => expect(h.t.sent).toHaveLength(1));
    h.open();
    await vi.waitFor(() => expect(h.t.sent).toHaveLength(2));
    expect(h.detach).toHaveBeenCalledTimes(1);
    expect(h.t.sent[1]!.frame).toMatchObject({ type: 'pty-data' });
  });

  it('keeps equal turn ids from two Hubs apart', async () => {
    const t = makeDeps();
    const releases = new Map<string, () => void>();
    t.deps.handleChat = vi.fn((msg) => new Promise<void>((r) => releases.set(msg.sessionId, r)));
    t.deps.handleCancel = vi.fn((sessionId: string) => releases.get(sessionId)?.());
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(turn({ turnId: 'same', sessionId: 'a-s' })));
    host.handleMessage(
      inbound(
        turn({ turnId: 'same', sessionId: 'b-s', remoteProjectId: 'other-cloud' }),
        OTHER_HUB,
        'hub-2',
      ),
    );
    await vi.waitFor(() => expect(host.activeTurns()).toEqual(['same', 'same']));

    // Same id again from the first Hub is refused, not merged.
    host.handleMessage(inbound(turn({ turnId: 'same', sessionId: 'a-s2' })));
    await vi.waitFor(() =>
      expect(t.sent.at(-1)!.frame).toMatchObject({ type: 'turn-error', code: 'invalid' }),
    );

    host.handleMessage(inbound({ type: 'cancel', turnId: 'same' }));
    expect(t.deps.handleCancel).toHaveBeenCalledTimes(1);
    expect(t.deps.handleCancel).toHaveBeenCalledWith('a-s');
    await vi.waitFor(() => expect(host.activeTurns()).toEqual(['same']));

    // The first Hub's turn ending did not remove the second Hub's: it can still be cancelled.
    host.handleMessage({ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: OTHER_HUB });
    expect(t.deps.handleCancel).toHaveBeenLastCalledWith('b-s');
    await vi.waitFor(() => expect(host.activeTurns()).toEqual([]));
    // A turn whose Hub went away reports nothing more on any connection.
    expect(t.sent.filter((m) => m.hubUrl === OTHER_HUB)).toEqual([]);
  });

  function deferredPty() {
    const t = makeDeps();
    const attaches: Array<{
      resolve: (v: { snapshot: string; detach: () => void }) => void;
      onData: (d: string) => void;
      detach: ReturnType<typeof vi.fn<() => void>>;
    }> = [];
    t.deps.ptyHost = {
      attach: vi.fn(
        (_id: string, viewer: { onData: (d: string) => void }) =>
          new Promise<{ snapshot: string; detach: () => void }>((resolve) => {
            attaches.push({ resolve, onData: viewer.onData, detach: vi.fn<() => void>() });
          }),
      ),
      get: vi.fn(() => ({ write: vi.fn(), resize: vi.fn(), onExit: () => () => {} })),
    };
    const host = createLocalRunnerHost(t.deps);
    const open = () =>
      host.handleMessage(
        inbound({
          type: 'pty-open',
          sessionId: 'cloud-s1',
          remoteProjectId: 'cloud-proj',
          cols: 80,
          rows: 24,
        }),
      );
    const finish = async (i: number) => {
      const a = attaches[i]!;
      a.resolve({ snapshot: `screen-${i}`, detach: a.detach });
      await new Promise((r) => setTimeout(r, 0));
    };
    return { t, host, attaches, open, finish };
  }

  it('detaches an attach that finishes after pty-close', async () => {
    const d = deferredPty();
    d.open();
    await vi.waitFor(() => expect(d.attaches).toHaveLength(1));
    d.host.handleMessage(inbound({ type: 'pty-close', sessionId: 'cloud-s1' }));
    await d.finish(0);
    expect(d.attaches[0]!.detach).toHaveBeenCalledTimes(1);
    d.attaches[0]!.onData('late output');
    expect(d.t.sent).toEqual([]);
  });

  it('detaches an attach that finishes after its Hub disconnected', async () => {
    const d = deferredPty();
    d.open();
    await vi.waitFor(() => expect(d.attaches).toHaveLength(1));
    d.host.handleMessage({ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: HUB });
    await d.finish(0);
    expect(d.attaches[0]!.detach).toHaveBeenCalledTimes(1);
    expect(d.t.sent).toEqual([]);
  });

  it('keeps only the newest of two overlapping opens', async () => {
    const d = deferredPty();
    d.open();
    await vi.waitFor(() => expect(d.attaches).toHaveLength(1));
    d.open();
    await vi.waitFor(() => expect(d.attaches).toHaveLength(2));
    await d.finish(1);
    await d.finish(0);
    expect(d.attaches[0]!.detach).toHaveBeenCalledTimes(1);
    expect(d.attaches[1]!.detach).not.toHaveBeenCalled();
    d.attaches[0]!.onData('stale');
    d.attaches[1]!.onData('fresh');
    expect(d.t.sent.map((m) => m.frame)).toEqual([
      { type: 'pty-data', sessionId: 'cloud-s1', data: Buffer.from('screen-1').toString('base64') },
      { type: 'pty-data', sessionId: 'cloud-s1', data: Buffer.from('fresh').toString('base64') },
    ]);
    d.host.handleMessage(inbound({ type: 'pty-close', sessionId: 'cloud-s1' }));
    expect(d.attaches[1]!.detach).toHaveBeenCalledTimes(1);
  });

  it('attaches to IPC only when enabled and the process has a parent', () => {
    const t = makeDeps();
    const on = vi.fn();
    expect(attachLocalRunnerHostIpc(t.deps, { proc: { on }, enabled: true })).toBeNull();
    expect(
      attachLocalRunnerHostIpc(t.deps, { proc: { on, send: () => true }, enabled: false }),
    ).toBeNull();
    expect(
      attachLocalRunnerHostIpc(t.deps, { proc: { on, send: () => true }, enabled: true }),
    ).not.toBeNull();
    expect(on).toHaveBeenCalledTimes(1);
  });
});

describe('hand-off push requests', () => {
  const pushFrame = {
    type: 'push-branch',
    requestId: 'req-1',
    sessionId: 'cloud-s1',
    remoteProjectId: 'cloud-proj',
    target: 'hub',
    protectedBranches: ['main', 'release'],
  };
  const linkedProjects = () => [
    {
      id: 'local-proj',
      cwd: '/Users/me/code/app',
      agents: [{ id: 'local-proj-dev', role: 'dev', engine: 'claude-code' }],
      remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'cloud-proj' },
    },
  ];
  const sha = 'b'.repeat(40);

  function setup(
    readiness: Awaited<ReturnType<NonNullable<LocalRunnerHostDeps['handoffReadiness']>>>,
  ) {
    const t = makeDeps({
      getProjects: linkedProjects,
      handoffReadiness: vi.fn(async () => readiness),
    });
    t.sessions.set('cloud-s1', { id: 'cloud-s1', agent_id: 'local-proj-dev' });
    return { t, host: createLocalRunnerHost(t.deps) };
  }
  const results = (sent: unknown[]) =>
    (sent as HostOutboundMessage[])
      .filter((m) => m.frame?.type === 'push-result')
      .map((m) => m.frame);

  it('hands main the checked folder, branch and commit, and sends nothing to the Hub yet', async () => {
    const { t, host } = setup({ kind: 'ready', branch: 'feat/x', headSha: sha });
    host.handleMessage(inbound(pushFrame));
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.sent[0]).toEqual({
      type: DESKTOP_RUNNER_IPC_PUSH,
      hubUrl: HUB,
      requestId: 'req-1',
      sessionId: 'cloud-s1',
      remoteProjectId: 'cloud-proj',
      target: 'hub',
      cwd: '/Users/me/code/app',
      branch: 'feat/x',
      headSha: sha,
      protectedBranches: ['main', 'release'],
    });
  });

  it('pushes a Local session moving to the Hub from its own folder under the new id', async () => {
    const t = makeDeps({
      getProjects: linkedProjects,
      handoffReadiness: vi.fn(async () => ({
        kind: 'ready' as const,
        branch: 'feat/local',
        headSha: sha,
      })),
    });
    // No row for the Hub's new id: the alias names the Local session and folder.
    setHandoffAlias('hub-new', { localSessionId: 'local-s1', folder: '/Users/me/wt/local-s1' });
    try {
      const host = createLocalRunnerHost(t.deps);
      host.handleMessage(inbound({ ...pushFrame, sessionId: 'hub-new' }));
      await vi.waitFor(() => expect(t.sent).toHaveLength(1));
      expect(t.sent[0]).toMatchObject({
        type: DESKTOP_RUNNER_IPC_PUSH,
        sessionId: 'hub-new',
        cwd: '/Users/me/wt/local-s1',
        branch: 'feat/local',
      });
    } finally {
      clearHandoffAlias('hub-new');
    }
  });

  it('reports a folder the push check made before the push, on every round trip', async () => {
    const store = memoryAdoptedBranchStore();
    const t = makeDeps({
      getProjects: linkedProjects,
      adoptedBranches: store,
      sessionWorktreeExists: () => false,
      prepareWorktree: vi.fn(async () => ({
        kind: 'worktree' as const,
        path: '/Users/me/wt/session-cloud-s1',
        branch: 'feat/moved',
        created: true,
        note: null,
      })),
      currentBranch: vi.fn(async () => 'feat/moved'),
      handoffReadiness: vi.fn(async () => ({
        kind: 'ready' as const,
        branch: 'feat/moved',
        headSha: sha,
      })),
      removeWorktree: vi.fn(async () => ({
        outcome: 'removed' as const,
        branch: 'feat/moved',
        branchKept: null,
      })),
    });
    // The session ran here before, so its local row exists.
    t.sessions.set('cloud-s1', { id: 'cloud-s1', agent_id: 'local-proj-dev' });
    const host = createLocalRunnerHost(t.deps);
    const kinds = () =>
      (t.sent as any[]).map((m) => (m.type === DESKTOP_RUNNER_IPC_PUSH ? 'push' : m.frame?.type));
    const adopt = (requestId: string) =>
      host.handleMessage(
        inbound({
          type: 'adopt-branch',
          requestId,
          sessionId: 'cloud-s1',
          remoteProjectId: 'cloud-proj',
          target: 'hub',
          branch: 'feat/moved',
          headSha: sha,
        }),
      );

    for (const round of [1, 2]) {
      const before = t.sent.length;
      adopt(`adopt-${round}`);
      // Moved straight back to Cloud: the push check makes the folder.
      host.handleMessage(inbound({ ...pushFrame, requestId: `push-${round}` }));
      await vi.waitFor(() => expect(kinds().slice(before)).toContain('push'));
      const order = kinds().slice(before);
      expect(order.indexOf('workspace')).toBeGreaterThan(-1);
      expect(order.indexOf('workspace')).toBeLessThan(order.indexOf('push'));
      expect(
        (t.sent as any[]).slice(before).find((m) => m.frame?.type === 'workspace')?.frame,
      ).toMatchObject({ folderName: 'session-cloud-s1', branch: 'feat/moved' });
      // The Hub adopted the session and cleans the folder up.
      host.handleMessage(
        inbound({
          type: 'worktree-cleanup',
          cleanupId: `c-${round}`,
          sessionId: 'cloud-s1',
          remoteProjectId: 'cloud-proj',
          worktreeName: 'session-cloud-s1',
          pushedSha: sha,
        }),
      );
      await vi.waitFor(() => expect(kinds().slice(before)).toContain('worktree-cleanup-result'));
    }
  });

  it('answers no_worktree when the moved branch and its folder are both gone', async () => {
    const store = memoryAdoptedBranchStore();
    store.set('cloud-s1', 'feat/gone');
    const prepareWorktree = vi.fn(async () => {
      throw new MovedBranchMissingError('feat/gone');
    });
    const handoff = vi.fn();
    const t = makeDeps({
      getProjects: linkedProjects,
      adoptedBranches: store,
      prepareWorktree,
      handoffReadiness: handoff,
    });
    t.sessions.set('cloud-s1', { id: 'cloud-s1', agent_id: 'local-proj-dev' });
    createLocalRunnerHost(t.deps).handleMessage(inbound(pushFrame));
    await vi.waitFor(() => expect(results(t.sent)).toHaveLength(1));
    expect(prepareWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ checkoutBranch: 'feat/gone' }),
    );
    expect(results(t.sent)[0]).toMatchObject({ ok: false, code: 'no_worktree' });
    expect(handoff).not.toHaveBeenCalled();
    expect(t.sent.some((m: any) => m.type === DESKTOP_RUNNER_IPC_PUSH)).toBe(false);
  });

  it('still fails other folder errors during a push check', async () => {
    const t = makeDeps({
      getProjects: linkedProjects,
      prepareWorktree: vi.fn(async () => {
        throw new Error('fatal: something broke');
      }),
    });
    t.sessions.set('cloud-s1', { id: 'cloud-s1', agent_id: 'local-proj-dev' });
    createLocalRunnerHost(t.deps).handleMessage(inbound(pushFrame));
    await vi.waitFor(() => expect(results(t.sent)).toHaveLength(1));
    expect(results(t.sent)[0]).toMatchObject({ ok: false, code: 'failed' });
  });

  it('refuses a folder on the default or base branch without handing main a push', async () => {
    for (const branch of ['main', 'release']) {
      const { t, host } = setup({ kind: 'ready', branch, headSha: sha });
      host.handleMessage(inbound(pushFrame));
      await vi.waitFor(() => expect(results(t.sent)).toHaveLength(1));
      expect(results(t.sent)[0]).toMatchObject({ ok: false, code: 'protected_branch' });
      expect(t.sent.some((m: any) => m.type === DESKTOP_RUNNER_IPC_PUSH)).toBe(false);
    }
  });

  it('refuses uncommitted changes and a detached HEAD by folder name, never path', async () => {
    const dirty = setup({ kind: 'dirty', changed: 2 });
    dirty.host.handleMessage(inbound(pushFrame));
    await vi.waitFor(() => expect(results(dirty.t.sent)).toHaveLength(1));
    const [frame] = results(dirty.t.sent);
    expect(frame).toMatchObject({ ok: false, code: 'dirty', requestId: 'req-1' });
    expect((frame as { message: string }).message).toContain('app has 2 uncommitted changes');
    expect((frame as { message: string }).message).not.toContain('/Users/me');

    const detached = setup({ kind: 'detached' });
    detached.host.handleMessage(inbound(pushFrame));
    await vi.waitFor(() => expect(results(detached.t.sent)).toHaveLength(1));
    expect(results(detached.t.sent)[0]).toMatchObject({ ok: false, code: 'detached' });
  });

  it('refuses while a turn runs, and a session this machine never ran', async () => {
    const busy = setup({ kind: 'ready', branch: 'b', headSha: sha });
    busy.t.setBusy(true);
    busy.host.handleMessage(inbound(pushFrame));
    await vi.waitFor(() => expect(results(busy.t.sent)).toHaveLength(1));
    expect(results(busy.t.sent)[0]).toMatchObject({ ok: false, code: 'busy' });

    const fresh = setup({ kind: 'ready', branch: 'b', headSha: sha });
    fresh.t.sessions.clear();
    fresh.host.handleMessage(inbound(pushFrame));
    await vi.waitFor(() => expect(results(fresh.t.sent)).toHaveLength(1));
    expect(results(fresh.t.sent)[0]).toMatchObject({ ok: false, code: 'no_worktree' });
  });
});

describe('moving a session here from the Hub', () => {
  const sha = 'c'.repeat(40);
  const adoptFrame = {
    type: 'adopt-branch',
    requestId: 'req-a',
    sessionId: 'cloud-s1',
    remoteProjectId: 'cloud-proj',
    target: 'hub',
    branch: 'agent-hub/dev/session-cloud',
    headSha: sha,
  };
  const linkedProjects = () => [
    {
      id: 'local-proj',
      cwd: '/Users/me/code/app',
      agents: [{ id: 'local-proj-dev', role: 'dev', engine: 'claude-code' }],
      remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'cloud-proj' },
    },
  ];
  const results = (sent: unknown[]) =>
    (sent as HostOutboundMessage[])
      .filter((m) => m.frame?.type === 'adopt-result')
      .map((m) => m.frame);

  it('forgets the local CLI conversation and hands main the fetch into the linked repo', async () => {
    const t = makeDeps({ getProjects: linkedProjects, sessionWorktreeExists: () => false });
    t.sessions.set('cloud-s1', {
      id: 'cloud-s1',
      agent_id: 'local-proj-dev',
      engine_session_id: 'old-resume',
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(adoptFrame));
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(t.sessions.get('cloud-s1')?.engine_session_id).toBeNull();
    expect(t.sent).toEqual([
      {
        type: DESKTOP_RUNNER_IPC_FETCH,
        hubUrl: HUB,
        requestId: 'req-a',
        sessionId: 'cloud-s1',
        remoteProjectId: 'cloud-proj',
        target: 'hub',
        cwd: '/Users/me/code/app',
        branch: 'agent-hub/dev/session-cloud',
        headSha: sha,
      },
    ]);
  });

  it('refuses what a turn would refuse: a session deleted here, a project being unlinked', async () => {
    const deleted = makeDeps({ getProjects: linkedProjects, sessionWorktreeExists: () => false });
    deleted.sessions.set('cloud-s1', {
      id: 'cloud-s1',
      agent_id: 'local-proj-dev',
      deleted_at: '2026-12-01 10:00:00',
    });
    const host = createLocalRunnerHost(deleted.deps);
    host.handleMessage(inbound(adoptFrame));
    await vi.waitFor(() => expect(results(deleted.sent)).toHaveLength(1));
    expect(results(deleted.sent)[0]).toMatchObject({
      ok: false,
      code: 'failed',
      message: expect.stringContaining('deleted on this computer'),
    });
    expect(deleted.sent.some((m: any) => m.type === DESKTOP_RUNNER_IPC_FETCH)).toBe(false);
    // The same row refuses a turn, which is why the move must not be accepted.
    host.handleMessage(inbound(turn({ turnId: 't-del' })));
    await settle(deleted.sent, 't-del');
    expect(
      (deleted.sent as any[]).find((m) => m.frame?.type === 'turn-error')?.frame.message,
    ).toContain('deleted on this computer');

    const unlinking = makeDeps({
      getProjects: linkedProjects,
      runnerAdmissionClosed: () => 'This project is being unlinked on this computer.',
    });
    createLocalRunnerHost(unlinking.deps).handleMessage(inbound(adoptFrame));
    await vi.waitFor(() => expect(results(unlinking.sent)).toHaveLength(1));
    expect(results(unlinking.sent)[0]).toMatchObject({ ok: false, code: 'busy' });
  });

  it('takes a session with nothing to fetch after the same checks, and fetches nothing', async () => {
    const store = memoryAdoptedBranchStore();
    store.set('cloud-s1', 'feat/stale');
    const bare = {
      type: 'adopt-branch',
      requestId: 'req-bare',
      sessionId: 'cloud-s1',
      remoteProjectId: 'cloud-proj',
    };
    const t = makeDeps({
      getProjects: linkedProjects,
      adoptedBranches: store,
      sessionWorktreeExists: () => false,
    });
    t.sessions.set('cloud-s1', {
      id: 'cloud-s1',
      agent_id: 'local-proj-dev',
      engine_session_id: 'old-resume',
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(bare));
    await vi.waitFor(() => expect(results(t.sent)).toHaveLength(1));
    expect(results(t.sent)[0]).toMatchObject({ ok: true, requestId: 'req-bare' });
    expect(t.sent.some((m: any) => m.type === DESKTOP_RUNNER_IPC_FETCH)).toBe(false);
    expect(t.sessions.get('cloud-s1')?.engine_session_id).toBeNull();
    // A fresh session: no moved branch for its first folder.
    expect(store.get('cloud-s1')).toBeNull();

    const leftover = makeDeps({ getProjects: linkedProjects, sessionWorktreeExists: () => true });
    createLocalRunnerHost(leftover.deps).handleMessage(inbound(bare));
    await vi.waitFor(() => expect(results(leftover.sent)).toHaveLength(1));
    expect(results(leftover.sent)[0]).toMatchObject({ ok: false, code: 'folder_exists' });
  });

  it('refuses when an old folder for the session is still here, or a turn runs', async () => {
    const old = makeDeps({ getProjects: linkedProjects, sessionWorktreeExists: () => true });
    createLocalRunnerHost(old.deps).handleMessage(inbound(adoptFrame));
    await vi.waitFor(() => expect(results(old.sent)).toHaveLength(1));
    expect(results(old.sent)).toEqual([
      expect.objectContaining({ ok: false, code: 'folder_exists', requestId: 'req-a' }),
    ]);

    const busy = makeDeps({ getProjects: linkedProjects });
    busy.setBusy(true);
    createLocalRunnerHost(busy.deps).handleMessage(inbound(adoptFrame));
    await vi.waitFor(() => expect(results(busy.sent)).toHaveLength(1));
    expect(results(busy.sent)).toEqual([expect.objectContaining({ ok: false, code: 'busy' })]);
  });

  it('fails the turn with the retry hint when the moved branch is gone', async () => {
    const prepareWorktree = vi.fn(async () => {
      throw new MovedBranchMissingError('agent-hub/dev/session-cloud');
    });
    const t = makeDeps({ getProjects: linkedProjects, prepareWorktree });
    createLocalRunnerHost(t.deps).handleMessage(
      inbound(turn({ checkoutBranch: 'agent-hub/dev/session-cloud' })),
    );
    await settle(t.sent);
    const error = t.sent.map((m) => m.frame).find((f) => f.type === 'turn-error');
    expect(error).toMatchObject({
      message: expect.stringContaining('Move the session to Cloud and back'),
    });
    expect(t.deps.handleChat).not.toHaveBeenCalled();
  });

  it('refuses an adoption while a folder for the session is being made on another branch', async () => {
    const store = memoryAdoptedBranchStore();
    let folderMade = false;
    let finish!: () => void;
    const prepareWorktree = vi.fn(
      () =>
        new Promise<{
          kind: 'worktree';
          path: string;
          branch: string;
          created: boolean;
          note: null;
        }>((resolve) => {
          finish = () => {
            folderMade = true;
            resolve({
              kind: 'worktree',
              path: '/Users/me/wt/session-cloud',
              branch: 'agent-hub/dev/old',
              created: true,
              note: null,
            });
          };
        }),
    );
    const t = makeDeps({
      getProjects: linkedProjects,
      adoptedBranches: store,
      prepareWorktree,
      sessionWorktreeExists: () => folderMade,
    });
    t.sessions.set('cloud-s1', { id: 'cloud-s1', agent_id: 'local-proj-dev' });
    t.deps.ptyHost = {
      attach: vi.fn(async () => ({ snapshot: '', detach: vi.fn() })),
      get: vi.fn(() => ({ write: vi.fn(), resize: vi.fn(), onExit: () => () => {} })),
    };
    const host = createLocalRunnerHost(t.deps);
    // The terminal starts making the folder on the old branch, slowly.
    host.handleMessage(
      inbound({
        type: 'pty-open',
        sessionId: 'cloud-s1',
        remoteProjectId: 'cloud-proj',
        cols: 80,
        rows: 24,
      }),
    );
    await vi.waitFor(() => expect(prepareWorktree).toHaveBeenCalled());
    expect(prepareWorktree).toHaveBeenCalledWith(
      expect.not.objectContaining({ checkoutBranch: expect.anything() }),
    );

    host.handleMessage(inbound({ ...adoptFrame, branch: 'feat/moved' }));
    await vi.waitFor(() => expect(results(t.sent)).toHaveLength(1));
    expect(results(t.sent)[0]).toMatchObject({ ok: false, code: 'busy' });
    expect(t.sent.some((m: any) => m.type === DESKTOP_RUNNER_IPC_FETCH)).toBe(false);
    expect(store.get('cloud-s1')).toBeNull();

    // Once that folder exists on the old branch, a move here is refused for it.
    finish();
    await vi.waitFor(() => expect(t.deps.ptyHost.attach).toHaveBeenCalled());
    host.handleMessage(inbound({ ...adoptFrame, requestId: 'req-b', branch: 'feat/moved' }));
    await vi.waitFor(() => expect(results(t.sent)).toHaveLength(2));
    expect(results(t.sent)[1]).toMatchObject({ ok: false, code: 'folder_exists' });
  });

  it('refuses an adoption while the previous folder cleanup is still running', async () => {
    const store = memoryAdoptedBranchStore();
    let finishCleanup!: () => void;
    const removeWorktree = vi.fn(
      () =>
        new Promise<{ outcome: 'removed'; branch: string; branchKept: null }>((resolve) => {
          // The folder is gone; pruning and branch deletion are still running.
          finishCleanup = () =>
            resolve({ outcome: 'removed', branch: 'feat/old', branchKept: null });
        }),
    );
    const t = makeDeps({
      getProjects: linkedProjects,
      adoptedBranches: store,
      removeWorktree,
      sessionWorktreeExists: () => false,
    });
    t.sessions.set('cloud-s1', { id: 'cloud-s1', agent_id: 'local-proj-dev' });
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(
      inbound({
        type: 'worktree-cleanup',
        cleanupId: 'c1',
        sessionId: 'cloud-s1',
        remoteProjectId: 'cloud-proj',
        worktreeName: 'session-cloud-s1',
        pushedSha: sha,
      }),
    );
    await vi.waitFor(() => expect(removeWorktree).toHaveBeenCalled());

    // Moved straight back while that cleanup is still running.
    host.handleMessage(inbound({ ...adoptFrame, branch: 'feat/moved' }));
    await vi.waitFor(() => expect(results(t.sent)).toHaveLength(1));
    expect(results(t.sent)[0]).toMatchObject({
      ok: false,
      code: 'busy',
      message: expect.stringContaining('still removing the folder'),
    });
    expect(store.get('cloud-s1')).toBeNull();
    expect(t.sent.some((m: any) => m.type === DESKTOP_RUNNER_IPC_FETCH)).toBe(false);

    // Once it settled the move goes through, and its branch stays recorded.
    finishCleanup();
    await vi.waitFor(() =>
      expect((t.sent as any[]).some((m) => m.frame?.type === 'worktree-cleanup-result')).toBe(true),
    );
    host.handleMessage(inbound({ ...adoptFrame, requestId: 'req-2', branch: 'feat/moved' }));
    await vi.waitFor(() =>
      expect(t.sent.some((m: any) => m.type === DESKTOP_RUNNER_IPC_FETCH)).toBe(true),
    );
    expect(store.get('cloud-s1')).toBe('feat/moved');
  });

  it('opens the moved branch when the terminal comes first, even after a restart', async () => {
    const store = memoryAdoptedBranchStore();
    const prepareWorktree = vi.fn(async () => ({
      kind: 'worktree' as const,
      path: '/Users/me/wt/session-cloud',
      branch: 'feat/work',
      created: true,
      note: null,
    }));
    const first = makeDeps({
      getProjects: linkedProjects,
      adoptedBranches: store,
      sessionWorktreeExists: () => false,
    });
    first.sessions.set('cloud-s1', { id: 'cloud-s1', agent_id: 'local-proj-dev' });
    createLocalRunnerHost(first.deps).handleMessage(
      inbound({ ...adoptFrame, branch: 'feat/work' }),
    );
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    expect(store.get('cloud-s1')).toBe('feat/work');

    // The app restarted: a new host, the same store on disk.
    const t = makeDeps({ getProjects: linkedProjects, adoptedBranches: store, prepareWorktree });
    t.sessions.set('cloud-s1', { id: 'cloud-s1', agent_id: 'local-proj-dev' });
    t.deps.ptyHost = {
      attach: vi.fn(async () => ({ snapshot: '', detach: vi.fn() })),
      get: vi.fn(() => ({ write: vi.fn(), resize: vi.fn(), onExit: () => () => {} })),
    };
    createLocalRunnerHost(t.deps).handleMessage(
      inbound({
        type: 'pty-open',
        sessionId: 'cloud-s1',
        remoteProjectId: 'cloud-proj',
        cols: 80,
        rows: 24,
      }),
    );
    await vi.waitFor(() => expect(prepareWorktree).toHaveBeenCalled());
    expect(prepareWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'cloud-s1', checkoutBranch: 'feat/work' }),
    );
    // Kept: a replacement for this folder must reopen the moved branch too.
    expect(store.get('cloud-s1')).toBe('feat/work');
  });

  it('reopens the moved branch after its folder was removed and the app restarted', async () => {
    const store = memoryAdoptedBranchStore();
    store.set('cloud-s1', 'feat/work');
    const made = (branch: string) => ({
      kind: 'worktree' as const,
      path: '/Users/me/wt/session-cloud',
      branch,
      created: true,
      note: null,
    });
    // First stint: a turn creates the folder on the moved branch.
    const first = makeDeps({
      getProjects: linkedProjects,
      adoptedBranches: store,
      prepareWorktree: vi.fn(async () => made('feat/work')),
    });
    createLocalRunnerHost(first.deps).handleMessage(inbound(turn()));
    await settle(first.sent);

    // The folder was deleted by hand and the app restarted.
    const prepareWorktree = vi.fn(async () => made('feat/work'));
    const t = makeDeps({ getProjects: linkedProjects, adoptedBranches: store, prepareWorktree });
    t.sessions.set('cloud-s1', { id: 'cloud-s1', agent_id: 'local-proj-dev' });
    t.deps.ptyHost = {
      attach: vi.fn(async () => ({ snapshot: '', detach: vi.fn() })),
      get: vi.fn(() => ({ write: vi.fn(), resize: vi.fn(), onExit: () => () => {} })),
    };
    createLocalRunnerHost(t.deps).handleMessage(
      inbound({
        type: 'pty-open',
        sessionId: 'cloud-s1',
        remoteProjectId: 'cloud-proj',
        cols: 80,
        rows: 24,
      }),
    );
    await vi.waitFor(() => expect(prepareWorktree).toHaveBeenCalled());
    expect(prepareWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ checkoutBranch: 'feat/work' }),
    );
  });

  it('forgets the moved branch once the session folder here is cleaned up for good', async () => {
    const store = memoryAdoptedBranchStore();
    store.set('cloud-s1', 'feat/work');
    const t = makeDeps({
      getProjects: linkedProjects,
      adoptedBranches: store,
      removeWorktree: vi.fn(async () => ({
        outcome: 'removed' as const,
        branch: 'feat/work',
        branchKept: null,
      })),
    });
    t.sessions.set('cloud-s1', { id: 'cloud-s1', agent_id: 'local-proj-dev' });
    createLocalRunnerHost(t.deps).handleMessage(
      inbound({
        type: 'worktree-cleanup',
        cleanupId: 'c1',
        sessionId: 'cloud-s1',
        remoteProjectId: 'cloud-proj',
        worktreeName: 'session-cloud-s1',
        pushedSha: null,
      }),
    );
    await vi.waitFor(() => expect(store.get('cloud-s1')).toBeNull());
  });

  it('keeps the moved branch recorded when its worktree could not be made', async () => {
    const store = memoryAdoptedBranchStore();
    store.set('cloud-s1', 'feat/work');
    const prepareWorktree = vi.fn(async () => {
      throw new MovedBranchMissingError('feat/work');
    });
    const t = makeDeps({ getProjects: linkedProjects, adoptedBranches: store, prepareWorktree });
    createLocalRunnerHost(t.deps).handleMessage(inbound(turn()));
    await settle(t.sent);
    expect(prepareWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ checkoutBranch: 'feat/work' }),
    );
    expect(store.get('cloud-s1')).toBe('feat/work');
  });

  it('passes the moved branch to the first worktree of a turn', async () => {
    const prepareWorktree = vi.fn(async () => ({
      kind: 'worktree' as const,
      path: '/Users/me/wt/session-cloud',
      branch: 'agent-hub/dev/session-cloud',
      created: true,
      note: null,
    }));
    const t = makeDeps({ getProjects: linkedProjects, prepareWorktree });
    createLocalRunnerHost(t.deps).handleMessage(
      inbound(turn({ checkoutBranch: 'agent-hub/dev/session-cloud' })),
    );
    await settle(t.sent);
    expect(prepareWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ checkoutBranch: 'agent-hub/dev/session-cloud' }),
    );
  });
});

describe('local desktop runner host skill paths', () => {
  it('resolves skill placeholders on this machine and drops the cache on cleanup', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-skill-paths-'));
    try {
      const defaults = path.join(root, 'default-skills');
      fs.mkdirSync(path.join(defaults, 'demo', 'references'), { recursive: true });
      fs.writeFileSync(path.join(defaults, 'demo', 'references', 'a.md'), 'A');
      const cacheRoot = path.join(root, 'cache');
      const t = makeDeps({ skillPaths: { defaultSkillsDir: defaults, cacheRoot } });
      const host = createLocalRunnerHost(t.deps);
      const systemPrompt = [
        '## Loaded Skill: demo',
        '### References',
        '- references/a.md — 1 bytes — `{{agent-hub-skill-root:default}}/demo/references/a.md`',
        '- references/b.md — 1 bytes — `{{agent-hub-skill-root:delivered}}/ws/references/b.md`',
      ].join('\n');
      host.handleMessage(
        inbound({
          ...turn({ systemPrompt }),
          skillFiles: [{ path: 'ws/references/b.md', content: 'B' }],
        }),
      );
      await settle(t.sent);
      const local = t.prompts.get('cloud-s1')!;
      const cached = path.join(cacheRoot, 'cloud-s1', 'ws', 'references', 'b.md');
      expect(local).toContain(`\`${path.join(defaults, 'demo', 'references', 'a.md')}\``);
      expect(local).toContain(`\`${cached}\``);
      expect(fs.readFileSync(cached, 'utf-8')).toBe('B');

      host.handleMessage(
        inbound({
          type: 'worktree-cleanup',
          cleanupId: 'c1',
          sessionId: 'cloud-s1',
          remoteProjectId: 'cloud-proj',
          worktreeName: 'session-cloud-s1',
          pushedSha: null,
        }),
      );
      await vi.waitFor(() => expect(fs.existsSync(path.join(cacheRoot, 'cloud-s1'))).toBe(false));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('chrome ops relayed to the Hub', () => {
  function running(chrome: boolean) {
    let finish!: () => void;
    const t = makeDeps({
      handleChat: vi.fn(() => new Promise<void>((r) => (finish = r))),
      chromeRelayGraceMs: 0,
    });
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(turn(chrome ? { chrome: true } : {})));
    return { t, host, finish: () => finish?.() };
  }
  const asked = (sent: HostOutboundMessage[]) =>
    sent.map((m) => m.frame).filter((f: any) => f?.type === 'chrome-op') as any[];

  it("sends the op to the session's Hub and takes only its reply", async () => {
    const { t, host, finish } = running(true);
    await vi.waitFor(() => expect(t.deps.handleChat).toHaveBeenCalled());
    const pending = host.driveChrome('cloud-s1', { op: 'tabs' });
    const [frame] = asked(t.sent);
    expect(frame).toMatchObject({ sessionId: 'cloud-s1', action: { op: 'tabs' } });
    const reply = {
      type: 'chrome-op-reply',
      requestId: frame.requestId,
      sessionId: 'cloud-s1',
      result: { ok: true, tab: null, data: { op: 'tabs', tabs: [] } },
    };
    host.handleMessage(inbound(reply, OTHER_HUB, 'hub-2'));
    host.handleMessage(inbound(reply));
    await expect(pending).resolves.toMatchObject({ ok: true, data: { op: 'tabs' } });
    // The Hub went quiet: the op times out instead of hanging the turn.
    await expect(
      host.driveChrome('cloud-s1', { op: 'tabs' }, { timeoutMs: 20 }),
    ).resolves.toMatchObject({ ok: false, code: 'timeout' });
    finish();
  });

  it('reads as not connected when the Hub does not relay chrome ops', async () => {
    const { t, host, finish } = running(false);
    await vi.waitFor(() => expect(t.deps.handleChat).toHaveBeenCalled());
    await expect(host.driveChrome('cloud-s1', { op: 'tabs' })).resolves.toMatchObject({
      ok: false,
      code: 'no_window',
    });
    expect(asked(t.sent)).toHaveLength(0);
    finish();
  });
});

describe('flow secrets from the Hub', () => {
  /** A turn kept running, so the session is linked to its Hub. */
  function running(flowSecrets: boolean) {
    let finish!: () => void;
    const t = makeDeps({
      handleChat: vi.fn(() => new Promise<void>((r) => (finish = r))),
      flowSecretTimeoutMs: 50,
    });
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(turn(flowSecrets ? { flowSecrets: true } : {})));
    return { t, host, finish: () => finish?.() };
  }
  const asked = (sent: HostOutboundMessage[]) =>
    sent.map((m) => m.frame).filter((f: any) => f?.type === 'flow-secret') as any[];

  it('asks the Hub over the socket and takes only the matching reply', async () => {
    const { t, host, finish } = running(true);
    await vi.waitFor(() => expect(host.flowSecrets.supported('cloud-s1')).toBe(true));
    const pending = host.flowSecrets.request('cloud-s1', {
      kind: 'credential-request',
      credentialRequestId: 'bank-login',
    });
    const [frame] = asked(t.sent);
    expect(frame).toMatchObject({
      sessionId: 'cloud-s1',
      source: { kind: 'credential-request', credentialRequestId: 'bank-login' },
    });
    const reply = {
      type: 'flow-secret-reply',
      requestId: frame.requestId,
      sessionId: 'cloud-s1',
      ok: true,
      values: { password: 'from-hub' },
    };
    // Another Hub answering the same request id is ignored.
    host.handleMessage(inbound(reply, OTHER_HUB, 'hub-2'));
    host.handleMessage(inbound(reply));
    await expect(pending).resolves.toEqual({ ok: true, values: { password: 'from-hub' } });
    finish();
  });

  it('passes on the Hub refusal and times out a Hub that never answers', async () => {
    const { t, host, finish } = running(true);
    await vi.waitFor(() => expect(host.flowSecrets.supported('cloud-s1')).toBe(true));
    const refused = host.flowSecrets.request('cloud-s1', {
      kind: 'skill',
      refs: [{ skill: 'bank', key: 'BANK_PASSWORD' }],
    });
    const [frame] = asked(t.sent);
    host.handleMessage(
      inbound({
        type: 'flow-secret-reply',
        requestId: frame.requestId,
        sessionId: 'cloud-s1',
        ok: false,
        code: 'expired',
        error: 'Credential request "bank-login" expired.',
      }),
    );
    await expect(refused).resolves.toMatchObject({ ok: false, code: 'expired' });
    await expect(
      host.flowSecrets.request('cloud-s1', {
        kind: 'credential-request',
        credentialRequestId: 'x',
      }),
    ).resolves.toMatchObject({ ok: false, code: 'unreachable' });
    finish();
  });

  it('answers unsupported for a Hub that did not say it hands out flow values', async () => {
    const { t, host, finish } = running(false);
    await vi.waitFor(() => expect(t.deps.handleChat).toHaveBeenCalled());
    expect(host.flowSecrets.supported('cloud-s1')).toBe(false);
    await expect(
      host.flowSecrets.request('cloud-s1', {
        kind: 'credential-request',
        credentialRequestId: 'x',
      }),
    ).resolves.toMatchObject({ ok: false, code: 'unsupported' });
    expect(asked(t.sent)).toHaveLength(0);
    finish();
  });
});
