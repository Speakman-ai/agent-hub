/**
 * In-process fan-out for `chrome_connect_requested` / `chrome_connect_resolved`
 * WS frames. AppContext publishes; the Connect your Chrome card subscribes.
 */
type Listener = (data: Record<string, unknown>) => void;

const listeners = new Set<Listener>();

export const chromeConnectEvents = {
  emit(data: Record<string, unknown>): void {
    listeners.forEach((cb) => {
      try {
        cb(data);
      } catch {
        /* one listener throwing must not starve the others */
      }
    });
  },
  subscribe(cb: Listener): () => void {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
};
