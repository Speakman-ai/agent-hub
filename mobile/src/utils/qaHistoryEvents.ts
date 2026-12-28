import { QA_HISTORY_EVENTS } from '@shared/utils/qaHistory';

/** In-process fan-out for the WS frames that can change the QA history. AppContext publishes. */
type Listener = (event: unknown) => void;

const listeners = new Set<Listener>();

export const qaHistoryEvents = {
  /** Takes every frame and passes on the ones that matter here. */
  offer(event: { type?: unknown }): void {
    if ((QA_HISTORY_EVENTS as readonly unknown[]).includes(event.type)) {
      listeners.forEach((cb) => cb(event));
    }
  },
  subscribe(cb: Listener): () => void {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
};
