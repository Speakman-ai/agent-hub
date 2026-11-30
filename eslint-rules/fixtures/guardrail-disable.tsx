export function Example({ onReady }: { onReady: () => void }) {
  // eslint-disable-next-line agent-guardrails/no-zero-delay-timer
  setTimeout(onReady, 0);
  return null;
}
