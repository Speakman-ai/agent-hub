/**
 * In-process fan-out of the WS frames that can change the card of a log issue.
 * AppContext publishes the project id; the Logs screen subscribes.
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
