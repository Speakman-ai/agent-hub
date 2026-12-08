import { describe, expect, it, vi } from 'vitest';
import { createFocusScroller } from './focusScroll';

function setup(maxAttempts = 6) {
  const list = { scrollToIndex: vi.fn(), scrollToOffset: vi.fn() };
  const queued: (() => void)[] = [];
  const scroller = createFocusScroller(() => list, {
    maxAttempts,
    schedule: (fn) => queued.push(fn),
    clear: () => {},
  });
  const runTimers = () => queued.splice(0).forEach((fn) => fn());
  return { list, scroller, runTimers };
}

describe('createFocusScroller', () => {
  it('reaches a distant row: jumps near it, retries, and keeps the target until it shows', () => {
    const { list, scroller, runTimers } = setup();
    scroller.start('src/z.ts', 40);
    expect(list.scrollToIndex).toHaveBeenLastCalledWith({
      index: 40,
      animated: true,
      viewPosition: 0,
    });
    // Row 40 is past the measured window.
    scroller.failed({ index: 40, averageItemLength: 50 });
    expect(list.scrollToOffset).toHaveBeenCalledWith({ offset: 2000, animated: false });
    expect(scroller.pending()).toBe('src/z.ts');
    runTimers();
    expect(list.scrollToIndex).toHaveBeenCalledTimes(2);
    scroller.visible(['src/y.ts']);
    expect(scroller.pending()).toBe('src/z.ts');
    scroller.visible(['src/y.ts', 'src/z.ts']);
    expect(scroller.pending()).toBeNull();
    scroller.failed({ index: 40, averageItemLength: 50 });
    expect(list.scrollToOffset).toHaveBeenCalledTimes(1);
  });

  it('gives up after its attempts', () => {
    const { scroller, runTimers } = setup(2);
    scroller.start('a', 30);
    for (let i = 0; i < 3; i += 1) {
      scroller.failed({ index: 30, averageItemLength: 40 });
      runTimers();
    }
    expect(scroller.pending()).toBeNull();
  });
});
