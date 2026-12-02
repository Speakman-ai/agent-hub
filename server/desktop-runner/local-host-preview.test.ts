import { describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_RUNNER_IPC_IN,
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
    hubUrlOf: vi.fn((): string | null => HUB),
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
