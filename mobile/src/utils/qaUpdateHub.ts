export interface QaUpdateEvent {
  type: 'qa_update';
  projectId: string | null;
  sessionId: string | null;
  action: string | null;
  runId: string | null;
}

/**
 * Fan-out for `qa_update` broadcasts. Each event reaches every listener
 * synchronously, so a burst never collapses to the last one.
 */
export function createQaUpdateHub() {
  const listeners = new Set<(event: QaUpdateEvent) => void>();
  return {
    subscribe(listener: (event: QaUpdateEvent) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(data: Record<string, unknown> | null | undefined) {
      const text = (key: string) => (typeof data?.[key] === 'string' ? data[key] : null);
      const event: QaUpdateEvent = {
        type: 'qa_update',
        projectId: text('projectId'),
        sessionId: text('sessionId'),
        action: text('action'),
        runId: text('runId'),
      };
      for (const listener of [...listeners]) listener(event);
    },
  };
}
