/**
 * Streams a desktop-run session's hidden preview window to the Hub's Agent
 * browser pane, and applies the pane's human input to it.
 *
 * The Hub asks with `screencast-start` while a pane is open and
 * `screencast-stop` when the last one closes; nothing is captured otherwise.
 * Capture prefers CDP `Page.startScreencast` through `webContents.debugger`,
 * which only sends frames when the page repaints. A hidden window may not
 * produce screencast frames at all, so when none arrives in time (or the
 * debugger is taken, e.g. by DevTools) it falls back to a throttled
 * `capturePage` loop that skips unchanged images. Frames over the protocol's
 * size cap are dropped, and at most `maxFps` are sent.
 *
 * Human input is refused while an agent preview op runs in the window, and
 * navigation stays on the window's pinned localhost origin; the driver's
 * request and navigation guards also apply to whatever a click starts.
 */
import {
  SCREENCAST_FRAME_MAX_BASE64,
  type RunnerToHubFrame,
  type ScreencastInputErrorCode,
  type ScreencastViewerInput,
} from '../shared/utils/desktopRunnerProtocol.js';
import type { HubScreencastFrame, RunnerScreencastHandler } from './desktop-runner.js';

interface ImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(opts: { width?: number; height?: number }): ImageLike;
  toJPEG(quality: number): Buffer;
}

interface DebuggerLike {
  attach(protocolVersion?: string): void;
  detach(): void;
  isAttached(): boolean;
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: 'message', fn: (event: unknown, method: string, params: unknown) => void): unknown;
  on(event: 'detach', fn: () => void): unknown;
  removeListener(event: 'message' | 'detach', fn: (...args: never[]) => void): unknown;
}

/** The slice of a preview BrowserWindow the screencaster uses. */
export interface ScreencastWindow {
  isDestroyed(): boolean;
  getContentSize(): number[];
  webContents: {
    debugger: DebuggerLike;
    capturePage(): Promise<ImageLike>;
    sendInputEvent(event: Record<string, unknown>): void;
    insertText(text: string): Promise<void>;
    getURL(): string;
    loadURL(url: string): Promise<void>;
  };
}

export interface PreviewScreencastDeps {
  /** The session's window, its pinned origin and the Hub whose agent opened it. */
  windowOf(
    sessionId: string,
  ): { win: ScreencastWindow; origin: string; hubUrl: string | null } | null;
  isBusy(sessionId: string): boolean;
  maxFps?: number;
  /** Poll period of the capturePage fallback. */
  pollMs?: number;
  /** How long to wait for a first CDP frame before falling back. */
  cdpFirstFrameMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
  logger?: { warn: (m: string) => void };
}

interface Capture {
  win: ScreencastWindow;
  stop(): void;
}

interface Sub {
  hubUrl: string;
  sessionId: string;
  send: (frame: RunnerToHubFrame) => boolean;
  maxWidth: number;
  maxHeight: number;
  quality: number;
  capture: Capture | null;
  lastFrameAt: number;
  lastState: string;
  lastUrl: string | null;
  /** The newest frame held back by the rate limit, sent when the gap ends. */
  trailing: { data: string; size: Size; viewport: Size | null } | null;
  trailingTimer: unknown;
}

type Size = { width: number; height: number };

const subKey = (hubUrl: string, sessionId: string) => `${hubUrl}\n${sessionId}`;

export const AGENT_BUSY_INPUT_MESSAGE =
  'The agent is driving the preview right now. Wait for its step to finish.';

const MODIFIER_NAMES = { alt: 'alt', ctrl: 'control', meta: 'meta', shift: 'shift' } as const;

/** DOM `KeyboardEvent.key` to an Electron accelerator key code. */
const KEY_CODES: Record<string, string> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Enter: 'Return',
  Escape: 'Escape',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Tab: 'Tab',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Insert: 'Insert',
  ' ': 'Space',
};

export function electronKeyCode(key: string): string | null {
  if (KEY_CODES[key]) return KEY_CODES[key];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) return key;
  // One printable character (a code point, so emoji count as one).
  if ([...key].length === 1) return key;
  return null;
}

/** Electron input events for one pane input; null when it has no equivalent. */
export function toElectronInputEvents(
  input: ScreencastViewerInput,
): Array<Record<string, unknown>> | null {
  switch (input.kind) {
    case 'mouse': {
      const base = { x: Math.round(input.x), y: Math.round(input.y) };
      const button = input.button ?? 'left';
      const clickCount = input.clickCount ?? 1;
      if (input.type === 'move') return [{ type: 'mouseMove', ...base }];
      const down = { type: 'mouseDown', ...base, button, clickCount };
      const up = { type: 'mouseUp', ...base, button, clickCount };
      if (input.type === 'down') return [down];
      if (input.type === 'up') return [up];
      return [down, up];
    }
    case 'wheel':
      // Chromium's wheel deltas point the other way from DOM ones.
      return [
        {
          type: 'mouseWheel',
          x: Math.round(input.x),
          y: Math.round(input.y),
          deltaX: -input.deltaX,
          deltaY: -input.deltaY,
        },
      ];
    case 'key': {
      const keyCode = electronKeyCode(input.key);
      if (!keyCode) return null;
      const modifiers = Object.entries(input.modifiers ?? {})
        .filter(([, on]) => on)
        .map(([name]) => MODIFIER_NAMES[name as keyof typeof MODIFIER_NAMES]);
      const down = { type: 'keyDown', keyCode, modifiers };
      const up = { type: 'keyUp', keyCode, modifiers };
      const printable = [...input.key].length === 1 && !modifiers.some((m) => m !== 'shift');
      if (input.type === 'down') return [down];
      if (input.type === 'up') return [up];
      return printable ? [down, { type: 'char', keyCode, modifiers }, up] : [down, up];
    }
    case 'text':
      return null;
  }
}

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

export function createPreviewScreencaster(deps: PreviewScreencastDeps) {
  const maxFps = deps.maxFps ?? 10;
  const pollMs = deps.pollMs ?? 500;
  const cdpFirstFrameMs = deps.cdpFirstFrameMs ?? 2_000;
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  const setIntervalFn = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = deps.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout));
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  const subs = new Map<string, Sub>();
  let oversizeWarned = false;

  function currentUrl(win: ScreencastWindow): string | null {
    try {
      return win.webContents.getURL() || null;
    } catch {
      return null;
    }
  }

  function viewportOf(win: ScreencastWindow): { width: number; height: number } | null {
    try {
      const [width, height] = win.getContentSize();
      return width && height ? { width, height } : null;
    } catch {
      return null;
    }
  }

  /**
   * The session's window when it belongs to `hubUrl`, else null. Every path
   * that shows or drives a window goes through here, so a Hub never sees or
   * touches another Hub's session window, whatever it subscribed to.
   */
  function ownedWindow(hubUrl: string, sessionId: string) {
    const target = deps.windowOf(sessionId);
    if (!target || target.win.isDestroyed() || target.hubUrl !== hubUrl) return null;
    return target;
  }

  function sendState(sub: Sub, force = false) {
    const target = ownedWindow(sub.hubUrl, sub.sessionId);
    const live = !!target && !target.win.isDestroyed();
    const url = live ? currentUrl(target.win) : null;
    const viewport = live ? viewportOf(target.win) : null;
    const busy = deps.isBusy(sub.sessionId);
    const status = live ? 'live' : 'waiting';
    const key = JSON.stringify([status, url, viewport, busy]);
    if (!force && key === sub.lastState) return;
    sub.lastState = key;
    sub.lastUrl = url;
    sub.send({ type: 'screencast-state', sessionId: sub.sessionId, status, url, viewport, busy });
  }

  function emitFrame(
    sub: Sub,
    data: string,
    size: { width: number; height: number },
    viewport: { width: number; height: number } | null,
  ) {
    if (data.length > SCREENCAST_FRAME_MAX_BASE64) {
      if (!oversizeWarned) {
        oversizeWarned = true;
        logger.warn('[preview-screencast] dropping frames over the size cap');
      }
      return;
    }
    const gap = 1000 / maxFps;
    const at = now();
    if (sub.lastFrameAt && at - sub.lastFrameAt < gap) {
      // CDP may not repaint again, so the last frame in a burst is kept and sent late.
      sub.trailing = { data, size, viewport };
      if (sub.trailingTimer === null) {
        sub.trailingTimer = setTimer(
          () => {
            sub.trailingTimer = null;
            const t = sub.trailing;
            sub.trailing = null;
            if (t && subs.get(subKey(sub.hubUrl, sub.sessionId)) === sub)
              emitFrame(sub, t.data, t.size, t.viewport);
          },
          Math.max(1, gap - (at - sub.lastFrameAt)),
        );
      }
      return;
    }
    sub.lastFrameAt = at;
    sub.trailing = null;
    const target = ownedWindow(sub.hubUrl, sub.sessionId);
    const url = target ? currentUrl(target.win) : null;
    if (url !== sub.lastUrl) sendState(sub);
    const vp = viewport ?? (target ? viewportOf(target.win) : null) ?? size;
    sub.send({
      type: 'screencast-frame',
      sessionId: sub.sessionId,
      data,
      width: Math.max(1, Math.round(size.width)),
      height: Math.max(1, Math.round(size.height)),
      viewportWidth: Math.max(1, Math.round(vp.width)),
      viewportHeight: Math.max(1, Math.round(vp.height)),
      url,
    });
  }

  /** capturePage loop: works for hidden windows, sends only changed images. */
  function startPolling(sub: Sub, win: ScreencastWindow): () => void {
    let last = '';
    let running = false;
    let stopped = false;
    const tick = async () => {
      if (running || stopped || win.isDestroyed()) return;
      running = true;
      try {
        let image = await win.webContents.capturePage();
        if (stopped || image.isEmpty()) return;
        const size = image.getSize();
        const scale = Math.min(1, sub.maxWidth / size.width, sub.maxHeight / size.height);
        if (scale < 1) {
          image = image.resize({ width: Math.max(1, Math.floor(size.width * scale)) });
        }
        const data = image.toJPEG(sub.quality).toString('base64');
        if (data === last) return;
        last = data;
        emitFrame(sub, data, image.getSize(), viewportOf(win));
      } catch {
        /* window closing or not painted yet; try again next tick */
      } finally {
        running = false;
      }
    };
    const handle = setIntervalFn(() => void tick(), pollMs);
    void tick();
    return () => {
      stopped = true;
      clearIntervalFn(handle);
    };
  }

  function startCapture(sub: Sub) {
    stopCapture(sub);
    const target = ownedWindow(sub.hubUrl, sub.sessionId);
    if (!target) return;
    const { win } = target;
    const dbg = win.webContents.debugger;
    let stopPoll: (() => void) | null = null;
    let fallbackTimer: unknown = null;
    let ownsDebugger = false;
    let gotFrame = false;
    const fallback = () => {
      if (stopPoll || capture.stopped) return;
      stopCdp();
      stopPoll = startPolling(sub, win);
    };
    const onMessage = (_e: unknown, method: string, params: unknown) => {
      if (method !== 'Page.screencastFrame' || capture.stopped) return;
      const p = params as {
        data?: string;
        sessionId?: number;
        metadata?: { deviceWidth?: number; deviceHeight?: number };
      };
      if (typeof p.sessionId === 'number') {
        void dbg.sendCommand('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
      }
      if (typeof p.data !== 'string') return;
      gotFrame = true;
      const vp =
        p.metadata?.deviceWidth && p.metadata.deviceHeight
          ? { width: p.metadata.deviceWidth, height: p.metadata.deviceHeight }
          : viewportOf(win);
      // CDP scales to fit maxWidth/maxHeight; the image keeps the viewport's aspect.
      const base = vp ?? { width: sub.maxWidth, height: sub.maxHeight };
      const scale = Math.min(1, sub.maxWidth / base.width, sub.maxHeight / base.height);
      emitFrame(sub, p.data, { width: base.width * scale, height: base.height * scale }, vp);
    };
    const onDetach = () => {
      ownsDebugger = false;
      fallback();
    };
    const stopCdp = () => {
      if (fallbackTimer !== null) clearTimer(fallbackTimer);
      fallbackTimer = null;
      dbg.removeListener('message', onMessage as never);
      dbg.removeListener('detach', onDetach as never);
      if (!ownsDebugger) return;
      ownsDebugger = false;
      void dbg
        .sendCommand('Page.stopScreencast')
        .catch(() => {})
        .finally(() => {
          try {
            dbg.detach();
          } catch {
            /* already gone */
          }
        });
    };
    const capture: Capture & { stopped: boolean } = {
      win,
      stopped: false,
      stop() {
        capture.stopped = true;
        stopCdp();
        stopPoll?.();
        stopPoll = null;
      },
    };
    sub.capture = capture;
    try {
      if (dbg.isAttached()) throw new Error('debugger in use');
      dbg.attach('1.3');
      ownsDebugger = true;
      dbg.on('message', onMessage);
      dbg.on('detach', onDetach);
      dbg
        .sendCommand('Page.startScreencast', {
          format: 'jpeg',
          quality: sub.quality,
          maxWidth: sub.maxWidth,
          maxHeight: sub.maxHeight,
        })
        .catch(() => fallback());
      fallbackTimer = setTimer(() => {
        fallbackTimer = null;
        if (!gotFrame) fallback();
      }, cdpFirstFrameMs);
    } catch {
      fallback();
    }
  }

  function stopCapture(sub: Sub) {
    sub.capture?.stop();
    sub.capture = null;
    if (sub.trailingTimer !== null) clearTimer(sub.trailingTimer);
    sub.trailingTimer = null;
    sub.trailing = null;
  }

  /** Bring a subscription in line with its window: start, restart or stop capture. */
  function sync(sub: Sub) {
    const target = ownedWindow(sub.hubUrl, sub.sessionId);
    if (!target) stopCapture(sub);
    else if (!sub.capture || sub.capture.win !== target.win) startCapture(sub);
    sendState(sub);
  }

  function inputResult(
    sub: { send: (f: RunnerToHubFrame) => boolean },
    sessionId: string,
    inputId: string,
    r:
      | { ok: true; url?: string | null }
      | { ok: false; code: ScreencastInputErrorCode; message: string },
  ) {
    sub.send({ type: 'screencast-input-result', sessionId, inputId, ...r });
  }

  async function applyInput(
    hubUrl: string,
    sessionId: string,
    input: ScreencastViewerInput,
  ): Promise<{ ok: true } | { ok: false; code: ScreencastInputErrorCode; message: string }> {
    const target = ownedWindow(hubUrl, sessionId);
    if (!target)
      return { ok: false, code: 'no_browser', message: 'The preview window is not open.' };
    if (deps.isBusy(sessionId)) {
      return { ok: false, code: 'agent_busy', message: AGENT_BUSY_INPUT_MESSAGE };
    }
    const wc = target.win.webContents;
    try {
      if (input.kind === 'text') {
        await wc.insertText(input.text);
        return { ok: true };
      }
      const events = toElectronInputEvents(input);
      if (!events) {
        return {
          ok: false,
          code: 'unsupported',
          message: `Key "${input.kind === 'key' ? input.key : ''}" is not supported.`,
        };
      }
      for (const ev of events) wc.sendInputEvent(ev);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        code: 'input_failed',
        message: (err as Error)?.message || 'Input failed.',
      };
    }
  }

  async function navigate(
    hubUrl: string,
    sessionId: string,
    url: string,
  ): Promise<
    | { ok: true; url: string | null }
    | { ok: false; code: ScreencastInputErrorCode; message: string }
  > {
    const target = ownedWindow(hubUrl, sessionId);
    if (!target)
      return { ok: false, code: 'no_browser', message: 'The preview window is not open.' };
    if (deps.isBusy(sessionId)) {
      return { ok: false, code: 'agent_busy', message: AGENT_BUSY_INPUT_MESSAGE };
    }
    const raw = url.trim();
    const full = raw.startsWith('/') && !raw.startsWith('//') ? `${target.origin}${raw}` : raw;
    if (!sameOrigin(full, target.origin)) {
      return {
        ok: false,
        code: 'refused',
        message: `The preview browser stays on ${target.origin}. Open other sites in your own browser.`,
      };
    }
    try {
      await target.win.webContents.loadURL(full);
      return { ok: true, url: currentUrl(target.win) };
    } catch (err) {
      return {
        ok: false,
        code: 'refused',
        message: (err as Error)?.message || 'Navigation failed.',
      };
    }
  }

  const handler: RunnerScreencastHandler & {
    /** The driver opened or closed a window, or an agent op started or ended. */
    windowChanged(sessionId: string): void;
    stopAll(): void;
    /** Subscribed session ids (tests and diagnostics). */
    watching(): string[];
  } = {
    handleHubFrame(hubUrl: string, frame: HubScreencastFrame, send) {
      // Keyed by Hub: each Hub's subscription only ever sees windows it owns.
      const key = subKey(hubUrl, frame.sessionId);
      const existing = subs.get(key);
      const notStreaming = (inputId: string) =>
        inputResult({ send }, frame.sessionId, inputId, {
          ok: false,
          code: 'no_browser',
          message: 'The preview is not streaming.',
        });
      switch (frame.type) {
        case 'screencast-start': {
          if (existing) stopCapture(existing);
          const sub: Sub = {
            hubUrl,
            sessionId: frame.sessionId,
            send,
            maxWidth: frame.maxWidth,
            maxHeight: frame.maxHeight,
            quality: frame.quality,
            capture: null,
            lastFrameAt: 0,
            lastState: '',
            lastUrl: null,
            trailing: null,
            trailingTimer: null,
          };
          subs.set(key, sub);
          sync(sub);
          return;
        }
        case 'screencast-stop':
          if (existing) {
            stopCapture(existing);
            subs.delete(key);
          }
          return;
        case 'screencast-input':
          if (!existing) return notStreaming(frame.inputId);
          void applyInput(hubUrl, frame.sessionId, frame.input).then((r) =>
            inputResult({ send }, frame.sessionId, frame.inputId, r),
          );
          return;
        case 'screencast-navigate':
          if (!existing) return notStreaming(frame.inputId);
          void navigate(hubUrl, frame.sessionId, frame.url).then((r) => {
            inputResult({ send }, frame.sessionId, frame.inputId, r);
            const sub = subs.get(key);
            if (sub) sendState(sub);
          });
          return;
      }
    },
    hubClosed(hubUrl: string) {
      for (const [k, sub] of [...subs]) {
        if (sub.hubUrl !== hubUrl) continue;
        stopCapture(sub);
        subs.delete(k);
      }
    },
    windowChanged(sessionId: string) {
      for (const sub of [...subs.values()]) if (sub.sessionId === sessionId) sync(sub);
    },
    stopAll() {
      for (const sub of subs.values()) stopCapture(sub);
      subs.clear();
    },
    watching: () => [...subs.values()].map((sub) => sub.sessionId),
  };
  return handler;
}

export type PreviewScreencaster = ReturnType<typeof createPreviewScreencaster>;
