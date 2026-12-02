import { describe, expect, it, vi } from 'vitest';
import {
  SCREENCAST_FRAME_MAX_BASE64,
  type RunnerToHubFrame,
} from '../shared/utils/desktopRunnerProtocol.js';
import {
  createPreviewScreencaster,
  electronKeyCode,
  toElectronInputEvents,
  type ScreencastWindow,
} from './preview-screencast.js';

const ORIGIN = 'http://localhost:5173';
const HUB = 'https://hub.example.com';

function fakeWindow(opts: { debuggerBusy?: boolean } = {}) {
  let url = `${ORIGIN}/`;
  const listeners: Record<string, Array<(...a: unknown[]) => void>> = {};
  let attached = !!opts.debuggerBusy;
  let image = 'IMG1';
  const commands: string[] = [];
  const dbg = {
    attach: vi.fn(() => {
      attached = true;
    }),
    detach: vi.fn(() => {
      attached = false;
    }),
    isAttached: () => attached,
    sendCommand: vi.fn(async (method: string) => {
      commands.push(method);
      return {};
    }),
    on: (event: string, fn: (...a: unknown[]) => void) => {
      (listeners[event] ??= []).push(fn);
    },
    removeListener: (event: string, fn: (...a: unknown[]) => void) => {
      listeners[event] = (listeners[event] ?? []).filter((f) => f !== fn);
    },
  };
  const wc = {
    debugger: dbg,
    capturePage: vi.fn(async () => {
      const current = image;
      const make = (w: number, h: number) => ({
        isEmpty: () => false,
        getSize: () => ({ width: w, height: h }),
        resize: ({ width }: { width?: number }) =>
          make(width ?? w, Math.round(((width ?? w) * h) / w)),
        toJPEG: () => Buffer.from(current),
      });
      return make(1280, 800);
    }),
    sendInputEvent: vi.fn(),
    insertText: vi.fn(async () => {}),
    getURL: () => url,
    loadURL: vi.fn(async (u: string) => {
      url = u;
    }),
  };
  const win: ScreencastWindow = {
    isDestroyed: () => false,
    getContentSize: () => [1280, 800],
    webContents: wc as unknown as ScreencastWindow['webContents'],
  };
  return {
    win,
    wc,
    dbg,
    commands,
    setImage: (v: string) => (image = v),
    cdpFrame: (data: string, sessionId = 1) => {
      for (const fn of listeners.message ?? [])
        fn({}, 'Page.screencastFrame', {
          data,
          sessionId,
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        });
    },
  };
}

function setup(over: { busy?: boolean; window?: ReturnType<typeof fakeWindow> | null } = {}) {
  let w = over.window === undefined ? fakeWindow() : over.window;
  let busy = over.busy ?? false;
  let clock = 1_000;
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const intervals: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const sent: RunnerToHubFrame[] = [];
  const send = (f: RunnerToHubFrame) => {
    sent.push(f);
    return true;
  };
  const sc = createPreviewScreencaster({
    windowOf: () => (w ? { win: w.win, origin: ORIGIN, hubUrl: HUB } : null),
    isBusy: () => busy,
    now: () => clock,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length - 1;
    },
    clearTimer: () => {},
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms, live: true });
      return intervals.length - 1;
    },
    clearInterval: (h) => {
      intervals[h as number]!.live = false;
    },
    logger: { warn: () => {} },
  });
  const start = (hubUrl = HUB, s = send) =>
    sc.handleHubFrame(
      hubUrl,
      {
        type: 'screencast-start',
        sessionId: 's1',
        remoteProjectId: 'proj',
        maxWidth: 1280,
        maxHeight: 800,
        quality: 60,
      },
      s,
    );
  return {
    sc,
    sent,
    send,
    start,
    timers,
    intervals,
    get w() {
      return w!;
    },
    setWindow: (next: ReturnType<typeof fakeWindow> | null) => (w = next),
    setBusy: (b: boolean) => (busy = b),
    tick: (ms: number) => (clock += ms),
    frames: () => sent.filter((f) => f.type === 'screencast-frame'),
    states: () => sent.filter((f) => f.type === 'screencast-state'),
  };
}

describe('preview screencaster', () => {
  it('waits for the window, then streams CDP frames, acked, rate limited and size capped', () => {
    const t = setup({ window: null });
    t.start();
    expect(t.states().at(-1)).toMatchObject({ status: 'waiting', busy: false });

    t.setWindow(fakeWindow());
    t.sc.windowChanged('s1');
    expect(t.w.dbg.attach).toHaveBeenCalledWith('1.3');
    expect(t.w.commands).toContain('Page.startScreencast');
    expect(t.states().at(-1)).toMatchObject({
      status: 'live',
      url: `${ORIGIN}/`,
      viewport: { width: 1280, height: 800 },
    });

    t.w.cdpFrame('QUJD');
    expect(t.w.commands).toContain('Page.screencastFrameAck');
    expect(t.frames()).toHaveLength(1);
    expect(t.frames()[0]).toMatchObject({
      sessionId: 's1',
      data: 'QUJD',
      viewportWidth: 1280,
      viewportHeight: 800,
    });

    // Inside the 100 ms window at 10 fps: dropped.
    t.tick(50);
    t.w.cdpFrame('REVG');
    expect(t.frames()).toHaveLength(1);
    t.tick(100);
    t.w.cdpFrame('A'.repeat(SCREENCAST_FRAME_MAX_BASE64 + 4));
    expect(t.frames()).toHaveLength(1);
    t.w.cdpFrame('R0hJ');
    expect(t.frames()).toHaveLength(2);
  });

  it('sends the last CDP frame of a burst after the gap, since CDP may not repaint again', () => {
    const t = setup();
    t.start();
    t.w.cdpFrame('QUJD');
    t.tick(10);
    t.w.cdpFrame('REVG');
    t.tick(10);
    t.w.cdpFrame('R0hJ');
    expect(t.frames().map((f) => (f as { data: string }).data)).toEqual(['QUJD']);
    const trailing = t.timers.filter((x) => x.ms !== 2_000);
    expect(trailing).toHaveLength(1);
    // Timed from the first held frame: 100 ms gap minus the 10 ms already passed.
    expect(trailing[0]!.ms).toBe(90);
    t.tick(80);
    trailing[0]!.fn();
    expect(t.frames().map((f) => (f as { data: string }).data)).toEqual(['QUJD', 'R0hJ']);
  });

  it('falls back to capturePage when CDP sends nothing, skipping unchanged images', async () => {
    const t = setup();
    t.start();
    const watchdog = t.timers.at(-1)!;
    watchdog.fn();
    expect(t.w.commands).toContain('Page.stopScreencast');
    expect(t.intervals).toHaveLength(1);
    await vi.waitFor(() => expect(t.frames()).toHaveLength(1));
    t.tick(1000);
    t.intervals[0]!.fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(t.frames()).toHaveLength(1);
    t.w.setImage('IMG2');
    t.tick(1000);
    t.intervals[0]!.fn();
    await vi.waitFor(() => expect(t.frames()).toHaveLength(2));
  });

  it('polls right away when the debugger is taken', async () => {
    const t = setup({ window: fakeWindow({ debuggerBusy: true }) });
    t.start();
    expect(t.w.dbg.attach).not.toHaveBeenCalled();
    expect(t.intervals).toHaveLength(1);
    await vi.waitFor(() => expect(t.frames()).toHaveLength(1));
  });

  it('refuses human input while an agent op runs, and applies it when idle', async () => {
    const t = setup({ busy: true });
    t.start();
    expect(t.states().at(-1)).toMatchObject({ busy: true });
    t.sc.handleHubFrame(
      HUB,
      {
        type: 'screencast-input',
        sessionId: 's1',
        inputId: 'i1',
        input: { kind: 'mouse', type: 'click', x: 10, y: 20 },
      },
      t.send,
    );
    await vi.waitFor(() =>
      expect(t.sent.at(-1)).toMatchObject({
        type: 'screencast-input-result',
        inputId: 'i1',
        ok: false,
        code: 'agent_busy',
      }),
    );
    expect(t.w.wc.sendInputEvent).not.toHaveBeenCalled();

    t.setBusy(false);
    t.sc.windowChanged('s1');
    expect(t.states().at(-1)).toMatchObject({ busy: false });
    t.sc.handleHubFrame(
      HUB,
      {
        type: 'screencast-input',
        sessionId: 's1',
        inputId: 'i2',
        input: { kind: 'mouse', type: 'click', x: 10, y: 20 },
      },
      t.send,
    );
    t.sc.handleHubFrame(
      HUB,
      {
        type: 'screencast-input',
        sessionId: 's1',
        inputId: 'i3',
        input: { kind: 'text', text: 'hi' },
      },
      t.send,
    );
    await vi.waitFor(() =>
      expect(t.sent.filter((f) => f.type === 'screencast-input-result' && f.ok)).toHaveLength(2),
    );
    expect(t.w.wc.sendInputEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mouseDown', x: 10, y: 20, button: 'left' }),
    );
    expect(t.w.wc.insertText).toHaveBeenCalledWith('hi');
  });

  it('keeps human navigation on the pinned origin', async () => {
    const t = setup();
    t.start();
    const nav = (inputId: string, url: string) =>
      t.sc.handleHubFrame(
        HUB,
        { type: 'screencast-navigate', sessionId: 's1', inputId, url },
        t.send,
      );
    nav('n1', 'https://example.com/');
    nav('n2', `${ORIGIN}/settings`);
    nav('n3', '/about');
    await vi.waitFor(() =>
      expect(t.sent.filter((f) => f.type === 'screencast-input-result')).toHaveLength(3),
    );
    const results = t.sent.filter((f) => f.type === 'screencast-input-result');
    expect(results.find((r) => r.inputId === 'n1')).toMatchObject({ ok: false, code: 'refused' });
    expect(results.find((r) => r.inputId === 'n2')).toMatchObject({ ok: true });
    expect(t.w.wc.loadURL).toHaveBeenCalledWith(`${ORIGIN}/settings`);
    expect(t.w.wc.loadURL).toHaveBeenCalledWith(`${ORIGIN}/about`);
    expect(t.w.wc.loadURL).not.toHaveBeenCalledWith('https://example.com/');
  });

  it('stops capturing on stop and when the Hub goes away', () => {
    const t = setup();
    t.start();
    t.sc.handleHubFrame(HUB, { type: 'screencast-stop', sessionId: 's1' }, t.send);
    expect(t.w.commands).toContain('Page.stopScreencast');
    expect(t.sc.watching()).toEqual([]);

    t.start();
    expect(t.sc.watching()).toEqual(['s1']);
    t.sc.hubClosed(HUB);
    expect(t.sc.watching()).toEqual([]);
    // A frame after stop goes nowhere.
    const before = t.frames().length;
    t.w.cdpFrame('QUJD');
    expect(t.frames()).toHaveLength(before);
  });

  it('never shows or drives a window to a Hub that does not own it, even with nobody watching', async () => {
    const t = setup();
    const OTHER = 'https://other.example.com';
    const other: RunnerToHubFrame[] = [];
    const sendOther = (f: RunnerToHubFrame) => {
      other.push(f);
      return true;
    };
    // The window belongs to HUB; OTHER subscribes first, with no HUB viewer.
    t.start(OTHER, sendOther);
    expect(other.at(-1)).toMatchObject({ type: 'screencast-state', status: 'waiting', url: null });
    expect(t.w.dbg.attach).not.toHaveBeenCalled();
    expect(t.intervals).toHaveLength(0);

    t.sc.handleHubFrame(
      OTHER,
      {
        type: 'screencast-input',
        sessionId: 's1',
        inputId: 'i1',
        input: { kind: 'mouse', type: 'click', x: 1, y: 1 },
      },
      sendOther,
    );
    t.sc.handleHubFrame(
      OTHER,
      { type: 'screencast-navigate', sessionId: 's1', inputId: 'n1', url: `${ORIGIN}/x` },
      sendOther,
    );
    await vi.waitFor(() =>
      expect(other.filter((f) => f.type === 'screencast-input-result')).toHaveLength(2),
    );
    for (const r of other.filter((f) => f.type === 'screencast-input-result')) {
      expect(r).toMatchObject({ ok: false, code: 'no_browser' });
    }
    expect(t.w.wc.sendInputEvent).not.toHaveBeenCalled();
    expect(t.w.wc.loadURL).not.toHaveBeenCalled();

    // The owner still streams normally alongside, and OTHER gets none of it.
    t.start();
    t.sc.windowChanged('s1');
    t.w.cdpFrame('QUJD');
    expect(t.frames()).toHaveLength(1);
    expect(other.some((f) => f.type === 'screencast-frame')).toBe(false);
  });

  it('refuses input for a session that is not streaming', async () => {
    const t = setup();
    t.sc.handleHubFrame(
      HUB,
      {
        type: 'screencast-input',
        sessionId: 's1',
        inputId: 'i1',
        input: { kind: 'key', type: 'press', key: 'a' },
      },
      t.send,
    );
    expect(t.sent.at(-1)).toMatchObject({ ok: false, code: 'no_browser' });
    expect(t.w.wc.sendInputEvent).not.toHaveBeenCalled();
  });
});

describe('pane input translation', () => {
  it('maps DOM keys to Electron key codes', () => {
    expect(electronKeyCode('Enter')).toBe('Return');
    expect(electronKeyCode('ArrowLeft')).toBe('Left');
    expect(electronKeyCode('a')).toBe('a');
    expect(electronKeyCode('F5')).toBe('F5');
    expect(electronKeyCode('Unidentified')).toBeNull();
  });

  it('turns a key press into down, char and up, and flips wheel deltas', () => {
    expect(toElectronInputEvents({ kind: 'key', type: 'press', key: 'a' })).toEqual([
      { type: 'keyDown', keyCode: 'a', modifiers: [] },
      { type: 'char', keyCode: 'a', modifiers: [] },
      { type: 'keyUp', keyCode: 'a', modifiers: [] },
    ]);
    expect(
      toElectronInputEvents({ kind: 'key', type: 'press', key: 'a', modifiers: { ctrl: true } }),
    ).toEqual([
      { type: 'keyDown', keyCode: 'a', modifiers: ['control'] },
      { type: 'keyUp', keyCode: 'a', modifiers: ['control'] },
    ]);
    expect(toElectronInputEvents({ kind: 'wheel', x: 1, y: 2, deltaX: 0, deltaY: 120 })).toEqual([
      { type: 'mouseWheel', x: 1, y: 2, deltaX: -0, deltaY: -120 },
    ]);
  });
});
