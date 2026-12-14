/**
 * Agent browser pane feed for desktop-run sessions.
 *
 * The agent's `preview` tool in these sessions drives a hidden Electron
 * window on the owner's machine, which the Hub's Chromium registry never
 * sees. This module is the pane's browser source for them: the first viewer
 * sends `screencast-start` to the session's machine, which streams the window
 * as `screencast-frame`s and reports `screencast-state` (URL, viewport, and
 * whether an agent op is running); the last viewer sends `screencast-stop`.
 * A runner that reconnects while viewers wait is asked to start again.
 *
 * Human input and URL-bar navigation go back as `screencast-input` /
 * `screencast-navigate` and resolve with the runner's result. Both are
 * refused here while an agent step is in flight, and again on the machine,
 * which also keeps navigation on the preview's localhost origin.
 *
 * The machine also streams the session's script browser (the Chromium the
 * agent's Playwright scripts connect to) as `surface: 'script'` frames, once
 * `screencast-start` says this Hub shows it. The pane shows the script
 * browser while it is live and the preview window otherwise; input follows
 * what is shown, and the script browser has no URL bar.
 *
 * Owner-only: frames are accepted only from the session's machine under its
 * owner, and the pane socket checks the viewer is the owner.
 */
import { randomUUID } from 'node:crypto';
import type {
  RunnerScreencastInputResultFrame,
  ScreencastInputErrorCode,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { SCREENCAST_FRAME_MAX_BASE64 } from '../../shared/utils/desktopRunnerProtocol.js';
import type { AgentPaneBrowserSource } from '../agent-pane-screencast.js';
import {
  SCREENCAST_DEFAULT_MAX_HEIGHT,
  SCREENCAST_DEFAULT_MAX_WIDTH,
  SCREENCAST_DEFAULT_QUALITY,
  SCRIPT_NO_URL_BAR_MESSAGE,
  type BrowserViewerInput,
  type BrowserViewerInputResult,
  type BrowserViewerNavigateResult,
  type ScreencastFrame,
  type ScreencastState,
  type ScreencastViewer,
} from '../browser-screencast.js';
import type { SessionRow } from '../types.js';
import type {
  DesktopRunnerInfo,
  DesktopRunnerRegistry,
  RunnerScreencastFrameUp,
} from './registry.js';
import { desktopRunnerTarget } from './session-runner.js';

type RunnerSessionRow = Pick<
  SessionRow,
  'id' | 'runner_kind' | 'runner_machine_id' | 'runner_machine_name' | 'deleted_at'
>;

/** At most this many frames per second reach the pane, whatever the runner sends. */
export const DESKTOP_SCREENCAST_MAX_FPS = 10;
export const DESKTOP_SCREENCAST_INPUT_TIMEOUT_MS = 10_000;

export const DESKTOP_SCREENCAST_AGENT_BUSY_MESSAGE =
  'The agent is driving the preview right now. Wait for its step to finish.';
export const DESKTOP_SCREENCAST_OFFLINE_MESSAGE =
  'The desktop app running this session is not connected.';
export const DESKTOP_SCREENCAST_UNSUPPORTED_MESSAGE =
  'The desktop app running this session is too old to stream its preview. Update it and try again.';

export interface DesktopScreencastDeps {
  registry: Pick<DesktopRunnerRegistry, 'on' | 'off' | 'sendScreencast'>;
  getSession(sessionId: string): RunnerSessionRow | undefined;
  ownerOf(sessionId: string): string | null;
  /** The Hub project the session belongs to (the runner checks it is linked). */
  projectIdOf(sessionId: string): string | null;
  inputTimeoutMs?: number;
  maxFps?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface PendingInput {
  kind: 'input' | 'navigate';
  resolve: (r: RunnerScreencastInputResultFrame | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Feed {
  sessionId: string;
  owner: string;
  machineId: string;
  projectId: string;
  viewers: Map<string, ScreencastViewer>;
  /** What the pane shows: the script browser while it is live, else the preview window. */
  state: ScreencastState;
  preview: ScreencastState;
  script: ScreencastState;
  frame: ScreencastFrame | null;
  busy: boolean;
  lastFrameAt: number;
  /** The newest frame held back by the rate limit; delivered when the gap ends. */
  trailing: ScreencastFrame | null;
  trailingSurface: 'preview' | 'script';
  trailingTimer: unknown;
  pending: Map<string, PendingInput>;
}

const WAITING: ScreencastState = { status: 'waiting', url: null, viewport: null, surface: null };
const CLOSED: ScreencastState = { status: 'closed', url: null, viewport: null, surface: null };

function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    /* viewer gone */
  }
}

function inputCode(
  code: ScreencastInputErrorCode | undefined,
): Extract<BrowserViewerInputResult, { ok: false }>['code'] {
  if (code === 'no_browser' || code === 'agent_busy' || code === 'unsupported') return code;
  return 'input_failed';
}

function navigateCode(
  code: ScreencastInputErrorCode | undefined,
): Extract<BrowserViewerNavigateResult, { ok: false }>['code'] {
  if (code === 'no_browser' || code === 'agent_busy') return code;
  return 'refused';
}

export function createDesktopPreviewScreencast(deps: DesktopScreencastDeps) {
  const feeds = new Map<string, Feed>();
  const listeners = new Set<(sessionId: string) => void>();
  const inputTimeoutMs = deps.inputTimeoutMs ?? DESKTOP_SCREENCAST_INPUT_TIMEOUT_MS;
  const minFrameGapMs = 1000 / (deps.maxFps ?? DESKTOP_SCREENCAST_MAX_FPS);
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout));

  function deliver(feed: Feed, f: ScreencastFrame) {
    feed.lastFrameAt = now();
    feed.trailing = null;
    feed.frame = f;
    for (const v of feed.viewers.values()) safe(() => v.onFrame(f));
  }

  function clearTrailing(feed: Feed) {
    if (feed.trailingTimer !== null) clearTimer(feed.trailingTimer);
    feed.trailingTimer = null;
    feed.trailing = null;
  }

  function target(sessionId: string): { owner: string; machineId: string } | null {
    const session = deps.getSession(sessionId);
    if (!session || session.deleted_at) return null;
    const t = desktopRunnerTarget(session);
    const owner = t ? deps.ownerOf(sessionId) : null;
    return t && owner ? { owner, machineId: t.machineId } : null;
  }

  function notify(sessionId: string) {
    for (const l of [...listeners]) safe(() => l(sessionId));
  }

  function shown(feed: Feed): 'preview' | 'script' {
    return feed.script.status === 'live' ? 'script' : 'preview';
  }

  /** Update one source's state and show whichever source the pane should. */
  function setState(feed: Feed, state: ScreencastState, which?: 'preview' | 'script') {
    const before = shown(feed);
    if (which !== 'script') feed.preview = state;
    if (which !== 'preview') feed.script = state;
    const now = shown(feed);
    const visible = now === 'script' ? feed.script : feed.preview;
    if (now !== before || visible.status !== 'live') {
      feed.frame = null;
      clearTrailing(feed);
    }
    feed.state = visible;
    for (const v of feed.viewers.values()) safe(() => v.onState(visible));
    if (now !== before) notify(feed.sessionId);
  }

  function setBusy(feed: Feed, busy: boolean) {
    if (feed.busy === busy) return;
    feed.busy = busy;
    notify(feed.sessionId);
  }

  function failPending(feed: Feed) {
    for (const [id, p] of [...feed.pending]) {
      clearTimeout(p.timer);
      feed.pending.delete(id);
      p.resolve(null);
    }
  }

  /** Ask the machine to stream; the state shows why it cannot. */
  function start(feed: Feed) {
    const first = feed.viewers.values().next().value as ScreencastViewer | undefined;
    const sent = deps.registry.sendScreencast(feed.owner, feed.machineId, {
      type: 'screencast-start',
      sessionId: feed.sessionId,
      remoteProjectId: feed.projectId,
      maxWidth: first?.maxWidth ?? SCREENCAST_DEFAULT_MAX_WIDTH,
      maxHeight: first?.maxHeight ?? SCREENCAST_DEFAULT_MAX_HEIGHT,
      quality: first?.quality ?? SCREENCAST_DEFAULT_QUALITY,
      script: true,
    });
    if (sent === 'unsupported' || sent === 'not_linked') setState(feed, CLOSED);
    else if (sent === 'offline') setState(feed, WAITING);
  }

  function stop(feed: Feed) {
    feeds.delete(feed.sessionId);
    clearTrailing(feed);
    failPending(feed);
    setBusy(feed, false);
    deps.registry.sendScreencast(feed.owner, feed.machineId, {
      type: 'screencast-stop',
      sessionId: feed.sessionId,
    });
  }

  const onScreencast = ({
    userId,
    machineId,
    frame,
  }: {
    userId: string;
    machineId: string;
    frame: RunnerScreencastFrameUp;
  }) => {
    const feed = feeds.get(frame.sessionId);
    // Only the session's own machine, under its owner, and only while watched.
    if (!feed || feed.owner !== userId || feed.machineId !== machineId) return;
    switch (frame.type) {
      case 'screencast-state': {
        const which = frame.surface === 'script' ? 'script' : 'preview';
        if (which === 'preview') setBusy(feed, frame.busy);
        setState(
          feed,
          {
            status: frame.status,
            url: frame.url,
            viewport: frame.viewport,
            surface: frame.status === 'live' ? which : null,
          },
          which,
        );
        return;
      }
      case 'screencast-frame': {
        if (feed.state.status !== 'live') return;
        if ((frame.surface === 'script' ? 'script' : 'preview') !== shown(feed)) return;
        if (frame.data.length > SCREENCAST_FRAME_MAX_BASE64) return;
        const f: ScreencastFrame = {
          data: frame.data,
          width: frame.width,
          height: frame.height,
          viewportWidth: frame.viewportWidth,
          viewportHeight: frame.viewportHeight,
          url: frame.url,
        };
        const at = now();
        const wait = feed.lastFrameAt ? minFrameGapMs - (at - feed.lastFrameAt) : 0;
        if (wait <= 0) {
          deliver(feed, f);
          return;
        }
        // Keep the newest frame of a burst: it may be the last repaint the machine sends.
        feed.trailing = f;
        feed.trailingSurface = shown(feed);
        if (feed.trailingTimer === null) {
          feed.trailingTimer = setTimer(() => {
            feed.trailingTimer = null;
            const t = feed.trailing;
            if (
              t &&
              feeds.get(feed.sessionId) === feed &&
              feed.state.status === 'live' &&
              feed.trailingSurface === shown(feed)
            ) {
              deliver(feed, t);
            }
          }, wait);
        }
        return;
      }
      case 'screencast-input-result': {
        const p = feed.pending.get(frame.inputId);
        if (!p) return;
        feed.pending.delete(frame.inputId);
        clearTimeout(p.timer);
        p.resolve(frame);
        return;
      }
    }
  };

  const onConnect = (info: DesktopRunnerInfo) => {
    for (const feed of feeds.values()) {
      if (feed.owner === info.userId && feed.machineId === info.machineId) start(feed);
    }
  };

  const onDisconnect = (info: DesktopRunnerInfo) => {
    for (const feed of feeds.values()) {
      if (feed.owner !== info.userId || feed.machineId !== info.machineId) continue;
      failPending(feed);
      setBusy(feed, false);
      setState(feed, WAITING);
    }
  };

  deps.registry.on('screencast', onScreencast);
  deps.registry.on('connect', onConnect);
  deps.registry.on('disconnect', onDisconnect);

  function request(
    feed: Feed,
    kind: PendingInput['kind'],
    send: (inputId: string) => ReturnType<DesktopScreencastDeps['registry']['sendScreencast']>,
  ): Promise<RunnerScreencastInputResultFrame | null | 'not_sent'> {
    const inputId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        feed.pending.delete(inputId);
        resolve(null);
      }, inputTimeoutMs);
      feed.pending.set(inputId, { kind, resolve, timer });
      if (send(inputId) !== 'sent') {
        clearTimeout(timer);
        feed.pending.delete(inputId);
        resolve('not_sent');
      }
    });
  }

  const source: AgentPaneBrowserSource & {
    handles(sessionId: string): boolean;
    dispose(): void;
  } = {
    /** True when the session runs on a desktop machine. */
    handles(sessionId) {
      return desktopRunnerTarget(deps.getSession(sessionId)) !== null;
    },
    attach(sessionId, viewer) {
      const t = target(sessionId);
      const projectId = t ? deps.projectIdOf(sessionId) : null;
      if (!t || !projectId) {
        safe(() => viewer.onState(CLOSED));
        return () => {};
      }
      let feed = feeds.get(sessionId);
      if (feed && (feed.owner !== t.owner || feed.machineId !== t.machineId)) {
        stop(feed);
        feed = undefined;
      }
      const isNew = !feed;
      if (!feed) {
        feed = {
          sessionId,
          owner: t.owner,
          machineId: t.machineId,
          projectId,
          viewers: new Map(),
          state: WAITING,
          preview: WAITING,
          script: WAITING,
          frame: null,
          busy: false,
          lastFrameAt: 0,
          trailing: null,
          trailingSurface: 'preview',
          trailingTimer: null,
          pending: new Map(),
        };
        feeds.set(sessionId, feed);
      }
      feed.viewers.set(viewer.id, viewer);
      if (isNew) start(feed);
      const current = feed;
      safe(() => viewer.onState(current.state));
      if (current.state.status === 'live' && current.frame) {
        const f = current.frame;
        safe(() => viewer.onFrame(f));
      }
      return () => {
        if (current.viewers.get(viewer.id) !== viewer) return;
        current.viewers.delete(viewer.id);
        if (current.viewers.size === 0 && feeds.get(sessionId) === current) stop(current);
      };
    },
    async input(sessionId, input: BrowserViewerInput): Promise<BrowserViewerInputResult> {
      const feed = feeds.get(sessionId);
      if (!feed || feed.state.status !== 'live') {
        return { ok: false, code: 'no_browser', message: 'The preview window is not open.' };
      }
      const toScript = shown(feed) === 'script';
      if (feed.busy && !toScript) {
        return { ok: false, code: 'agent_busy', message: DESKTOP_SCREENCAST_AGENT_BUSY_MESSAGE };
      }
      const r = await request(feed, 'input', (inputId) =>
        deps.registry.sendScreencast(feed.owner, feed.machineId, {
          type: 'screencast-input',
          sessionId,
          inputId,
          input,
          ...(toScript ? { surface: 'script' as const } : {}),
        }),
      );
      if (r === 'not_sent') {
        return { ok: false, code: 'no_browser', message: DESKTOP_SCREENCAST_OFFLINE_MESSAGE };
      }
      if (!r) {
        return { ok: false, code: 'input_failed', message: 'The desktop app did not answer.' };
      }
      return r.ok
        ? { ok: true }
        : { ok: false, code: inputCode(r.code), message: r.message ?? 'Input failed.' };
    },
    async navigate(sessionId, url): Promise<BrowserViewerNavigateResult> {
      const feed = feeds.get(sessionId);
      if (!feed || feed.state.status !== 'live') {
        return { ok: false, code: 'no_browser', message: 'The preview window is not open.' };
      }
      if (shown(feed) === 'script') {
        return { ok: false, code: 'refused', message: SCRIPT_NO_URL_BAR_MESSAGE };
      }
      if (feed.busy) {
        return { ok: false, code: 'agent_busy', message: DESKTOP_SCREENCAST_AGENT_BUSY_MESSAGE };
      }
      const r = await request(feed, 'navigate', (inputId) =>
        deps.registry.sendScreencast(feed.owner, feed.machineId, {
          type: 'screencast-navigate',
          sessionId,
          inputId,
          url,
        }),
      );
      if (r === 'not_sent') {
        return { ok: false, code: 'no_browser', message: DESKTOP_SCREENCAST_OFFLINE_MESSAGE };
      }
      if (!r) return { ok: false, code: 'refused', message: 'The desktop app did not answer.' };
      return r.ok
        ? { ok: true, url: r.url ?? url }
        : { ok: false, code: navigateCode(r.code), message: r.message ?? 'Navigation refused.' };
    },
    isAgentDriving(sessionId) {
      const feed = feeds.get(sessionId);
      return !!feed && feed.busy && shown(feed) === 'preview';
    },
    subscribeActivity(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      deps.registry.off('screencast', onScreencast);
      deps.registry.off('connect', onConnect);
      deps.registry.off('disconnect', onDisconnect);
      for (const feed of [...feeds.values()]) stop(feed);
      listeners.clear();
    },
  };
  return source;
}

export type DesktopPreviewScreencast = ReturnType<typeof createDesktopPreviewScreencast>;

/**
 * The pane's browser source: desktop-run sessions stream from their machine,
 * every other session from this host's Chromiums.
 */
export function routeDesktopRunBrowserSource(
  base: AgentPaneBrowserSource,
  desktop: DesktopPreviewScreencast,
): AgentPaneBrowserSource {
  return {
    attach: (id, viewer) =>
      desktop.handles(id) ? desktop.attach(id, viewer) : base.attach(id, viewer),
    input: (id, input) => (desktop.handles(id) ? desktop.input(id, input) : base.input(id, input)),
    navigate: (id, url) =>
      desktop.handles(id) ? desktop.navigate(id, url) : base.navigate(id, url),
    isAgentDriving: (id) =>
      desktop.handles(id) ? desktop.isAgentDriving(id) : base.isAgentDriving(id),
    subscribeActivity: (listener) => {
      const a = base.subscribeActivity(listener);
      const b = desktop.subscribeActivity(listener);
      return () => {
        a();
        b();
      };
    },
  };
}
