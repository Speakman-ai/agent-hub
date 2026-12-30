/**
 * In-process fan-out of the WS frames that can change a production signal
 * or its card. AppContext publishes the project id; the Logs and Signals screens subscribe.
 */
type Listener = (projectId: unknown) => void;

const listeners = new Set<Listener>();

export function emitIssueCardsChanged(projectId: unknown): void {
  listeners.forEach((listener) => listener(projectId));
}

export function subscribeIssueCards(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
