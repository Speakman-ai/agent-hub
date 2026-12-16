import type { ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoScrollView } from './useChatAutoScroll';

// The production React build has no `act`; load the development one.
const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const {
  INITIAL_AUTO_SCROLL,
  autoScrollAction,
  isNearEnd,
  userMessageAppended,
  markFocusReached,
  reconcileAutoScroll,
  useChatAutoScroll,
} = await import('./useChatAutoScroll');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

const view = (over: Partial<AutoScrollView> = {}): AutoScrollView => ({
  sessionId: 'hub-1',
  focusKey: '1:p',
  focusIndex: 1,
  count: 2,
  nonce: 0,
  hasContent: true,
  ...over,
});

describe('auto-scroll rules', () => {
  it('follows the end when nothing is pinned', () => {
    const s = reconcileAutoScroll(INITIAL_AUTO_SCROLL, view({ focusKey: null, focusIndex: -1 }));
    expect(autoScrollAction(s, view({ focusKey: null }))).toEqual({ kind: 'end' });
    expect(autoScrollAction(s, view({ focusKey: null, hasContent: false }))).toEqual({
      kind: 'none',
    });
  });

  it('follows the end until the pushed message loads, then pins to it', () => {
    const loading = reconcileAutoScroll(INITIAL_AUTO_SCROLL, view({ focusIndex: -1 }));
    expect(loading.pin).toBeNull();
    expect(autoScrollAction(loading, view({ focusIndex: -1 }))).toEqual({ kind: 'end' });
    const pinned = reconcileAutoScroll(loading, view());
    expect(autoScrollAction(pinned, view())).toEqual({ kind: 'focus', index: 1 });
  });

  it('keeps trying an unreached target through new messages, at its new row', () => {
    const pinned = reconcileAutoScroll(INITIAL_AUTO_SCROLL, view());
    const grown = view({ count: 3, focusIndex: 2 });
    expect(autoScrollAction(reconcileAutoScroll(pinned, grown), grown)).toEqual({
      kind: 'focus',
      index: 2,
    });
  });

  it('stays put once reached, through a same-count update, until something new happens', () => {
    const reached = markFocusReached(reconcileAutoScroll(INITIAL_AUTO_SCROLL, view()), view());
    expect(autoScrollAction(reconcileAutoScroll(reached, view()), view())).toEqual({
      kind: 'none',
    });
    for (const next of [
      view({ count: 3 }),
      view({ nonce: 4 }),
      view({ sessionId: 'hub-2' }),
      view({ focusKey: null }),
    ]) {
      const s = reconcileAutoScroll(reached, next);
      expect(s.pin).toBeNull();
      expect(autoScrollAction(s, next)).toEqual({ kind: 'end' });
    }
  });

  it('never pins a target twice, but pins the same message again for a new tap', () => {
    const reached = markFocusReached(reconcileAutoScroll(INITIAL_AUTO_SCROLL, view()), view());
    const released = reconcileAutoScroll(reached, view({ count: 3 }));
    expect(reconcileAutoScroll(released, view({ count: 3 })).pin).toBeNull();
    expect(reconcileAutoScroll(released, view({ count: 3, focusKey: '2:p' })).pin?.key).toBe('2:p');
  });
});

// A stand-in for FlatList without getItemLayout: rows past the last measured
// one cannot be scrolled to, and the failure is reported during the call.
const list = {
  measuredThrough: Infinity,
  log: [] as string[],
  handler: (_info: any) => {},
  scroll: null as null | ReturnType<typeof useChatAutoScroll>,
};

type Props = {
  v: AutoScrollView;
  messages: unknown;
  streaming?: unknown;
  onReachTop?: () => void;
};

function Chat({ v, messages, streaming = null, onReachTop }: Props) {
  const scroll = useChatAutoScroll(
    v,
    {
      scrollToEnd: (animated) => list.log.push(animated ? 'end' : 'end:jump'),
      scrollToIndex: (index) => {
        if (index > list.measuredThrough) {
          list.handler({
            index,
            highestMeasuredFrameIndex: list.measuredThrough,
            averageItemLength: 80,
          });
          return;
        }
        list.log.push(`index:${index}`);
      },
      scrollToOffset: (offset) => {
        list.log.push(`offset:${offset}`);
        list.measuredThrough = Math.floor(offset / 80) + 2;
      },
    },
    { messages, thinking: null, streaming },
    { onReachTop },
  );
  list.handler = scroll.onScrollToIndexFailed;
  list.scroll = scroll;
  return null;
}

describe('useChatAutoScroll', () => {
  let renderer: ReactTestRenderer | null;
  const render = async (props: Props) => {
    await act(async () => {
      if (renderer) renderer.update(<Chat {...props} />);
      else renderer = TestRenderer.create(<Chat {...props} />);
    });
  };
  const advance = (ms: number) =>
    act(async () => {
      vi.advanceTimersByTime(ms);
    });

  beforeEach(() => {
    vi.useFakeTimers();
    list.log.length = 0;
    list.measuredThrough = Infinity;
    renderer = null;
  });
  afterEach(() => {
    renderer?.unmount();
    vi.useRealTimers();
  });

  it('never lets a queued end-scroll undo the jump to a pushed message', async () => {
    // Opened from a push: the target is loaded.
    await render({ v: view(), messages: ['a', 'p'] });
    await advance(30);
    // A same-count metadata update lands just before the first scroll.
    await render({ v: view(), messages: ['a', 'p*'] });
    await advance(1000);
    expect(list.log).toEqual(['index:1']);
  });

  it('cancels the end-scrolls of a pass that a push replaced', async () => {
    await render({ v: view({ focusKey: null, focusIndex: -1 }), messages: ['a', 'p'] });
    await advance(20);
    await render({ v: view(), messages: ['a', 'p'] });
    await advance(1000);
    expect(list.log).toEqual(['index:1']);
  });

  it('still reaches the pushed message when another one arrives during the delay', async () => {
    await render({ v: view(), messages: ['a', 'p'] });
    await advance(20);
    await render({ v: view({ count: 3 }), messages: ['a', 'p', 'b'] });
    await advance(1000);
    expect(list.log).toEqual(['index:1']);
    // Reached, then a new message: follow the end again.
    await render({ v: view({ count: 4 }), messages: ['a', 'p', 'b', 'c'] });
    await advance(1000);
    expect(list.log.slice(1)).toEqual(['end', 'end']);
  });

  it('scrolls toward an unmeasured message and retries until it reaches it', async () => {
    list.measuredThrough = 9;
    await render({ v: view({ focusIndex: 30, count: 31 }), messages: 31 });
    await advance(50);
    expect(list.log).toEqual(['offset:2400']);
    await advance(150);
    expect(list.log).toEqual(['offset:2400', 'index:30']);
    await advance(1000);
    expect(list.log).toEqual(['offset:2400', 'index:30']);
  });

  it('jumps again when the same message is pushed again', async () => {
    await render({ v: view(), messages: ['a', 'p'] });
    await advance(1000);
    await render({ v: view({ focusKey: '2:p' }), messages: ['a', 'p'] });
    await advance(1000);
    expect(list.log).toEqual(['index:1', 'index:1']);
  });

  it('ignores failures from scrolls it did not start', async () => {
    await render({ v: view({ focusKey: null, focusIndex: -1 }), messages: ['a'] });
    list.handler({ index: 5, highestMeasuredFrameIndex: 1, averageItemLength: 80 });
    expect(list.log.filter((e) => e.startsWith('offset'))).toEqual([]);
  });

  const at = (y: number) => ({
    nativeEvent: {
      contentOffset: { y },
      contentSize: { height: 2000 },
      layoutMeasurement: { height: 800 },
    },
  });
  const chat = (over: Partial<AutoScrollView> = {}) =>
    view({ focusKey: null, focusIndex: -1, ...over });

  it('stops following while the user reads up, and resumes at the bottom', async () => {
    await render({ v: chat(), messages: ['a'], streaming: 'x' });
    await advance(1000);
    list.log.length = 0;
    // Finger down: no scroll while it is on the list, even as text streams.
    await act(async () => list.scroll!.onScrollBeginDrag());
    await render({ v: chat(), messages: ['a'], streaming: 'xy' });
    await advance(1000);
    await act(async () => list.scroll!.onContentSizeChange());
    expect(list.log).toEqual([]);
    // Released far from the bottom: still not following.
    await act(async () => list.scroll!.onScrollEndDrag(at(200)));
    await advance(1000);
    await render({ v: chat(), messages: ['a'], streaming: 'xyz' });
    await advance(1000);
    await act(async () => list.scroll!.onContentSizeChange());
    expect(list.log).toEqual([]);
    // Back near the bottom: follows again.
    await act(async () => list.scroll!.onScrollBeginDrag());
    await act(async () => list.scroll!.onScrollEndDrag(at(1150)));
    await advance(1000);
    await act(async () => list.scroll!.onContentSizeChange());
    expect(list.log).toEqual(['end:jump']);
  });

  const row = (id: string, role = 'assistant') => ({ id, role });

  it('follows again when the user sends a message or the chat changes', async () => {
    const before = [row('a')];
    await render({ v: chat({ count: 1 }), messages: before });
    await advance(1000);
    await act(async () => list.scroll!.onScrollBeginDrag());
    await act(async () => list.scroll!.onScrollEndDrag(at(0)));
    await advance(1000);
    list.log.length = 0;
    await render({ v: chat({ count: 3 }), messages: [row('a'), row('u2', 'user'), row('r')] });
    await advance(1000);
    expect(list.log).toEqual(['end', 'end']);

    await act(async () => list.scroll!.onScrollBeginDrag());
    await act(async () => list.scroll!.onScrollEndDrag(at(0)));
    await advance(1000);
    list.log.length = 0;
    await render({
      v: chat({ count: 3, sessionId: 'hub-2' }),
      messages: [row('a'), row('u2', 'user'), row('r')],
    });
    await advance(1000);
    // A chat opened for the first time jumps to its end instead of animating.
    expect(list.log).toEqual(['end:jump', 'end:jump']);
  });

  it('keeps a reader who scrolled up in place when older pages bring user messages', async () => {
    // The newest page has no user message at all.
    const newest = [row('s1', 'system'), row('a1'), row('a2')];
    await render({ v: chat({ count: 3 }), messages: newest });
    await advance(1000);
    await act(async () => list.scroll!.onScrollBeginDrag());
    await act(async () => list.scroll!.onScrollEndDrag(at(100)));
    await advance(1000);
    list.log.length = 0;
    const older = [row('u0', 'user'), row('a0')];
    await render({ v: chat({ count: 5 }), messages: [...older, ...newest] });
    await advance(1000);
    // A reply arrives after the drag has settled.
    await render({ v: chat({ count: 6 }), messages: [...older, ...newest, row('a3')] });
    await advance(1000);
    await act(async () => list.scroll!.onContentSizeChange());
    expect(list.log).toEqual([]);
  });

  it('opens a thread at its end without animating, then animates new messages', async () => {
    // Messages are cleared on a switch, then the newest page arrives.
    await render({ v: chat({ count: 0, hasContent: false }), messages: [] });
    await advance(1000);
    await render({ v: chat({ count: 40 }), messages: 40 });
    await advance(1000);
    expect(list.log).toEqual(['end:jump', 'end:jump']);
    list.log.length = 0;
    await render({ v: chat({ count: 41 }), messages: 41 });
    await advance(1000);
    expect(list.log).toEqual(['end', 'end']);
  });

  const layout = (height: number) => ({ nativeEvent: { layout: { height } } });

  it('keeps a reader at the bottom when the keyboard shrinks the list', async () => {
    await render({ v: chat(), messages: ['a'] });
    await advance(1000);
    await act(async () => list.scroll!.onLayout(layout(700)));
    list.log.length = 0;
    // Keyboard opens, then closes.
    await act(async () => list.scroll!.onLayout(layout(400)));
    await act(async () => list.scroll!.onLayout(layout(700)));
    expect(list.log).toEqual(['end:jump', 'end:jump']);
    // A layout pass at the same height is not a resize.
    list.log.length = 0;
    await act(async () => list.scroll!.onLayout(layout(700)));
    expect(list.log).toEqual([]);
  });

  it('does not move a reader who scrolled up when the keyboard opens', async () => {
    await render({ v: chat(), messages: ['a'] });
    await advance(1000);
    await act(async () => list.scroll!.onLayout(layout(700)));
    await act(async () => list.scroll!.onScrollBeginDrag());
    await act(async () => list.scroll!.onScrollEndDrag(at(200)));
    await advance(1000);
    list.log.length = 0;
    await act(async () => list.scroll!.onLayout(layout(400)));
    expect(list.log).toEqual([]);
  });

  it('asks for older messages only when the reader scrolls near the top', async () => {
    const onReachTop = vi.fn();
    await render({ v: chat(), messages: ['a'], onReachTop });
    await advance(1000);
    // Programmatic positions near the top (a fresh list at offset 0) do not count.
    await act(async () => list.scroll!.onScroll(at(0)));
    expect(onReachTop).not.toHaveBeenCalled();
    // The reader drags up to the top.
    await act(async () => list.scroll!.onScrollBeginDrag());
    await act(async () => list.scroll!.onScroll(at(900)));
    expect(onReachTop).not.toHaveBeenCalled();
    await act(async () => list.scroll!.onScroll(at(300)));
    expect(onReachTop).toHaveBeenCalledTimes(1);
    await act(async () => list.scroll!.onScrollEndDrag(at(300)));
    await advance(1000);
    // Web: a wheel scroll up into the top band.
    await act(async () => list.scroll!.onScroll(at(800)));
    await act(async () => list.scroll!.onScroll(at(200)));
    expect(onReachTop).toHaveBeenCalledTimes(2);
  });

  it('stops following on web, where scrolling sends onScroll without gesture events', async () => {
    await render({ v: chat(), messages: ['a'], streaming: 'x' });
    await advance(1000);
    await act(async () => list.scroll!.onScroll(at(1200)));
    list.log.length = 0;
    // Wheel up: only onScroll arrives.
    await act(async () => list.scroll!.onScroll(at(900)));
    await act(async () => list.scroll!.onScroll(at(400)));
    await render({ v: chat(), messages: ['a'], streaming: 'xy' });
    await advance(1000);
    await act(async () => list.scroll!.onContentSizeChange());
    expect(list.log).toEqual([]);
    // Wheel back to the bottom: follows again.
    await act(async () => list.scroll!.onScroll(at(1150)));
    await act(async () => list.scroll!.onContentSizeChange());
    expect(list.log).toEqual(['end:jump']);
  });

  it('stops following on web scroll after a push jump, so a new message does not pull down', async () => {
    await render({ v: view(), messages: ['a', 'p'] });
    await advance(50);
    expect(list.log).toEqual(['index:1']);
    // The jump's own scroll events move up and do not count as the user's.
    await act(async () => list.scroll!.onScroll(at(1200)));
    await act(async () => list.scroll!.onScroll(at(600)));
    await advance(1000);
    // The user wheels further up to read older messages.
    await act(async () => list.scroll!.onScroll(at(400)));
    await act(async () => list.scroll!.onScroll(at(100)));
    list.log.length = 0;
    await render({ v: view({ count: 3 }), messages: ['a', 'p', 'r'] });
    await advance(1000);
    await act(async () => list.scroll!.onContentSizeChange());
    expect(list.log).toEqual([]);
  });

  it('still follows a new message after a push jump the user did not scroll away from', async () => {
    await render({ v: view(), messages: ['a', 'p'] });
    await advance(50);
    await act(async () => list.scroll!.onScroll(at(1200)));
    await act(async () => list.scroll!.onScroll(at(600)));
    await advance(1000);
    list.log.length = 0;
    await render({ v: view({ count: 3 }), messages: ['a', 'p', 'r'] });
    await advance(1000);
    expect(list.log).toEqual(['end', 'end']);
  });

  it('keeps following after a native animated push jump and its momentum events', async () => {
    await render({ v: view(), messages: ['a', 'p'] });
    await advance(50);
    expect(list.log).toEqual(['index:1']);
    // Native reports the animated jump with momentum events and no drag.
    await act(async () => list.scroll!.onMomentumScrollBegin());
    await act(async () => list.scroll!.onScroll(at(1000)));
    await act(async () => list.scroll!.onScroll(at(600)));
    await act(async () => list.scroll!.onMomentumScrollEnd(at(600)));
    await advance(1000);
    list.log.length = 0;
    await render({ v: view({ count: 3 }), messages: ['a', 'p', 'r'] });
    await advance(1000);
    expect(list.log).toEqual(['end', 'end']);
  });

  it('decides following from where a fling ends', async () => {
    await render({ v: chat(), messages: ['a'], streaming: 'x' });
    await advance(1000);
    await act(async () => list.scroll!.onScrollBeginDrag());
    await act(async () => list.scroll!.onScrollEndDrag(at(1150)));
    await act(async () => list.scroll!.onMomentumScrollBegin());
    await act(async () => list.scroll!.onMomentumScrollEnd(at(200)));
    list.log.length = 0;
    await render({ v: chat(), messages: ['a'], streaming: 'xy' });
    await advance(1000);
    await act(async () => list.scroll!.onContentSizeChange());
    expect(list.log).toEqual([]);
  });

  it('keeps following through its own scrolls toward the end', async () => {
    await render({ v: chat(), messages: ['a'], streaming: 'x' });
    await advance(1000);
    await act(async () => list.scroll!.onScroll(at(300)));
    await act(async () => list.scroll!.onScroll(at(700)));
    list.log.length = 0;
    await act(async () => list.scroll!.onContentSizeChange());
    expect(list.log).toEqual(['end:jump']);
  });

  it('jumps instead of animating while text streams in', async () => {
    await render({ v: chat(), messages: ['a'], streaming: 'x' });
    await advance(1000);
    expect(list.log).toEqual(['end:jump', 'end:jump']);
  });
});

describe('follow helpers', () => {
  it('treats the last screenful bottom as near the end', () => {
    const m = (y: number) => ({
      contentOffset: { y },
      contentSize: { height: 2000 },
      layoutMeasurement: { height: 800 },
    });
    expect(isNearEnd(m(1200))).toBe(true);
    expect(isNearEnd(m(1130))).toBe(true);
    expect(isNearEnd(m(1000))).toBe(false);
  });

  it('counts a user message only when it lands at the end', () => {
    const a = { id: 'a', role: 'assistant' };
    const u = { id: 'u', role: 'user' };
    const q = { id: 'q', role: 'user' };
    const r = { id: 'r', role: 'assistant' };
    // Sent.
    expect(userMessageAppended([a], [a, u])).toBe(true);
    // A reply, or an older page with a user message prepended.
    expect(userMessageAppended([a, u], [a, u, r])).toBe(false);
    expect(userMessageAppended([a], [u, r, a])).toBe(false);
    // A queued prompt promoted past the reply.
    expect(userMessageAppended([q, a], [a, q])).toBe(true);
    // Unchanged, or not message arrays.
    expect(userMessageAppended([a, u], [a, u])).toBe(false);
    expect(userMessageAppended(null, [u])).toBe(false);
  });
});
