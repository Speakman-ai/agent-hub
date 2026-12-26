import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QaRunVideo } from '@shared/utils/qaRunVideo';
import {
  createQaVideoPlayer,
  type QaVideoPlayer,
  type QaVideoPlayerState,
} from '@shared/utils/qaRunVideoPlayer';
import {
  buildQaVideoPage,
  createQaVideoFrame,
  isQaVideoPage,
  parseQaVideoMessage,
  type QaVideoFrame,
} from './qaVideoFrame';
import { FakePage } from './qaVideoFrame.testkit';

const S = 1000;
const video: QaRunVideo = {
  runId: 'r1',
  state: 'ready',
  reason: null,
  durationMs: 120 * S,
  sizeBytes: 2,
  parts: [0, 1].map((index) => ({
    index,
    startMs: index * 60 * S,
    durationMs: 60 * S,
    sizeBytes: 1,
    width: 1280,
    height: 720,
    contentType: 'video/webm',
    url: `/part/${index}`,
  })),
  cases: [],
  pauses: [],
  urlsExpireAt: null,
  deletedAt: null,
};

let page: FakePage;
let frame: QaVideoFrame;
let player: QaVideoPlayer;
let state: QaVideoPlayerState;
const on = { ready: vi.fn(), tap: vi.fn(), refused: vi.fn(), lost: vi.fn() };

/** Let everything under way in both directions arrive. */
async function settle() {
  while (page.toPage.length || page.fromPage.length) {
    page.run();
    await new Promise((resolve) => setTimeout(resolve));
    for (const data of page.fromPage.splice(0)) frame.receive(data);
    await new Promise((resolve) => setTimeout(resolve));
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  page = new FakePage();
  frame = createQaVideoFrame({ ...on, inject: (script) => page.toPage.push(script) });
  player = createQaVideoPlayer({
    video,
    elements: frame.elements,
    refresh: async () => video,
    resolveUrl: (url) => `https://hub.test${url}`,
    onChange: (next) => {
      state = next;
    },
  });
});

async function playing() {
  page.start();
  player.play();
  await settle();
  page.videos[0].loaded();
  page.videos[0].fire('playing');
  await settle();
}

describe('the player over a web view', () => {
  it('loads nothing before play, and keeps what was asked before the page was there', async () => {
    player.play();
    expect(page.toPage).toEqual([]);
    page.start();
    expect(page.videos[0].src).toBe('');
    await settle();
    expect(on.ready).toHaveBeenCalledWith(true);
    expect(page.videos.map((v) => v.src)).toEqual(['https://hub.test/part/0', '']);
    expect(page.videos[0].paused).toBe(false);
  });

  it('ignores a position from before a jump', async () => {
    await playing();
    page.videos[0].at(10);
    await settle();
    expect(state.timeMs).toBe(10 * S);

    page.videos[0].at(10.2);
    player.seek(40 * S);
    await settle();
    expect(state).toMatchObject({ timeMs: 40 * S, waiting: true });
    page.videos[0].seekDone();
    page.videos[0].at(40.1);
    await settle();
    expect(state).toMatchObject({ timeMs: 40.1 * S, waiting: false });
  });

  it('ignores the end of a jump that was followed by another', async () => {
    await playing();
    player.seek(20 * S);
    page.run();
    page.videos[0].seekDone();
    player.seek(50 * S);
    await settle();
    expect(state).toMatchObject({ timeMs: 50 * S, waiting: true });
  });

  it('ignores the end of a part that was left by a jump back', async () => {
    await playing();
    page.videos[0].ended = true;
    page.videos[0].fire('ended');
    player.seek(5 * S);
    await settle();
    expect(state).toMatchObject({ timeMs: 5 * S, slot: 0 });
  });

  it('ignores the part an element held before', async () => {
    await playing();
    player.seek(70 * S);
    await settle();
    expect(state.slot).toBe(1);
    page.videos[0].at(59);
    page.videos[0].fire('ended');
    await settle();
    expect(state.timeMs).toBe(70 * S);
  });

  it('does not blame a new link for the old one', async () => {
    await playing();
    page.videos[0].fire('error');
    frame.receive(page.fromPage.pop());
    await vi.waitFor(() => expect(page.toPage).not.toEqual([]));
    page.videos[0].fire('error');
    await settle();
    expect(state).toMatchObject({ failed: false, playing: true });
  });

  it('does not take the echo of its own pause for one by the system', async () => {
    await playing();
    player.pause();
    page.run();
    page.videos[0].fire('pause');
    player.play();
    await settle();
    expect(state.playing).toBe(true);
    page.videos[0].pause();
    page.videos[0].fire('pause');
    await settle();
    expect(state.playing).toBe(false);
  });

  it('asks for a tap when the web view refuses to play, and the tap then works', async () => {
    page.needsTap = true;
    page.start();
    player.play();
    await settle();
    expect(on.refused).toHaveBeenCalledTimes(1);
    expect(state.playing).toBe(false);

    on.tap.mockImplementation(() => player.toggle());
    page.tap();
    await settle();
    expect(state.playing).toBe(true);
    expect(page.videos.map((v) => v.unlocked)).toEqual([true, true]);
  });

  it('says when the page started over', async () => {
    page.start();
    await settle();
    page.start();
    await settle();
    expect(on.lost).toHaveBeenCalledTimes(1);
  });

  it('reports a device without WebM', async () => {
    page.playable = false;
    page.start();
    await settle();
    expect(on.ready).toHaveBeenCalledWith(false);
  });

  it('drops the files when it is closed', async () => {
    await playing();
    player.destroy();
    await settle();
    expect(page.videos.map((v) => v.src)).toEqual(['', '']);
  });
});

describe('messages of the page', () => {
  const ids = { load: 1, seek: 0, play: 1 };
  const event = {
    ch: 'ah-qa-video',
    type: 'event',
    el: 0,
    ids,
    name: 'timeupdate',
    at: 1,
    paused: false,
    ended: false,
    seeking: false,
  };

  it('takes only the expected shape', () => {
    const { ch: _ch, ...rest } = event;
    expect(parseQaVideoMessage(JSON.stringify(event))).toEqual(rest);
    for (const bad of [
      undefined,
      {},
      'not json',
      'null',
      '[]',
      JSON.stringify(rest),
      ...[
        { type: 'other' },
        { el: 2 },
        { el: '0' },
        { ids: null },
        { ids: { load: 1 } },
        { name: 'constructor' },
        { at: '1' },
        { at: null },
        { paused: 1 },
        { type: 'ready' },
        { type: 'refused' },
      ].map((patch) => JSON.stringify({ ...event, ...patch })),
    ]) {
      expect(parseQaVideoMessage(bad)).toBeNull();
    }
  });

  it('does nothing with an unexpected one', async () => {
    await playing();
    const before = state;
    for (const data of ['{', '{"type":"tap"}', JSON.stringify({ ...event, el: 9 })]) {
      frame.receive(data);
    }
    expect(state).toBe(before);
    expect(on.tap).not.toHaveBeenCalled();
  });
});

describe('the page', () => {
  const html = (hub: string) => decodeURIComponent(buildQaVideoPage(hub));

  it('may load media from the Hub, and nothing else', () => {
    expect(html('https://hub.test/app')).toContain("default-src 'none'");
    expect(html('https://hub.test/app')).toContain('media-src https://hub.test;');
    expect(html('http://192.168.1.20:3051')).toContain('media-src http://192.168.1.20:3051;');
    expect(html('http://[fd00::1]:3051')).toContain('media-src http:;');
  });

  it('cannot be left', () => {
    expect(isQaVideoPage(buildQaVideoPage('https://hub.test'))).toBe(true);
    for (const url of ['https://hub.test/', 'http://evil.test', 'file:///x', 'javascript:1', '']) {
      expect(isQaVideoPage(url)).toBe(false);
    }
  });
});
