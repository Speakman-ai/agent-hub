import type { FinalizeQaProgressEvent } from '@shared/utils/finalizeQaProgress';

/** In-process fan-out for `finalize_qa_progress` WS frames. AppContext publishes. */
type Listener = (event: FinalizeQaProgressEvent) => void;

const listeners = new Set<Listener>();

export const finalizeQaEvents = {
  emit(event: FinalizeQaProgressEvent): void {
    listeners.forEach((cb) => cb(event));
  },
  subscribe(cb: Listener): () => void {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
};
