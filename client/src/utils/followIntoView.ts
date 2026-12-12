/** Things a person does that mean they are moving the page themselves. */
const USER_SCROLL_EVENTS = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;

/**
 * Scroll `target` into view and keep it there while `content` resizes (cards
 * above or inside it finish loading and push it around), until the person
 * scrolls, clicks or types, or `maxMs` passes. Returns a stop function.
 */
export function followIntoView(
  target: HTMLElement,
  content: HTMLElement,
  { maxMs = 10_000, win = window }: { maxMs?: number; win?: Window } = {},
): () => void {
  let stopped = false;
  const scroll = () => {
    if (!stopped) target.scrollIntoView?.({ block: 'start' });
  };
  const Observer = (win as any).ResizeObserver as typeof ResizeObserver | undefined;
  const observer = Observer ? new Observer(scroll) : null;
  observer?.observe(content);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    observer?.disconnect();
    for (const type of USER_SCROLL_EVENTS) win.removeEventListener(type, stop, true);
    win.clearTimeout(timer);
  };
  for (const type of USER_SCROLL_EVENTS) win.addEventListener(type, stop, true);
  const timer = win.setTimeout(stop, maxMs);
  scroll();
  return stop;
}
