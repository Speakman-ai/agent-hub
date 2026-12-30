import type { AcceptanceCaseSource } from '@shared/utils/acceptanceCaseReview';

/**
 * In-process fan-out of the WS frames that can change a list of acceptance
 * cases. AppContext publishes; `AcceptanceCasesCard` subscribes.
 */
export type CaseListEvent =
  | { type: 'kanban_update'; projectId: string }
  | { type: 'session-updated'; sessionId: string };

type Listener = (event: CaseListEvent) => void;

const listeners = new Set<Listener>();

export const caseListEvents = {
  emit(event: CaseListEvent): void {
    listeners.forEach((cb) => {
      try {
        cb(event);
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

/** Calls `changed` on the events about the list of `source`. */
export function subscribeToCaseList(source: AcceptanceCaseSource, changed: () => void): () => void {
  return caseListEvents.subscribe((event) => {
    const mine =
      event.type === 'kanban_update'
        ? 'cardId' in source && event.projectId === source.projectId
        : 'sessionId' in source && event.sessionId === source.sessionId;
    if (mine) changed();
  });
}
