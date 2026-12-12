import { afterEach, describe, expect, it, vi } from 'vitest';
import { followIntoView } from './followIntoView';

let resize: () => void = () => {};
class FakeResizeObserver {
  constructor(cb: () => void) {
    resize = cb;
  }
  observe() {}
  disconnect() {
    resize = () => {};
  }
}

function setup() {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  const content = document.createElement('div');
  const target = document.createElement('div');
  content.appendChild(target);
  document.body.appendChild(content);
  const scrolled = vi.fn();
  (target as any).scrollIntoView = scrolled;
  return { content, target, scrolled };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('followIntoView', () => {
  it('regression: scrolls again when content above it finishes loading', () => {
    const { content, target, scrolled } = setup();
    followIntoView(target, content);
    expect(scrolled).toHaveBeenCalledTimes(1);
    resize();
    resize();
    expect(scrolled).toHaveBeenCalledTimes(3);
  });

  it.each(['wheel', 'touchmove', 'keydown', 'pointerdown'])(
    'stops following after a %s from the person',
    (type) => {
      const { content, target, scrolled } = setup();
      followIntoView(target, content);
      window.dispatchEvent(new Event(type));
      resize();
      expect(scrolled).toHaveBeenCalledTimes(1);
    },
  );

  it('stops after the time cap and when stopped by the caller', () => {
    vi.useFakeTimers();
    const { content, target, scrolled } = setup();
    followIntoView(target, content, { maxMs: 1000 });
    vi.advanceTimersByTime(1000);
    resize();
    expect(scrolled).toHaveBeenCalledTimes(1);

    const second = setup();
    const stop = followIntoView(second.target, second.content);
    stop();
    resize();
    expect(second.scrolled).toHaveBeenCalledTimes(1);
  });
});
