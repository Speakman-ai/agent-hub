/**
 * Plays the video of a QA run as one continuous video: joins its parts, skips
 * pauses, and gets new links when the old ones stop working. It drives two
 * elements in turn, so the next part can be loaded before the current one ends.
 *
 * No React and no DOM here: `QaVideoElement` is the little that is used of a
 * `<video>`. A client whose video element is elsewhere, such as in a web view,
 * can pass an object that forwards these calls and events.
 */
import {
  locateQaVideoTime,
  QA_RUN_VIDEO_DEFAULT_PREFS,
  qaRunVideoUrlsExpired,
  qaVideoCaseStart,
  qaVideoPauseAt,
  qaVideoTimeAt,
  skipQaVideoPauses,
  type QaRunVideo,
  type QaRunVideoPrefs,
  type QaRunVideoRange,
} from './qaRunVideo.js';

export interface QaVideoElement {
  src: string;
  preload: string;
  currentTime: number;
  playbackRate: number;
  defaultPlaybackRate: number;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly seeking: boolean;
  play(): Promise<void> | void;
  pause(): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface QaVideoPlayerState {
  /** Play was pressed once. Nothing is loaded before that. */
  started: boolean;
  /** What the person wants; `waiting` says whether it has to load first. */
  playing: boolean;
  waiting: boolean;
  ended: boolean;
  /** Playing failed, also with new links. */
  failed: boolean;
  /** In the whole video. */
  timeMs: number;
  /** Which of the two elements to show. */
  slot: number;
  /** The last stretch that was skipped. A new object each time. */
  skipped: { ms: number } | null;
}

export interface QaVideoPlayerOptions {
  video: QaRunVideo;
  elements: readonly [QaVideoElement, QaVideoElement];
  prefs?: QaRunVideoPrefs;
  startAtMs?: number;
  /** Reads the video again, for new links. */
  refresh: () => Promise<QaRunVideo>;
  /** Makes a part's path loadable, for clients on another origin than the Hub. */
  resolveUrl?: (url: string) => string;
  onChange: (state: QaVideoPlayerState) => void;
}

export interface QaVideoPlayer {
  play(): void;
  pause(): void;
  toggle(): void;
  /** Where a person pointed. Inside a pause, that pause is played. */
  seek(timeMs: number): void;
  jumpToCase(caseId: string): void;
  setPrefs(prefs: QaRunVideoPrefs): void;
  destroy(): void;
}

/** How long before it is needed the next part is loaded, in ms of watching. */
const PRELOAD_MS = 15_000;
/** Times this close are the same position. */
const SAME_MS = 50;

interface Slot {
  el: QaVideoElement;
  /** Position in `parts` of the file it holds, or -1. */
  part: number;
  /** Its length is known, so it can seek. */
  ready: boolean;
  /** The offset it was sent to and has not reached. */
  wantMs: number | null;
}

export function createQaVideoPlayer(options: QaVideoPlayerOptions): QaVideoPlayer {
  const { elements, refresh, onChange, resolveUrl = (url) => url } = options;
  let { video, prefs = QA_RUN_VIDEO_DEFAULT_PREFS } = options;
  const slots: Slot[] = elements.map((el) => ({ el, part: -1, ready: false, wantMs: null }));
  /** The pause a person went into, which is played although pauses are skipped. */
  let entered: QaRunVideoRange | null = null;
  /** When playing last failed, until it gets past that. */
  let failedAtMs: number | null = null;
  let renewing = false;
  /** Loading ahead failed, so wait until the file is needed. */
  let preloadFailed = false;
  let destroyed = false;
  let state: QaVideoPlayerState = {
    started: false,
    playing: false,
    waiting: false,
    ended: false,
    failed: false,
    timeMs: clamp(options.startAtMs ?? 0),
    slot: 0,
    skipped: null,
  };

  function clamp(ms: number): number {
    return Math.min(Math.max(0, ms), video.durationMs);
  }
  const set = (patch: Partial<QaVideoPlayerState>) => {
    if (destroyed) return;
    state = { ...state, ...patch };
    onChange(state);
  };
  const active = () => slots[state.slot]!;

  function setRate({ el }: Slot): void {
    // Loading a file resets the rate to the default one.
    el.defaultPlaybackRate = prefs.speed;
    el.playbackRate = prefs.speed;
  }

  function load(slot: Slot, part: number): void {
    slot.part = part;
    slot.ready = false;
    slot.wantMs = null;
    setRate(slot);
    slot.el.preload = 'auto';
    slot.el.src = resolveUrl(video.parts[part]!.url);
  }

  function moveTo(slot: Slot, offsetMs: number): void {
    const at = slot.wantMs ?? slot.el.currentTime * 1000;
    if (slot.ready && Math.abs(at - offsetMs) < SAME_MS) return;
    slot.wantMs = offsetMs;
    if (slot.ready) slot.el.currentTime = offsetMs / 1000;
  }

  function startElement(): void {
    const { el } = active();
    void Promise.resolve(el.play()).catch((err: unknown) => {
      // Refused by the browser. Anything else is a newer load, or an `error` event.
      if ((err as Error | null)?.name === 'NotAllowedError' && active().el === el) {
        set({ playing: false });
      }
    });
  }

  /** Show this time, in whichever element has or gets its file. */
  function go(timeMs: number): void {
    const time = clamp(timeMs);
    if (state.playing && time >= video.durationMs) return finish();
    set({ timeMs: time, ended: false });
    const at = locateQaVideoTime(video.parts, time);
    if (!state.started || !at || renewing) return;
    const holding = slots.findIndex((s) => s.part === at.part);
    const next = holding >= 0 ? holding : active().part < 0 ? state.slot : 1 - state.slot;
    if (next !== state.slot) {
      const old = active();
      preloadFailed = false;
      set({ slot: next });
      old.el.pause();
    }
    const slot = active();
    if (slot.part !== at.part) load(slot, at.part);
    moveTo(slot, at.offsetMs);
    set({ waiting: !slot.ready || slot.wantMs !== null });
    if (state.playing) startElement();
  }

  function finish(): void {
    set({ playing: false, waiting: false, ended: true, timeMs: video.durationMs });
    active().el.pause();
  }

  /** Where to go on from here, after a pause that is to be skipped. */
  function next(timeMs: number): number {
    if (entered && (timeMs < entered.startMs - SAME_MS || timeMs >= entered.endMs)) entered = null;
    return prefs.skipPauses && !entered ? skipQaVideoPauses(video.pauses, timeMs) : timeMs;
  }

  /** Skip if there is a pause here. Returns whether it did. */
  function skipFrom(timeMs: number): boolean {
    const to = next(timeMs);
    // An element can stop a hair before the end of the pause it was sent to.
    if (to - timeMs < SAME_MS) return false;
    set({ skipped: { ms: to - timeMs } });
    if (to >= video.durationMs) finish();
    else go(to);
    return true;
  }

  function preloadNext(timeMs: number): void {
    const { part } = active();
    const { startMs, durationMs } = video.parts[part]!;
    if (preloadFailed || part + 1 >= video.parts.length) return;
    const end = startMs + durationMs;
    const pause = prefs.skipPauses && !entered ? qaVideoPauseAt(video.pauses, end) : null;
    if ((pause?.startMs ?? end) - timeMs > PRELOAD_MS * prefs.speed) return;
    const at = locateQaVideoTime(video.parts, pause?.endMs ?? end)!;
    const spare = slots[1 - state.slot]!;
    if (at.part === part || spare.part === at.part) return;
    load(spare, at.part);
    moveTo(spare, at.offsetMs);
  }

  function follow(): void {
    const slot = active();
    if (slot.part < 0 || !slot.ready || slot.wantMs !== null || slot.el.seeking) return;
    if (state.ended || slot.el.ended) return;
    const timeMs = qaVideoTimeAt(video.parts, {
      part: slot.part,
      offsetMs: slot.el.currentTime * 1000,
    });
    if (failedAtMs !== null && timeMs > failedAtMs + 1000) failedAtMs = null;
    set({ timeMs });
    if (state.playing && !skipFrom(timeMs)) preloadNext(timeMs);
  }

  function partEnded(): void {
    if (!state.playing) return;
    const following = video.parts[active().part + 1];
    if (!following) return finish();
    if (!skipFrom(following.startMs)) go(following.startMs);
  }

  function fail(): void {
    renewing = false;
    set({ playing: false, waiting: false, failed: true });
    active().el.pause();
  }

  /** Go on from here with new links. */
  async function renew(): Promise<void> {
    if (renewing) return;
    renewing = true;
    set({ waiting: true });
    try {
      const fresh = await refresh();
      if (destroyed) return;
      if (fresh.state !== 'ready' || fresh.parts.length === 0) return fail();
      video = fresh;
    } catch {
      return fail();
    }
    renewing = false;
    for (const slot of slots) slot.part = -1;
    go(state.timeMs);
  }

  function broke(slot: Slot): void {
    slot.part = -1;
    if (slot !== active()) {
      preloadFailed = true;
      return;
    }
    if (failedAtMs !== null) return fail();
    failedAtMs = state.timeMs;
    void renew();
  }

  const listeners = slots.flatMap((slot) => {
    const whenActive = (fn: () => void) => () => {
      if (slot === active()) fn();
    };
    const on: Record<string, () => void> = {
      loadedmetadata: () => {
        slot.ready = true;
        setRate(slot);
        if (slot.wantMs !== null && slot.wantMs > 0) slot.el.currentTime = slot.wantMs / 1000;
        else slot.wantMs = null;
      },
      seeked: () => {
        if (slot.el.seeking) return;
        slot.wantMs = null;
        if (slot !== active()) return;
        set({ waiting: false });
        follow();
      },
      timeupdate: whenActive(follow),
      ended: whenActive(partEnded),
      waiting: whenActive(() => set({ waiting: true })),
      canplay: whenActive(() => set({ waiting: false })),
      playing: whenActive(() => set({ waiting: false })),
      // By something else than us, such as a media key.
      pause: whenActive(() => {
        if (state.playing && slot.el.paused && !slot.el.ended && slot.ready) {
          set({ playing: false });
        }
      }),
      error: () => {
        if (slot.part >= 0) broke(slot);
      },
    };
    return Object.entries(on).map(([type, fn]) => {
      slot.el.addEventListener(type, fn);
      return () => slot.el.removeEventListener(type, fn);
    });
  });

  const player: QaVideoPlayer = {
    play() {
      if (state.playing || video.parts.length === 0) return;
      const again = state.ended || state.timeMs >= video.durationMs;
      const from = again ? 0 : state.timeMs;
      if (again) entered = null;
      if (state.failed) failedAtMs = null;
      const wasFailed = state.failed;
      set({ started: true, playing: true, failed: false, ended: false, timeMs: from });
      if (wasFailed || qaRunVideoUrlsExpired(video)) void renew();
      else if (!skipFrom(from)) go(from);
    },
    pause() {
      set({ playing: false });
      active().el.pause();
    },
    toggle() {
      if (state.playing) player.pause();
      else player.play();
    },
    seek(timeMs) {
      entered = qaVideoPauseAt(video.pauses, clamp(timeMs));
      go(timeMs);
    },
    jumpToCase(caseId) {
      const start = qaVideoCaseStart(video, caseId);
      if (start === null) return;
      entered = null;
      go(start);
    },
    setPrefs(value) {
      if (value.skipPauses && !prefs.skipPauses) entered = null;
      prefs = value;
      slots.forEach(setRate);
    },
    destroy() {
      destroyed = true;
      for (const off of listeners) off();
      for (const { el } of slots) {
        el.pause();
        // Stops a download that is still going.
        if (el.src) el.src = '';
      }
    },
  };
  return player;
}
