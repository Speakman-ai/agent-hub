/** The buttons, the dialog and the player, over the real page script and controller. */
import type { ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QaRunVideo, QaRunVideoCaseItem } from '@shared/utils/qaRunVideo';
import { FakePage } from '../utils/qaVideoFrame.testkit';

process.env.NODE_ENV = 'development';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = TestRenderer;

const h = vi.hoisted(() => ({
  window: { width: 390, height: 844 },
  appState: new Set<(next: string) => void>(),
  qa: new Set<(event: unknown) => void>(),
  app: { connected: true },
  pages: [] as any[],
  newPage: (_: any): any => null,
  storage: new Map<string, string>(),
  getQaRunVideo: vi.fn(),
  share: vi.fn(),
  allowRotation: vi.fn(),
  endRotation: vi.fn(),
  awake: vi.fn(async () => {}),
  sleep: vi.fn(async () => {}),
}));
const host = vi.hoisted(() => (name: string) => name as any);

vi.mock('react-native', () => ({
  ActivityIndicator: host('ActivityIndicator'),
  AppState: {
    currentState: 'active',
    addEventListener: (_: string, cb: (next: string) => void) => {
      h.appState.add(cb);
      return { remove: () => h.appState.delete(cb) };
    },
  },
  Modal: host('Modal'),
  ScrollView: host('ScrollView'),
  StyleSheet: { create: (styles: any) => styles, absoluteFill: {} },
  Switch: host('Switch'),
  Text: host('Text'),
  TouchableOpacity: host('TouchableOpacity'),
  View: host('View'),
  useWindowDimensions: () => h.window,
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: host('SafeAreaView') }));
vi.mock('react-native-webview', async () => {
  const R = await import('react');
  return {
    WebView: ({ ref, ...props }: any) => {
      const [page] = R.useState(() => h.newPage(null));
      R.useImperativeHandle(ref, () => ({
        injectJavaScript: (script: string) => page.toPage.push(script),
      }));
      return R.createElement('WebView', { ...props, page });
    },
  };
});
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => h.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => void h.storage.set(key, value),
  },
}));
vi.mock('expo-keep-awake', () => ({
  activateKeepAwakeAsync: h.awake,
  deactivateKeepAwake: h.sleep,
}));
vi.mock('./AppIcon', () => ({ default: host('AppIcon') }));
vi.mock('../context/AppContext', () => {
  const subscribeQaUpdates = (fn: (event: unknown) => void) => {
    h.qa.add(fn);
    return () => h.qa.delete(fn);
  };
  return { useApp: () => ({ ...h.app, subscribeQaUpdates }) };
});
vi.mock('../utils/api', () => ({ api: { getQaRunVideo: h.getQaRunVideo } }));
vi.mock('../utils/config', () => ({ getServerBaseUrl: () => 'https://hub.test' }));
vi.mock('../utils/screenOrientation', () => ({ allowRotation: h.allowRotation }));
vi.mock('../utils/qaVideoFile', () => ({
  clearQaVideoFiles: async () => {},
  qaVideoPartUrl: (path: string) => `https://hub.test${path}`,
  shareQaVideoPart: h.share,
}));

const { useQaRunVideos } = await import('./QaRunVideo');

const S = 1000;
const video = (runId: string, over: Partial<QaRunVideo> = {}): QaRunVideo => ({
  runId,
  state: 'ready',
  reason: null,
  durationMs: 120 * S,
  sizeBytes: 2048,
  parts: [0, 1].map((index) => ({
    index,
    startMs: index * 60 * S,
    durationMs: 60 * S,
    sizeBytes: 1024,
    width: 1280,
    height: 720,
    contentType: 'video/webm',
    url: `/${runId}/${index}?ticket=t`,
  })),
  cases: [
    { caseId: 'a', ranges: [{ startMs: 5 * S, endMs: 20 * S }] },
    { caseId: 'b', ranges: [{ startMs: 70 * S, endMs: 80 * S }] },
  ],
  pauses: [{ startMs: 20 * S, endMs: 70 * S }],
  urlsExpireAt: null,
  deletedAt: null,
  ...over,
});
const empty = (state: QaRunVideo['state'], reason: string | null = null) =>
  video('r1', { state, reason, parts: [], cases: [], pauses: [], durationMs: 0 });
const cases: QaRunVideoCaseItem[] = [
  { caseId: 'a', title: 'Sign in', result: 'passed', tone: 'ok' },
  { caseId: 'b', title: 'Pay', result: 'Failed twice', tone: 'bad' },
  { caseId: 'c', title: 'Refund', result: 'Not tested', tone: 'warn' },
];
const one = [{ runId: 'r1', label: null }];
const two = [
  { runId: 'r1', label: 'First try' },
  { runId: 'r2', label: 'Second try' },
];

function Host(props: Partial<Parameters<typeof useQaRunVideos>[0]>) {
  const videos = useQaRunVideos({
    projectId: 'proj',
    tries: one,
    title: 'QA · round 1',
    casesOf: () => cases,
    ...props,
  });
  return (
    <>
      {videos.controls}
      {cases.map((c) => (
        <React.Fragment key={c.caseId}>{videos.caseLinks(c.caseId, c.title)}</React.Fragment>
      ))}
      {videos.dialog}
    </>
  );
}

let r: ReactTestRenderer;
const all = (id: string) =>
  r.root.findAll((n) => n.props.testID === id && typeof n.type === 'string');
const get = (id: string) => {
  const [found] = all(id);
  if (!found) throw new Error(`no ${id}`);
  return found;
};
const textOf = (node: any): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
const press = (id: string, index = 0) => act(async () => all(id)[index]!.props.onPress());
const time = () => textOf(get('qa-video-time'));
const page = (): FakePage => h.pages.at(-1);
/** Let everything between the app and the page arrive. */
const settle = () =>
  act(async () => {
    const [view] = r.root.findAll((n) => (n.type as unknown) === 'WebView');
    while (page().toPage.length || page().fromPage.length) {
      page().run();
      await Promise.resolve();
      for (const data of page().fromPage.splice(0))
        view!.props.onMessage({ nativeEvent: { data } });
      await Promise.resolve();
    }
  });
const inPage = async (fn: (p: FakePage) => void) => {
  await act(async () => fn(page()));
  await settle();
};
const goTo = (state: string) => act(async () => [...h.appState].forEach((fn) => fn(state)));
const event = (runId: string) =>
  act(async () =>
    [...h.qa].forEach((fn) => fn({ type: 'qa_update', action: 'video_updated', runId })),
  );

async function show(props: Parameters<typeof Host>[0] = {}) {
  await act(async () => {
    r = TestRenderer.create(<Host {...props} />);
  });
}
async function openPlayer(props: Parameters<typeof Host>[0] = {}) {
  await show(props);
  await press('qa-video-watch');
  await inPage((p) => p.start());
}
async function play() {
  await press('qa-video-play');
  await settle();
  await inPage((p) => {
    p.videos[0].loaded();
    p.videos[0].fire('playing');
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.pages.length = 0;
  h.storage.clear();
  h.app.connected = true;
  h.window = { width: 390, height: 844 };
  h.newPage = () => {
    const created = new FakePage();
    h.pages.push(created);
    return created;
  };
  h.allowRotation.mockReturnValue(h.endRotation);
  h.getQaRunVideo.mockImplementation(async (_: string, id: string) => video(id));
});
afterEach(() => {
  act(() => r.unmount());
  vi.useRealTimers();
});

describe('beside a result', () => {
  it('shows "Saving video" until it is ready, then the button', async () => {
    h.getQaRunVideo.mockResolvedValue(empty('saving'));
    await show();
    expect(textOf(get('qa-video-status'))).toBe('Saving video');
    await event('another');
    expect(h.getQaRunVideo).toHaveBeenCalledTimes(1);
    h.getQaRunVideo.mockResolvedValue(video('r1'));
    await event('r1');
    expect(textOf(get('qa-video-watch'))).toBe('Watch video');
  });

  it('looks again when the app or its connection comes back', async () => {
    h.getQaRunVideo.mockResolvedValue(empty('saving'));
    await show();
    await goTo('background');
    expect(h.getQaRunVideo).toHaveBeenCalledTimes(1);
    await goTo('active');
    expect(h.getQaRunVideo).toHaveBeenCalledTimes(2);
    for (const connected of [false, true]) {
      h.app.connected = connected;
      await act(async () => r.update(<Host />));
    }
    expect(h.getQaRunVideo).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['none', 'The recording could not be made: no encoder.', /No video\. .*no encoder/],
    ['expired', null, /Video expired\. .*limited time/],
  ] as const)('says why when it is %s', async (state, reason, text) => {
    h.getQaRunVideo.mockResolvedValue(empty(state, reason));
    await show();
    expect(textOf(get('qa-video-status'))).toMatch(text);
    expect(all('qa-video-watch')).toEqual([]);
  });

  it.each([
    ['a run from before recording', () => Promise.resolve(empty('none'))],
    [
      'someone without access',
      () => Promise.reject(Object.assign(new Error('x'), { status: 404 })),
    ],
  ])('shows nothing for %s', async (_name, answer) => {
    h.getQaRunVideo.mockImplementation(answer);
    await show();
    expect(r.toJSON()).toBeNull();
  });

  it('opens the player from the start when a link names the video', async () => {
    h.getQaRunVideo.mockImplementation(async (_: string, id: string) => video(id));
    await show({ openAt: { runId: 'r1', caseId: null } });
    expect(all('qa-video-dialog')).toHaveLength(1);
    await press('qa-video-close');
    expect(all('qa-video-dialog')).toHaveLength(0);
  });

  it('labels two tries, and links each case to the videos that show it', async () => {
    h.getQaRunVideo.mockImplementation(async (_: string, id: string) =>
      video(id, id === 'r2' ? { cases: video(id).cases.slice(1) } : {}),
    );
    await show({ tries: two });
    expect(all('qa-video-watch').map(textOf)).toEqual([
      'Watch video, first try',
      'Watch video, second try',
    ]);
    expect(all('qa-video-case-link').map((l) => l.props.accessibilityLabel)).toEqual([
      'Watch video, first try: Sign in',
      'Watch video, first try: Pay',
      'Watch video, second try: Pay',
    ]);
    await press('qa-video-case-link', 2);
    expect(time()).toBe('1:10 / 2:00');
    expect(all('qa-video-try').map((t) => t.props.accessibilityState.selected)).toEqual([
      false,
      true,
    ]);
    await press('qa-video-try', 0);
    expect(time()).toBe('0:00 / 2:00');
  });
});

describe('the player', () => {
  it('loads nothing before play, and jumps to the case that is tapped', async () => {
    await openPlayer();
    const rows = all('qa-video-case');
    expect(rows.map(textOf)).toEqual([
      'Sign inPassed0:05',
      'PayFailed twice1:10',
      'RefundNot testedNot in the video',
    ]);
    expect(rows[2]!.props.disabled).toBe(true);
    await press('qa-video-case', 1);
    await settle();
    expect(time()).toBe('1:10 / 2:00');
    expect(all('qa-video-case')[1]!.props.accessibilityState.selected).toBe(true);
    expect(page().videos.map((v) => v.src)).toEqual(['', '']);

    await press('qa-video-play');
    await settle();
    expect(page().videos.map((v) => v.src)).toEqual(['https://hub.test/r1/1?ticket=t', '']);
    expect(page().shown).toBe(0);
    expect(get('qa-video-play').props.accessibilityLabel).toBe('Pause');
  });

  it('plays from a tap on the picture, also when the web view insists on one', async () => {
    await openPlayer();
    page().needsTap = true;
    await press('qa-video-play');
    await settle();
    expect(textOf(get('qa-video-note'))).toBe('Tap the picture to play');
    expect(get('qa-video-play').props.accessibilityLabel).toBe('Play');
    await inPage((p) => p.tap());
    expect(get('qa-video-play').props.accessibilityLabel).toBe('Pause');
    expect(all('qa-video-note')).toEqual([]);
    expect(page().videos[0].paused).toBe(false);
  });

  it('skips pauses unless told not to, and remembers that and the speed', async () => {
    await openPlayer();
    await play();
    await inPage((p) => p.videos[0].at(21));
    expect(textOf(get('qa-video-note'))).toBe('Skipped 49s without activity');
    expect(time()).toBe('1:10 / 2:00');

    await act(async () => get('qa-video-skip').props.onValueChange(false));
    await press('qa-video-speed-4');
    await settle();
    expect(page().videos[1].playbackRate).toBe(4);
    await press('qa-video-close');
    await press('qa-video-watch');
    expect(get('qa-video-skip').props.value).toBe(false);
    expect(get('qa-video-speed-4').props.accessibilityState.selected).toBe(true);
  });

  it('can be moved along the timeline, by hand and by a screen reader', async () => {
    await openPlayer();
    const bar = () => get('qa-video-timeline').props;
    await act(async () => bar().onLayout({ nativeEvent: { layout: { width: 200 } } }));
    await act(async () => bar().onResponderGrant({ nativeEvent: { locationX: 10, pageX: 22 } }));
    await act(async () => bar().onResponderMove({ nativeEvent: { pageX: 112 } }));
    expect(bar().accessibilityValue.text).toBe('1:00 / 2:00');
    expect(time()).toBe('0:00 / 2:00');
    await act(async () => bar().onResponderRelease({ nativeEvent: { pageX: 900 } }));
    expect(time()).toBe('2:00 / 2:00');
    const step = (actionName: string) =>
      act(async () => bar().onAccessibilityAction({ nativeEvent: { actionName } }));
    await step('decrement');
    expect(time()).toBe('1:55 / 2:00');
    await step('increment');
    await step('increment');
    expect(time()).toBe('2:00 / 2:00');
  });

  it('goes on without a restart when the phone is turned', async () => {
    await openPlayer();
    expect(h.allowRotation).toHaveBeenCalledTimes(1);
    await play();
    await inPage((p) => p.videos[0].at(9));
    h.window = { width: 844, height: 390 };
    await act(async () => r.update(<Host />));
    expect(h.pages).toHaveLength(1);
    expect(time()).toBe('0:09 / 2:00');
    expect(page().videos[0]).toMatchObject({ paused: false, time: 9 });
    expect(get('qa-video-play').props.accessibilityLabel).toBe('Pause');
    await press('qa-video-close');
    expect(h.endRotation).toHaveBeenCalledTimes(1);
  });

  it('stops in the background, stays on there, and lets the phone sleep', async () => {
    await openPlayer();
    await play();
    expect(h.awake).toHaveBeenCalledTimes(1);
    await inPage((p) => p.videos[0].at(9));
    await goTo('background');
    await settle();
    expect(page().videos[0].paused).toBe(true);
    expect(h.sleep).toHaveBeenCalledTimes(1);
    await goTo('active');
    await settle();
    expect(page().videos[0].paused).toBe(true);
    expect(time()).toBe('0:09 / 2:00');
  });

  it.each(['onContentProcessDidTerminate', 'onRenderProcessGone'])(
    'loads its page again at the same place after %s',
    async (gone) => {
      await openPlayer();
      await play();
      await inPage((p) => p.videos[0].at(9));
      await act(async () => get('qa-video-webview').props[gone]({}));
      expect(h.pages).toHaveLength(2);
      expect(time()).toBe('0:09 / 2:00');
      expect(get('qa-video-play').props.accessibilityLabel).toBe('Play');
      await inPage((p) => p.start());
      await press('qa-video-play');
      await settle();
      await inPage((p) => p.videos[0].loaded());
      expect(page().videos[0].time).toBe(9);
    },
  );

  it('allows no page but its own, and ignores what it does not know', async () => {
    await openPlayer();
    const { onShouldStartLoadWithRequest, onMessage, source } = get('qa-video-webview').props;
    expect(onShouldStartLoadWithRequest({ url: source.uri })).toBe(true);
    expect(onShouldStartLoadWithRequest({ url: 'https://evil.test' })).toBe(false);
    expect(source.uri).not.toContain('ticket');
    for (const data of ['', '{"type":"tap"}', '{"ch":"ah-qa-video","type":"x"}']) {
      await act(async () => onMessage({ nativeEvent: { data } }));
    }
    expect(get('qa-video-play').props.accessibilityLabel).toBe('Play');
  });
});

describe('when it does not play', () => {
  it('gets new links once when the old ones stop working, then says so', async () => {
    await openPlayer();
    await play();
    h.getQaRunVideo.mockClear();
    await inPage((p) => p.videos[0].fire('error'));
    expect(h.getQaRunVideo).toHaveBeenCalledTimes(1);
    expect(all('qa-video-problem')).toEqual([]);
    await settle();
    await inPage((p) => p.videos[0].fire('error'));
    expect(textOf(get('qa-video-problem'))).toContain('could not be loaded');
    expect(all('qa-video-download')).toHaveLength(2);
    await press('qa-video-retry');
    expect(all('qa-video-problem')).toEqual([]);
    expect(h.getQaRunVideo).toHaveBeenCalledTimes(2);
  });

  it('offers the download on a device without WebM', async () => {
    await show();
    await press('qa-video-watch');
    page().playable = false;
    await inPage((p) => p.start());
    expect(textOf(get('qa-video-problem'))).toMatch(/device cannot play WebM/);
    expect(all('qa-video-play')).toEqual([]);
    expect(all('qa-video-retry')).toEqual([]);
    expect(all('qa-video-download')).toHaveLength(2);
  });

  it('says so when it takes long to start, and starts over on request', async () => {
    await openPlayer();
    vi.useFakeTimers();
    await press('qa-video-play');
    await act(async () => void vi.advanceTimersByTime(14_000));
    expect(all('qa-video-problem')).toEqual([]);
    await act(async () => void vi.advanceTimersByTime(2_000));
    expect(textOf(get('qa-video-problem'))).toContain('has not started');
    await press('qa-video-retry');
    expect(h.pages).toHaveLength(2);
    expect(all('qa-video-problem')).toEqual([]);
    await inPage((p) => p.start());
    expect(page().videos[0].paused).toBe(false);
  });

  it('shares each file, one at a time, and stops when it is closed', async () => {
    let fail = (_: Error) => {};
    h.share.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    await openPlayer();
    expect(all('qa-video-download').map(textOf)).toEqual(['Part 1 (1.0 KB)', 'Part 2 (1.0 KB)']);
    await press('qa-video-download', 1);
    await press('qa-video-download', 0);
    expect(h.share).toHaveBeenCalledTimes(1);
    expect(h.share.mock.lastCall!.slice(0, 2)).toEqual([video('r1'), 1]);
    await act(async () => fail(new Error('The download failed (500).')));
    expect(textOf(get('qa-video-download-error'))).toBe('The download failed (500).');

    await press('qa-video-download', 0);
    const { signal } = h.share.mock.lastCall![2];
    expect(signal.aborted).toBe(false);
    await press('qa-video-close');
    expect(signal.aborted).toBe(true);
  });

  it('shows what became of the video while it is open', async () => {
    await openPlayer();
    h.getQaRunVideo.mockResolvedValue(empty('expired'));
    await event('r1');
    expect(textOf(get('qa-video-message'))).toMatch(/Video expired/);
    await act(async () => r.root.findByType('Modal' as any).props.onRequestClose());
    expect(all('qa-video-dialog')).toEqual([]);
  });
});
