import { describe, expect, it, vi } from 'vitest';
import type {
  DesktopRunnerCapability,
  HubToRunnerFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { AgentPaneBrowserSource } from '../agent-pane-screencast.js';
import type { ScreencastFrame, ScreencastState } from '../browser-screencast.js';
import {
  createDesktopPreviewScreencast,
  DESKTOP_SCREENCAST_AGENT_BUSY_MESSAGE,
  routeDesktopRunBrowserSource,
} from './hub-screencast.js';
import { DesktopRunnerRegistry, type RunnerRegistration } from './registry.js';

const OWNER = 'u1';
const MACHINE = 'm1';

function session(id: string, machine: string | null = MACHINE) {
  return {
    id,
    runner_kind: machine ? 'desktop' : null,
    runner_machine_id: machine,
    runner_machine_name: machine ? 'Ana Mac' : null,
    deleted_at: null,
  };
}

function connect(
  registry: DesktopRunnerRegistry,
  opts: { capabilities?: DesktopRunnerCapability[]; userId?: string; machineId?: string } = {},
) {
  const sent: HubToRunnerFrame[] = [];
  const reg: RunnerRegistration = registry.register(
    {
      userId: opts.userId ?? OWNER,
      machineId: opts.machineId ?? MACHINE,
      machineName: 'Ana Mac',
      appVersion: '1.0.0',
      folders: [{ remoteProjectId: 'proj', folderName: 'proj' }],
      capabilities: opts.capabilities ?? ['preview', 'preview-screencast', 'preview-verify'],
    },
    {
      send: (f) => {
        sent.push(f);
        return true;
      },
      close: () => {},
    },
  );
  return { sent, reg };
}

function setup(opts: { capabilities?: DesktopRunnerCapability[] } = {}) {
  const registry = new DesktopRunnerRegistry();
  let clock = 0;
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const sc = createDesktopPreviewScreencast({
    setTimer: (fn, ms) => {
      timers.push({ fn, ms, cleared: false });
      return timers.length - 1;
    },
    clearTimer: (h) => {
      timers[h as number]!.cleared = true;
    },
    registry,
    getSession: (id) => (id === 'web-1' ? session(id, null) : session(id)) as never,
    ownerOf: () => OWNER,
    projectIdOf: () => 'proj',
    inputTimeoutMs: 50,
    now: () => clock,
  });
  const runner = connect(registry, opts);
  const states: ScreencastState[] = [];
  const frames: ScreencastFrame[] = [];
  const viewer = (id = 'v1') => ({
    id,
    onState: (s: ScreencastState) => states.push(s),
    onFrame: (f: ScreencastFrame) => frames.push(f),
  });
  return {
    registry,
    sc,
    runner,
    states,
    frames,
    viewer,
    timers,
    tick: (ms: number) => (clock += ms),
  };
}

const live = {
  type: 'screencast-state' as const,
  sessionId: 's1',
  status: 'live' as const,
  url: 'http://localhost:5173/',
  viewport: { width: 1280, height: 800 },
  busy: false,
};

const frame = (data = 'QUJD') => ({
  type: 'screencast-frame' as const,
  sessionId: 's1',
  data,
  width: 1280,
  height: 800,
  viewportWidth: 1280,
  viewportHeight: 800,
  url: 'http://localhost:5173/',
});

describe('desktop preview screencast (Hub)', () => {
  it("streams the machine's script browser while it is live, then falls back to the preview", async () => {
    const t = setup();
    t.sc.attach('s1', t.viewer());
    expect(t.runner.sent[0]).toMatchObject({ type: 'screencast-start', script: true });
    t.runner.reg.handleFrame({ ...live, busy: true });
    expect(t.states.at(-1)?.surface).toBe('preview');

    t.runner.reg.handleFrame({
      ...live,
      url: 'http://localhost:4200/series/3',
      viewport: null,
      surface: 'script',
    });
    expect(t.states.at(-1)).toEqual({
      status: 'live',
      url: 'http://localhost:4200/series/3',
      viewport: null,
      surface: 'script',
    });
    // While the script shows, preview frames are dropped and script frames pass.
    t.runner.reg.handleFrame(frame('UFJF'));
    t.runner.reg.handleFrame({ ...frame('U0NS'), surface: 'script' });
    expect(t.frames.map((f) => f.data)).toEqual(['U0NS']);

    // A busy preview does not block input to the script, which is addressed to it.
    expect(t.sc.isAgentDriving('s1')).toBe(false);
    const pending = t.sc.input('s1', { kind: 'text', text: 'a' });
    const sentInput = t.runner.sent.find((f) => f.type === 'screencast-input');
    expect(sentInput).toMatchObject({ surface: 'script' });
    t.runner.reg.handleFrame({
      type: 'screencast-input-result',
      sessionId: 's1',
      inputId: (sentInput as { inputId: string }).inputId,
      ok: true,
    });
    await expect(pending).resolves.toEqual({ ok: true });
    await expect(t.sc.navigate('s1', 'http://localhost:4200/')).resolves.toMatchObject({
      ok: false,
      code: 'refused',
    });

    // The script browser closes: the pane is back on the preview window.
    t.runner.reg.handleFrame({
      ...live,
      status: 'closed',
      url: null,
      viewport: null,
      surface: 'script',
    });
    expect(t.states.at(-1)).toMatchObject({ status: 'live', surface: 'preview' });
    expect(t.sc.isAgentDriving('s1')).toBe(true);
  });

  it('starts on the first viewer, stops after the last, and relays frames as the preview surface', () => {
    const t = setup();
    const detach1 = t.sc.attach('s1', t.viewer('v1'));
    const detach2 = t.sc.attach('s1', t.viewer('v2'));
    expect(t.runner.sent.filter((f) => f.type === 'screencast-start')).toHaveLength(1);
    expect(t.runner.sent[0]).toMatchObject({
      type: 'screencast-start',
      sessionId: 's1',
      remoteProjectId: 'proj',
    });
    expect(t.states.at(-1)).toMatchObject({ status: 'waiting' });

    t.runner.reg.handleFrame(live);
    expect(t.states.at(-1)).toEqual({
      status: 'live',
      url: 'http://localhost:5173/',
      viewport: { width: 1280, height: 800 },
      surface: 'preview',
    });
    t.runner.reg.handleFrame(frame());
    expect(t.frames).toHaveLength(2);

    detach1();
    expect(t.runner.sent.some((f) => f.type === 'screencast-stop')).toBe(false);
    detach2();
    expect(t.runner.sent.at(-1)).toEqual({ type: 'screencast-stop', sessionId: 's1' });
    // Nobody is watching: late frames go nowhere.
    t.runner.reg.handleFrame(frame());
    expect(t.frames).toHaveLength(2);
  });

  it('caps the frame rate and ignores frames from another machine or user', () => {
    const t = setup();
    t.sc.attach('s1', t.viewer());
    t.runner.reg.handleFrame(live);
    t.tick(1000);
    t.runner.reg.handleFrame(frame('QUJD'));
    t.tick(20);
    t.runner.reg.handleFrame(frame('REVG'));
    expect(t.frames.map((f) => f.data)).toEqual(['QUJD']);
    t.tick(200);
    const other = connect(t.registry, { machineId: 'm2' });
    other.reg.handleFrame(frame('R0hJ'));
    const stranger = connect(t.registry, { userId: 'u2' });
    stranger.reg.handleFrame(frame('R0hJ'));
    expect(t.frames).toHaveLength(1);
    t.runner.reg.handleFrame(frame('SktM'));
    expect(t.frames.map((f) => f.data)).toEqual(['QUJD', 'SktM']);
  });

  it('delivers the last frame of a burst after the rate-limit gap', () => {
    const t = setup();
    t.sc.attach('s1', t.viewer());
    t.runner.reg.handleFrame(live);
    t.tick(1000);
    t.runner.reg.handleFrame(frame('QUJD'));
    t.tick(10);
    t.runner.reg.handleFrame(frame('REVG'));
    t.tick(10);
    t.runner.reg.handleFrame(frame('R0hJ'));
    // The machine sends nothing more: the newest held frame still reaches the pane.
    expect(t.frames.map((f) => f.data)).toEqual(['QUJD']);
    expect(t.timers).toHaveLength(1);
    expect(t.timers[0]!.ms).toBe(90);
    t.tick(90);
    t.timers[0]!.fn();
    expect(t.frames.map((f) => f.data)).toEqual(['QUJD', 'R0hJ']);
  });

  it('drops a held frame when the stream stops', () => {
    const t = setup();
    const detach = t.sc.attach('s1', t.viewer());
    t.runner.reg.handleFrame(live);
    t.tick(1000);
    t.runner.reg.handleFrame(frame('QUJD'));
    t.tick(10);
    t.runner.reg.handleFrame(frame('REVG'));
    detach();
    expect(t.timers[0]!.cleared).toBe(true);
    t.timers[0]!.fn();
    expect(t.frames.map((f) => f.data)).toEqual(['QUJD']);
  });

  it('closes the pane for an app too old to stream', () => {
    const t = setup({ capabilities: ['preview'] });
    t.sc.attach('s1', t.viewer());
    expect(t.runner.sent).toHaveLength(0);
    expect(t.states.at(-1)).toMatchObject({ status: 'closed' });
  });

  it('waits while the machine is offline and restarts when it reconnects', () => {
    const t = setup();
    t.runner.reg.unregister();
    t.sc.attach('s1', t.viewer());
    expect(t.states.at(-1)).toMatchObject({ status: 'waiting' });
    const again = connect(t.registry);
    expect(again.sent[0]).toMatchObject({ type: 'screencast-start', sessionId: 's1' });
  });

  it('refuses human input while the agent drives, and relays it otherwise', async () => {
    const t = setup();
    const activity = vi.fn();
    t.sc.subscribeActivity(activity);
    t.sc.attach('s1', t.viewer());
    t.runner.reg.handleFrame({ ...live, busy: true });
    expect(activity).toHaveBeenCalledWith('s1');
    expect(t.sc.isAgentDriving('s1')).toBe(true);
    const click = { kind: 'mouse' as const, type: 'click' as const, x: 5, y: 5 };
    expect(await t.sc.input('s1', click)).toEqual({
      ok: false,
      code: 'agent_busy',
      message: DESKTOP_SCREENCAST_AGENT_BUSY_MESSAGE,
    });
    expect(await t.sc.navigate('s1', 'http://localhost:5173/x')).toMatchObject({
      ok: false,
      code: 'agent_busy',
    });
    expect(t.runner.sent.some((f) => f.type === 'screencast-input')).toBe(false);

    t.runner.reg.handleFrame(live);
    const pending = t.sc.input('s1', click);
    const sentInput = t.runner.sent.at(-1) as Extract<
      HubToRunnerFrame,
      { type: 'screencast-input' }
    >;
    expect(sentInput).toMatchObject({ type: 'screencast-input', input: click });
    t.runner.reg.handleFrame({
      type: 'screencast-input-result',
      sessionId: 's1',
      inputId: sentInput.inputId,
      ok: true,
    });
    expect(await pending).toEqual({ ok: true });

    const nav = t.sc.navigate('s1', 'https://example.com/');
    const sentNav = t.runner.sent.at(-1) as Extract<
      HubToRunnerFrame,
      { type: 'screencast-navigate' }
    >;
    t.runner.reg.handleFrame({
      type: 'screencast-input-result',
      sessionId: 's1',
      inputId: sentNav.inputId,
      ok: false,
      code: 'refused',
      message: 'The preview browser stays on http://localhost:5173.',
    });
    expect(await nav).toMatchObject({ ok: false, code: 'refused' });

    // No answer: times out instead of hanging the pane.
    expect(await t.sc.input('s1', click)).toMatchObject({ ok: false, code: 'input_failed' });
  });

  it('routes only desktop-run sessions to the machine', () => {
    const t = setup();
    const base: AgentPaneBrowserSource = {
      attach: vi.fn(() => () => {}),
      input: vi.fn(async () => ({ ok: true as const })),
      navigate: vi.fn(async (_id: string, url: string) => ({ ok: true as const, url })),
      isAgentDriving: vi.fn(() => false),
      subscribeActivity: vi.fn(() => () => {}),
    };
    const routed = routeDesktopRunBrowserSource(base, t.sc);
    routed.attach('web-1', t.viewer());
    expect(base.attach).toHaveBeenCalledTimes(1);
    expect(t.runner.sent).toHaveLength(0);
    routed.attach('s1', t.viewer('v2'));
    expect(base.attach).toHaveBeenCalledTimes(1);
    expect(t.runner.sent[0]).toMatchObject({ type: 'screencast-start' });
  });
});
