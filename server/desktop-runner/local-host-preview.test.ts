import { describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_RUNNER_IPC_DEVTOOLS_OP,
  DESKTOP_RUNNER_IPC_DEVTOOLS_RESULT,
  DESKTOP_RUNNER_IPC_HUB_CLOSED,
  DESKTOP_RUNNER_IPC_IN,
  DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS,
  DESKTOP_RUNNER_IPC_PREVIEW_OP,
  DESKTOP_RUNNER_IPC_PREVIEW_RESULT,
  type RunnerToHubFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { createLocalRunnerHost, type LocalRunnerHostDeps } from './local-host.js';
import type { LocalPreviewManager } from './local-preview.js';

const HUB = 'https://hub.example.com';

function setup() {
  const sent: unknown[] = [];
  const manager = {
    watch: vi.fn(),
    start: vi.fn(() => ({ ok: true })),
    stop: vi.fn(),
    hold: vi.fn(() => () => {}),
    setSpec: vi.fn(),
    setExclusions: vi.fn(),
    hubUrlOf: vi.fn((): string | null => HUB),
    folderOf: vi.fn((): string | null => '/w/app'),
  };
  let previewSend: ((hubUrl: string, frame: RunnerToHubFrame) => void) | null = null;
  const deps: LocalRunnerHostDeps = {
    getProjects: () => [
      {
        id: 'local',
        cwd: '/w/app',
        agents: [{ id: 'local-dev', role: 'dev' }],
        remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'cloud-proj' },
      },
      { id: 'other', cwd: '/w/other', agents: [{ id: 'other-dev' }] },
    ],
    getSession: (id) => (id === 'foreign' ? { id, agent_id: 'other-dev' } : undefined),
    createSession: vi.fn(),
    setSessionEngine: vi.fn(),
    setEngineSessionId: vi.fn(),
    isKnownEngine: () => true,
    defaultModel: () => 'default-model',
    handleChat: vi.fn(async () => {}),
    handleCancel: vi.fn(),
    isSessionBusy: () => false,
    addBroadcastTap: () => () => {},
    setSystemPrompt: vi.fn(),
    clearSystemPrompt: vi.fn(),
    ptyHost: { attach: vi.fn(), get: vi.fn() },
    send: (msg) => sent.push(msg),
    createPreview: (send) => {
      previewSend = send;
      return manager as unknown as LocalPreviewManager;
    },
    previewOpTimeoutMs: 50,
    devtoolsOpTimeoutMs: 50,
    logger: { warn: () => {} },
  };
  const host = createLocalRunnerHost(deps);
  const inbound = (frame: unknown) =>
    host.handleMessage({ type: DESKTOP_RUNNER_IPC_IN, hubUrl: HUB, hubId: 'hub-1', frame });
  return {
    host,
    sent,
    manager,
    inbound,
    previewSend: () => previewSend,
    createSession: deps.createSession as ReturnType<typeof vi.fn>,
  };
}

describe('local runner host preview', () => {
  it("hands main's editor and app exclusions to the preview manager", () => {
    const t = setup();
    expect(
      t.host.handleMessage({
        type: DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS,
        editors: [{ pid: 200, port: 60166 }],
        appPids: [100],
        appPorts: [3051],
        editorDirs: ['/data/code-server'],
      }),
    ).toBe(true);
    expect(t.manager.setExclusions).toHaveBeenCalledWith({
      editors: [{ pid: 200, port: 60166 }],
      appPids: [100],
      appPorts: [3051],
      editorDirs: ['/data/code-server'],
    });
  });

  it('watches and starts in the linked folder', () => {
    const t = setup();
    t.inbound({ type: 'preview-watch', sessionId: 's1', remoteProjectId: 'cloud-proj' });
    expect(t.manager.watch).toHaveBeenCalledWith('s1', HUB, '/w/app');
    const devServer = {
      startCommand: 'npm run dev',
      buildCommand: null,
      cwd: null,
      env: {},
      port: 3000,
    };
    t.inbound({ type: 'preview-start', sessionId: 's1', remoteProjectId: 'cloud-proj', devServer });
    expect(t.manager.start).toHaveBeenCalledWith(
      's1',
      { hubUrl: HUB, folder: '/w/app', projectId: 'local' },
      devServer,
    );
    // The dev server is a background shell of the local session, so the row exists first.
    expect(t.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 's1', agentId: 'local-dev' }),
    );
    t.inbound({ type: 'preview-stop', sessionId: 's1' });
    expect(t.manager.stop).toHaveBeenCalledWith('s1');
  });

  it('refuses a session id that belongs to another local project', () => {
    const t = setup();
    t.manager.hubUrlOf.mockReturnValue(null);
    t.inbound({ type: 'preview-watch', sessionId: 'foreign', remoteProjectId: 'cloud-proj' });
    expect(t.manager.watch).not.toHaveBeenCalled();
    expect(t.sent).toContainEqual(
      expect.objectContaining({
        frame: expect.objectContaining({ type: 'preview-status', server: 'failed' }),
      }),
    );
  });

  it('ignores a stop from a Hub that does not own the preview', () => {
    const t = setup();
    t.manager.hubUrlOf.mockReturnValue('https://other.example.com');
    t.inbound({ type: 'preview-stop', sessionId: 's1' });
    expect(t.manager.stop).not.toHaveBeenCalled();
  });

  it('relays the manager frames to the Hub', () => {
    const t = setup();
    t.previewSend()!(HUB, {
      type: 'preview-status',
      sessionId: 's1',
      ports: [3000],
      server: 'idle',
      message: null,
      logTail: [],
    });
    expect(t.sent.at(-1)).toMatchObject({
      hubUrl: HUB,
      frame: { type: 'preview-status', ports: [3000] },
    });
  });

  it('round-trips a drive op through Electron main and times out', async () => {
    const t = setup();
    const pending = t.host.drivePreview({
      sessionId: 's1',
      origin: 'http://localhost:3000',
      op: 'screenshot',
      args: {},
    });
    const req = t.sent.at(-1) as { type: string; id: string; origin: string };
    expect(req).toMatchObject({
      type: DESKTOP_RUNNER_IPC_PREVIEW_OP,
      origin: 'http://localhost:3000',
      // The window is bound to the session's Hub so no other Hub can stream it.
      hubUrl: HUB,
    });
    t.host.handleMessage({
      type: DESKTOP_RUNNER_IPC_PREVIEW_RESULT,
      id: req.id,
      result: { ok: true, op: 'screenshot', imageBase64: 'QUJD', url: 'http://localhost:3000/' },
    });
    await expect(pending).resolves.toMatchObject({ ok: true, imageBase64: 'QUJD' });
    await expect(
      t.host.drivePreview({
        sessionId: 's1',
        origin: 'http://localhost:3000',
        op: 'click',
        args: {},
      }),
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining('did not answer') });
  });
});

describe('local runner host devtools ops', () => {
  it("sends the op with the session's Hub and resolves only with its own result", async () => {
    const t = setup();
    const first = t.host.driveDevtools('s1', { op: 'errors', limit: 5 });
    const second = t.host.driveDevtools('s1', { op: 'tabs' }, { expectOrigin: null });
    const [a, b] = t.sent.slice(-2) as Array<{ type: string; id: string; request: unknown }>;
    expect(a).toMatchObject({
      type: DESKTOP_RUNNER_IPC_DEVTOOLS_OP,
      request: { sessionId: 's1', hubUrl: HUB, action: { op: 'errors', limit: 5 } },
    });
    expect(b.request).toMatchObject({ expectOrigin: null });
    expect(a.id).not.toBe(b.id);
    // Answers come back out of order; each resolves its own request.
    t.host.handleMessage({
      type: DESKTOP_RUNNER_IPC_DEVTOOLS_RESULT,
      id: b.id,
      result: { ok: true, tab: null, data: { op: 'tabs', tabs: [] } },
    });
    t.host.handleMessage({
      type: DESKTOP_RUNNER_IPC_DEVTOOLS_RESULT,
      id: a.id,
      result: { ok: false, op: 'errors', code: 'no_window', error: 'no window' },
    });
    await expect(second).resolves.toMatchObject({ ok: true, data: { op: 'tabs' } });
    await expect(first).resolves.toMatchObject({ ok: false, code: 'no_window' });
  });

  it('names no Hub for a session of this server, and times out', async () => {
    const t = setup();
    t.manager.hubUrlOf.mockReturnValue(null);
    const pending = t.host.driveDevtools('local-1', { op: 'tabs' });
    expect((t.sent.at(-1) as { request: { hubUrl: unknown } }).request.hubUrl).toBeNull();
    await expect(pending).resolves.toMatchObject({ ok: false, code: 'timeout' });
  });

  it('rejects a malformed result', async () => {
    const t = setup();
    const pending = t.host.driveDevtools('s1', { op: 'tabs' });
    const req = t.sent.at(-1) as { id: string };
    t.host.handleMessage({ type: DESKTOP_RUNNER_IPC_DEVTOOLS_RESULT, id: req.id, result: 'x' });
    await expect(pending).resolves.toMatchObject({ ok: false, code: 'failed' });
  });
});

describe('local runner host verify requests', () => {
  const reply = (requestId: string) => ({
    type: 'verify-reply',
    requestId,
    sessionId: 's1',
    ok: true,
    evidence: [],
  });
  const lastFrame = (sent: unknown[]) =>
    (sent.at(-1) as { hubUrl: string; frame: { type: string; requestId: string } }) ?? null;

  it('sends to the session Hub and resolves only with that Hub reply', async () => {
    const t = setup();
    expect(t.host.verification.folderOf('s1')).toBe('/w/app');
    const pending = t.host.verification.evidence('s1', []);
    const out = lastFrame(t.sent)!;
    expect(out).toMatchObject({ hubUrl: HUB, frame: { type: 'verify-evidence' } });
    // Same request id from another Hub: ignored.
    t.host.handleMessage({
      type: DESKTOP_RUNNER_IPC_IN,
      hubUrl: 'https://other.example.com',
      hubId: 'x',
      frame: reply(out.frame.requestId),
    });
    t.inbound(reply(out.frame.requestId));
    await expect(pending).resolves.toEqual({ ok: true, evidence: [] });
  });

  it('fails a pending request when its Hub connection ends', async () => {
    const t = setup();
    const pending = t.host.verification.evidence('s1', []);
    t.host.handleMessage({ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: HUB });
    await expect(pending).resolves.toMatchObject({ ok: false });
  });

  it('refuses a session with no Hub on this computer', async () => {
    const t = setup();
    t.manager.hubUrlOf.mockReturnValue(null);
    await expect(t.host.verification.evidence('s1', [])).resolves.toMatchObject({ ok: false });
    expect(t.sent).toHaveLength(0);
  });
});
