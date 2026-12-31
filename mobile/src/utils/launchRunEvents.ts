/**
 * In-process fan-out for `launch_run_updated` WS frames. AppContext publishes; the
 * launch view subscribes.
 */
type Listener = (data: Record<string, unknown>) => void;

const listeners = new Set<Listener>();

export const launchRunEvents = {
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
