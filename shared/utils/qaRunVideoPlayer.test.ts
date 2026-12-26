import { describe, expect, it, vi } from 'vitest';
import type { QaRunVideo } from './qaRunVideo.js';
import {
  createQaVideoPlayer,
  type QaVideoElement,
  type QaVideoPlayerOptions,
  type QaVideoPlayerState,
} from './qaRunVideoPlayer.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A video element whose loading, seeking and time the test decides. */
class FakeElement implements QaVideoElement {
  preload = '';
  defaultPlaybackRate = 1;
  playbackRate = 1;
  paused = true;
  ended = false;
  seeking = false;
  loads: string[] = [];
  playResult: Promise<void> = Promise.resolve();
  private url = '';
  private time = 0;
  private listeners = new Map<string, Set<() => void>>();

  get src() {
    return this.url;
  }
  set src(url: string) {
    this.url = url;
    if (url) this.loads.push(url);
    this.time = 0;
    this.paused = true;
    this.ended = false;
    this.seeking = false;
    this.playbackRate = this.defaultPlaybackRate;
  }
  get currentTime() {
    return this.time;
  }
  set currentTime(s: number) {
    this.time = s;
    this.seeking = true;
    this.ended = false;
  }
  play() {
    this.paused = false;
    return this.playResult;
  }
  pause() {
    this.paused = true;
  }
  addEventListener(type: string, fn: () => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(fn));
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn);
  }
  emit(type: string) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  /** The browser has loaded it and carried out a seek. */
  settle() {
    if (this.src) this.emit('loadedmetadata');
    if (this.seeking) {
      this.seeking = false;
      this.emit('seeked');
    }
    this.emit('canplay');
  }
  reach(ms: number) {
    this.time = ms / 1000;
    this.emit('timeupdate');
  }
  end() {
    this.ended = true;
    this.paused = true;
    this.emit('pause');
    this.emit('ended');
  }
}

const S = 1000;
/** Three parts of 60 s. */
const video = (over: Partial<QaRunVideo> = {}): QaRunVideo => ({
  runId: 'r',
  state: 'ready',
  reason: null,
  durationMs: 180 * S,
  sizeBytes: 3,
  parts: [0, 1, 2].map((index) => ({
    index,
    startMs: index * 60 * S,
    durationMs: 60 * S,
    sizeBytes: 1,
    width: 1280,
    height: 720,
    contentType: 'video/webm',
    url: `/${index}`,
  })),
  cases: [
    { caseId: 'a', ranges: [{ startMs: 5 * S, endMs: 20 * S }] },
    { caseId: 'b', ranges: [{ startMs: 70 * S, endMs: 80 * S }] },
    { caseId: 'none', ranges: [] },
  ],
  pauses: [],
  urlsExpireAt: null,
  deletedAt: null,
  ...over,
});
const pause = (from: number, to: number) => ({ startMs: from * S, endMs: to * S });

function open(over: Partial<QaRunVideo> = {}, options: Partial<QaVideoPlayerOptions> = {}) {
  const els = [new FakeElement(), new FakeElement()] as const;
  let state = {} as QaVideoPlayerState;
  const skips: number[] = [];
  let last: unknown = null;
  const refresh = vi.fn(async () => video(over));
  const player = createQaVideoPlayer({
    video: video(over),
    elements: els,
    refresh,
    onChange: (s) => {
      state = s;
      if (s.skipped && s.skipped !== last) skips.push(s.skipped.ms);
      last = s.skipped;
    },
    ...options,
  });
  return {
    player,
    els,
    refresh,
    skips,
    state: () => state,
    shown: () => els[state.slot]!,
    spare: () => els[1 - state.slot]!,
  };
}

describe('loading', () => {
  it('loads nothing before play, whatever is chosen first', () => {
    const t = open();
    t.player.seek(30 * S);
    t.player.jumpToCase('b');
    expect(t.state().timeMs).toBe(70 * S);
    expect(t.els.flatMap((e) => e.loads)).toEqual([]);

    t.player.play();
    expect(t.els.flatMap((e) => e.loads)).toEqual(['/1']);
    expect(t.state()).toMatchObject({ playing: true, waiting: true });
    t.shown().settle();
    expect(t.shown().currentTime).toBe(10);
    expect(t.state()).toMatchObject({ waiting: false, timeMs: 70 * S });
  });

  it('starts where it was opened', () => {
    const t = open({}, { startAtMs: 65 * S, resolveUrl: (u) => `https://hub${u}` });
    t.player.play();
    expect(t.shown().loads).toEqual(['https://hub/1']);
  });
});

describe('several parts', () => {
  it('loads the next one ahead and moves to it without another load', () => {
    const t = open();
    t.player.play();
    const first = t.shown();
    first.settle();
    first.reach(40 * S);
    expect(t.spare().loads).toEqual([]);
    first.reach(46 * S);
    first.reach(47 * S);
    expect(t.spare().loads).toEqual(['/1']);
    const second = t.spare();
    second.settle();
    first.end();
    expect(t.shown()).toBe(second);
    expect(t.state()).toMatchObject({ timeMs: 60 * S, playing: true, waiting: false });
    expect(second.paused).toBe(false);
    second.reach(2 * S);
    expect(t.state().timeMs).toBe(62 * S);
    expect(second.loads).toEqual(['/1']);
  });

  it('loads earlier at a higher speed, and keeps the speed', () => {
    const t = open();
    t.player.setPrefs({ speed: 4, skipPauses: true });
    t.player.play();
    t.shown().settle();
    expect(t.shown().playbackRate).toBe(4);
    t.shown().reach(5 * S);
    expect(t.spare().loads).toEqual(['/1']);
    expect(t.spare().playbackRate).toBe(4);
  });

  it('does not keep trying to load ahead, and loads again when it gets there', () => {
    const t = open();
    t.player.play();
    const first = t.shown();
    first.settle();
    first.reach(50 * S);
    t.spare().emit('error');
    first.reach(51 * S);
    expect(t.spare().loads).toEqual(['/1']);
    first.end();
    expect(t.shown().loads).toEqual(['/1', '/1']);
    expect(t.refresh).not.toHaveBeenCalled();
  });

  it('stops at the end and starts over from there', () => {
    const t = open();
    t.player.seek(175 * S);
    t.player.play();
    t.shown().settle();
    t.shown().end();
    expect(t.state()).toMatchObject({ playing: false, ended: true, timeMs: 180 * S });
    t.player.play();
    expect(t.state()).toMatchObject({ playing: true, ended: false, timeMs: 0 });
    expect(t.shown().loads).toEqual(['/0']);
  });

  it('seeks into a part it still has without loading it again', () => {
    const t = open();
    t.player.play();
    t.shown().settle();
    t.player.seek(90 * S);
    t.shown().settle();
    t.player.seek(10 * S);
    expect(t.shown().loads).toEqual(['/0']);
    t.shown().settle();
    expect(t.state().timeMs).toBe(10 * S);
    expect(t.spare().paused).toBe(true);
  });
});

describe('pauses', () => {
  it('skips them, and says how much', () => {
    const t = open({ pauses: [pause(0, 5), pause(10, 30)] });
    t.player.play();
    t.shown().settle();
    expect(t.shown().currentTime).toBe(5);
    t.shown().reach(10.1 * S);
    expect(t.shown().currentTime).toBe(30);
    t.shown().settle();
    expect(t.state().timeMs).toBe(30 * S);
    expect(t.skips).toEqual([5 * S, 19.9 * S]);
    // Elements can stop a hair before the time they were sent to.
    t.shown().reach(30 * S - 0.01);
    expect(t.skips).toHaveLength(2);
  });

  it('skips one that goes over parts, having loaded the one after it', () => {
    const t = open({ pauses: [pause(40, 130)] });
    t.player.play();
    t.shown().settle();
    t.shown().reach(30 * S);
    expect(t.spare().loads).toEqual(['/2']);
    t.spare().settle();
    t.shown().reach(40 * S);
    expect(t.state()).toMatchObject({ timeMs: 130 * S, waiting: false });
    expect(t.shown().loads).toEqual(['/2']);
    expect(t.shown().currentTime).toBe(10);
  });

  it('ends when one runs to the end', () => {
    const t = open({ pauses: [pause(170, 180)] });
    t.player.seek(165 * S);
    t.player.play();
    t.shown().settle();
    t.shown().reach(50 * S);
    expect(t.state()).toMatchObject({ ended: true, playing: false, timeMs: 180 * S });
    expect(t.shown().paused).toBe(true);
  });

  it('plays one that a person seeks into, over a part boundary, and skips the next', () => {
    const t = open({ pauses: [pause(50, 65), pause(70, 80)] });
    t.player.seek(55 * S);
    t.player.play();
    t.shown().settle();
    t.shown().reach(58 * S);
    t.shown().end();
    expect(t.state().timeMs).toBe(60 * S);
    t.shown().settle();
    t.shown().reach(4 * S);
    expect(t.skips).toEqual([]);
    t.shown().reach(6 * S);
    t.shown().reach(10 * S);
    expect(t.state().timeMs).toBe(80 * S);
    // Going back into one that was played before skips it unless it is seeked into again.
    t.player.jumpToCase('b');
    t.shown().settle();
    expect(t.state().timeMs).toBe(80 * S);
  });

  it('plays everything when told to, and skips again from inside a pause', () => {
    const t = open({ pauses: [pause(10, 30)] }, { prefs: { speed: 1, skipPauses: false } });
    t.player.play();
    t.shown().settle();
    t.shown().reach(12 * S);
    expect(t.state().timeMs).toBe(12 * S);
    t.player.setPrefs({ speed: 1, skipPauses: true });
    t.shown().reach(12.2 * S);
    expect(t.state().timeMs).toBe(30 * S);
  });
});

describe('when something goes wrong', () => {
  it('gets new links and goes on from the same place', async () => {
    const t = open();
    t.player.play();
    t.shown().settle();
    t.shown().reach(20 * S);
    t.shown().emit('error');
    expect(t.state()).toMatchObject({ waiting: true, playing: true, timeMs: 20 * S });
    await flush();
    expect(t.refresh).toHaveBeenCalledOnce();
    t.shown().settle();
    expect(t.shown().currentTime).toBe(20);
    expect(t.shown().paused).toBe(false);

    // Much later the same happens again.
    t.shown().reach(40 * S);
    t.shown().emit('error');
    await flush();
    expect(t.refresh).toHaveBeenCalledTimes(2);
    expect(t.state().failed).toBe(false);
  });

  it('gives up when new links do not help, until play is pressed again', async () => {
    const t = open();
    t.player.play();
    t.shown().emit('error');
    await flush();
    t.shown().emit('error');
    expect(t.state()).toMatchObject({ failed: true, playing: false, waiting: false });
    t.player.play();
    await flush();
    expect(t.refresh).toHaveBeenCalledTimes(2);
    expect(t.state()).toMatchObject({ failed: false, playing: true });
  });

  it.each([
    ['the video is gone', async () => video({ state: 'expired', parts: [] })],
    ['the Hub cannot be reached', () => Promise.reject(new Error('offline'))],
  ])('gives up when %s', async (_name, refresh) => {
    const t = open({}, { refresh });
    t.player.play();
    t.shown().emit('error');
    await flush();
    expect(t.state()).toMatchObject({ failed: true, playing: false });
  });

  it('gets new links first when the old ones have expired', async () => {
    const refresh = vi.fn(async () => video());
    const t = open({ urlsExpireAt: Date.now() }, { refresh });
    t.player.play();
    expect(t.els.flatMap((e) => e.loads)).toEqual([]);
    await flush();
    expect(t.shown().loads).toEqual(['/0']);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('shows that playing was refused by the browser, or stopped from outside', async () => {
    const t = open();
    const refused = Object.assign(new Error('no'), { name: 'NotAllowedError' });
    t.els[0].playResult = Promise.reject(refused);
    t.player.play();
    await flush();
    expect(t.state().playing).toBe(false);
    t.els[0].playResult = Promise.resolve();
    t.player.play();
    t.shown().settle();
    // The event of an earlier pause that arrives late.
    t.shown().emit('pause');
    expect(t.state().playing).toBe(true);
    t.shown().pause();
    t.shown().emit('pause');
    expect(t.state().playing).toBe(false);
  });
});

it('stays quiet once destroyed', async () => {
  const onChange = vi.fn();
  const t = open({}, { onChange });
  t.player.play();
  const el = t.els[0];
  el.emit('error');
  onChange.mockClear();
  t.player.destroy();
  el.emit('timeupdate');
  await flush();
  expect(onChange).not.toHaveBeenCalled();
  expect(el.src).toBe('');
  expect(el.paused).toBe(true);
});
