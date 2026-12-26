/**
 * The two video elements of a QA run's player, in a web view: iOS plays WebM
 * there and not in its native player. This builds the page and stands in for
 * its elements towards `createQaVideoPlayer`, which runs in React Native.
 *
 * Calls and events cross a queue in both directions, so an event can describe
 * an element as it was before the last call. Each load, seek and play or pause
 * has a number, which the page returns with every event; what an outdated event
 * says is not used.
 *
 * The page holds nothing but the elements and the links of one run's files. It
 * has an opaque origin, and its policy lets it load media from the Hub only.
 */
import type { QaVideoElement } from '@shared/utils/qaRunVideoPlayer';
import { QA_VIDEO_TYPE } from '@shared/utils/qaRunVideo';

const CHANNEL = 'ah-qa-video';
const EVENTS = [
  'loadedmetadata',
  'seeked',
  'timeupdate',
  'ended',
  'waiting',
  'canplay',
  'playing',
  'pause',
  'error',
] as const;
type EventName = (typeof EVENTS)[number];

interface Numbers {
  load: number;
  seek: number;
  play: number;
}
type Command = { el: number; ids: Numbers } & (
  | { op: 'load'; src: string; rate: number }
  | { op: 'seek'; at: number }
  | { op: 'rate'; rate: number }
  | { op: 'play' | 'pause' | 'unload' }
);
type FrameMessage =
  | { type: 'ready'; playable: boolean }
  | { type: 'tap' }
  | {
      type: 'event';
      el: 0 | 1;
      ids: Numbers;
      name: EventName;
      at: number;
      paused: boolean;
      ended: boolean;
      seeking: boolean;
    }
  | { type: 'refused'; el: 0 | 1; ids: Numbers; error: string };

/**
 * Plain JavaScript for the page. A tap on it is the one thing every web view
 * accepts as a person's wish to play, so it unlocks both elements before React
 * Native hears of it.
 */
export const QA_VIDEO_FRAME_SCRIPT = `(function () {
  var videos = [document.getElementById('v0'), document.getElementById('v1')];
  var ids = [{ load: 0, seek: 0, play: 0 }, { load: 0, seek: 0, play: 0 }];
  var refused = -1;
  function post(m) {
    m.ch = '${CHANNEL}';
    window.ReactNativeWebView.postMessage(JSON.stringify(m));
  }
  videos.forEach(function (v, el) {
    ${JSON.stringify(EVENTS)}.forEach(function (name) {
      v.addEventListener(name, function () {
        post({ type: 'event', el: el, ids: ids[el], name: name, at: v.currentTime,
          paused: v.paused, ended: v.ended, seeking: v.seeking });
      });
    });
  });
  function play(el) {
    var sent = ids[el];
    var started = videos[el].play();
    if (started) started.then(function () {
      if (refused === el) refused = -1;
    }, function (e) {
      if (e && e.name === 'NotAllowedError') refused = el;
      post({ type: 'refused', el: el, ids: sent, error: String((e && e.name) || 'Error') });
    });
  }
  window.__ahQaVideo = function (m) {
    if (m.op === 'show') {
      videos.forEach(function (v, el) { v.style.visibility = el === m.el ? 'visible' : 'hidden'; });
      return;
    }
    var v = videos[m.el];
    ids[m.el] = m.ids;
    if (m.op === 'load') {
      v.defaultPlaybackRate = m.rate;
      v.playbackRate = m.rate;
      v.preload = 'auto';
      v.src = m.src;
    } else if (m.op === 'seek') v.currentTime = m.at;
    else if (m.op === 'rate') { v.defaultPlaybackRate = m.rate; v.playbackRate = m.rate; }
    else if (m.op === 'play') play(m.el);
    else if (m.op === 'pause') v.pause();
    else if (m.op === 'unload') { v.removeAttribute('src'); v.load(); }
  };
  document.addEventListener('click', function () {
    videos.forEach(function (v, el) {
      if (!v.getAttribute('src')) v.load();
      else if (el === refused) play(el);
    });
    post({ type: 'tap' });
  });
  post({ type: 'ready', playable: videos[0].canPlayType('${QA_VIDEO_TYPE}') !== '' });
})();`;

/** The part of a URL a content policy can name, or its scheme (an IPv6 address has no form there). */
function mediaSource(hubBase: string): string {
  const { protocol, host, origin } = new URL(hubBase);
  return host.startsWith('[') ? protocol : origin;
}

export function buildQaVideoPage(hubBase: string): string {
  const video = (id: string) => `<video id="${id}" muted playsinline preload="none"></video>`;
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; media-src ${mediaSource(hubBase)}; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=no">
<style>
html, body { margin: 0; height: 100%; background: #000; overflow: hidden; -webkit-tap-highlight-color: transparent; -webkit-user-select: none; user-select: none; }
video { position: fixed; inset: 0; width: 100%; height: 100%; object-fit: contain; visibility: hidden; pointer-events: none; }
</style></head><body>${video('v0')}${video('v1')}<script>${QA_VIDEO_FRAME_SCRIPT}</script></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** The web view may load its own page, and nothing else. */
export const isQaVideoPage = (url: string): boolean =>
  url.startsWith('data:text/html') || url === 'about:blank';

const isNumbers = (v: any): v is Numbers =>
  [v?.load, v?.seek, v?.play].every((n) => Number.isInteger(n));

/** A message from the page, or null when it is not one of ours. */
export function parseQaVideoMessage(data: unknown): FrameMessage | null {
  let m: any;
  try {
    m = typeof data === 'string' ? JSON.parse(data) : null;
  } catch {
    return null;
  }
  if (m?.ch !== CHANNEL) return null;
  if (m.type === 'tap') return { type: 'tap' };
  if (m.type === 'ready') {
    return typeof m.playable === 'boolean' ? { type: 'ready', playable: m.playable } : null;
  }
  const { el, ids, name, at, paused, ended, seeking, error } = m;
  if ((el !== 0 && el !== 1) || !isNumbers(ids)) return null;
  if (m.type === 'refused') {
    return typeof error === 'string' ? { type: 'refused', el, ids, error } : null;
  }
  if (
    m.type !== 'event' ||
    !EVENTS.includes(name) ||
    !Number.isFinite(at) ||
    [paused, ended, seeking].some((flag) => typeof flag !== 'boolean')
  ) {
    return null;
  }
  return { type: 'event', el, ids, name, at, paused, ended, seeking };
}

/** Stands in for one video element of the page. */
class FrameVideo implements QaVideoElement {
  private readonly ids: Numbers = { load: 0, seek: 0, play: 0 };
  private readonly listeners = new Map<string, Set<() => void>>();
  private refuse: ((error: Error) => void) | null = null;
  private source = '';
  private time = 0;
  private rate = 1;
  preload = 'none';
  defaultPlaybackRate = 1;
  paused = true;
  ended = false;
  seeking = false;

  constructor(
    private readonly el: number,
    private readonly send: (command: Command) => void,
  ) {}

  private call(command: Omit<Command, 'el' | 'ids'> & Record<string, unknown>): void {
    this.send({ ...command, el: this.el, ids: { ...this.ids } } as Command);
  }

  get src(): string {
    return this.source;
  }
  set src(src: string) {
    this.source = src;
    this.ids.load++;
    this.time = 0;
    this.paused = true;
    this.ended = false;
    this.seeking = false;
    this.refuse = null;
    this.call(src ? { op: 'load', src, rate: this.defaultPlaybackRate } : { op: 'unload' });
  }

  get currentTime(): number {
    return this.time;
  }
  set currentTime(at: number) {
    this.time = at;
    this.seeking = true;
    this.ended = false;
    this.ids.seek++;
    this.call({ op: 'seek', at });
  }

  get playbackRate(): number {
    return this.rate;
  }
  set playbackRate(rate: number) {
    this.rate = rate;
    // A load brings its own.
    if (this.source) this.call({ op: 'rate', rate });
  }

  play(): Promise<void> {
    this.paused = false;
    this.ids.play++;
    const refused = new Promise<void>((_, reject) => {
      this.refuse = reject;
    });
    this.call({ op: 'play' });
    return refused;
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.ids.play++;
    this.refuse = null;
    this.call({ op: 'pause' });
  }

  addEventListener(type: string, listener: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  /** Returns whether it was about the last call to play. */
  onRefused(m: Extract<FrameMessage, { type: 'refused' }>): boolean {
    if (m.ids.load !== this.ids.load || m.ids.play !== this.ids.play) return false;
    this.refuse?.(Object.assign(new Error(m.error), { name: m.error }));
    this.refuse = null;
    return true;
  }

  onEvent(m: Extract<FrameMessage, { type: 'event' }>): void {
    if (m.ids.load !== this.ids.load || !this.source) return;
    const sameSeek = m.ids.seek === this.ids.seek;
    const samePlay = m.ids.play === this.ids.play;
    if (sameSeek) {
      this.time = m.at;
      this.seeking = m.seeking;
      this.ended = m.ended;
    }
    if (samePlay) this.paused = m.paused;
    // These two are about the file, wherever it was playing.
    const aboutFile = m.name === 'loadedmetadata' || m.name === 'error';
    if (!sameSeek && !aboutFile) return;
    if (!samePlay && m.name === 'pause') return;
    for (const listener of [...(this.listeners.get(m.name) ?? [])]) listener();
  }
}

/** A script that hands the page one message. */
const script = (message: object) => `window.__ahQaVideo(${JSON.stringify(message)});true;`;

export interface QaVideoFrame {
  elements: readonly [QaVideoElement, QaVideoElement];
  /** Which element to show; -1 for none. */
  show(el: number): void;
  /** What the web view's `onMessage` got. */
  receive(data: unknown): void;
}

export function createQaVideoFrame(on: {
  inject: (script: string) => void;
  /** The page is there, and says whether this device plays the format. */
  ready: (playable: boolean) => void;
  tap: () => void;
  /** The web view wants a tap on itself before it plays. */
  refused: () => void;
  /** The page started over, so its elements are empty. */
  lost: () => void;
}): QaVideoFrame {
  /** Commands from before the page was there. */
  let waiting: string[] | null = [];
  let shown = -1;
  const send = (message: object) => {
    if (waiting) waiting.push(script(message));
    else on.inject(script(message));
  };
  const videos = [new FrameVideo(0, send), new FrameVideo(1, send)] as const;
  return {
    elements: videos,
    show(el) {
      if (el === shown) return;
      shown = el;
      send({ op: 'show', el });
    },
    receive(data) {
      const m = parseQaVideoMessage(data);
      if (!m) return;
      if (m.type === 'ready') {
        if (!waiting) return on.lost();
        const queued = waiting;
        waiting = null;
        queued.forEach(on.inject);
        on.ready(m.playable);
      } else if (m.type === 'tap') {
        on.tap();
      } else if (m.type === 'event') {
        videos[m.el].onEvent(m);
      } else if (videos[m.el].onRefused(m) && m.error === 'NotAllowedError') {
        on.refused();
      }
    },
  };
}
