/* eslint-disable */
export function Example({ onReady }: { onReady: () => void }) {
  setTimeout(onReady, 0);
  return null;
}
