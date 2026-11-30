export function Example({ onReady, delay }: { onReady: () => void; delay: number }) {
  setTimeout(onReady, 0);
  setTimeout(onReady);
  window.setTimeout(() => onReady(), 0);
  // Real timers and debounces are untouched.
  setTimeout(onReady, 300);
  setTimeout(onReady, delay);
  return null;
}
