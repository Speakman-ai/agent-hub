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
};

type Props = { v: AutoScrollView; messages: unknown };

function Chat({ v, messages }: Props) {
  const { onScrollToIndexFailed } = useChatAutoScroll(
    v,
    {
      scrollToEnd: () => list.log.push('end'),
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
    { messages, thinking: null, streaming: null },
  );
  list.handler = onScrollToIndexFailed;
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
});
