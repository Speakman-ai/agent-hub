/** The events after which signals, or the cards they name, may have changed. */
const PROJECT_EVENTS = ['agenthub:signals_updated', 'kanban_update'];

export function subscribeToSignals(projectId: string, changed: () => void): () => void {
  const onEvent = (event: Event) => {
    const of = (event as CustomEvent<{ projectId?: unknown } | null>).detail?.projectId;
    if (of === projectId) changed();
  };
  for (const name of PROJECT_EVENTS) window.addEventListener(name, onEvent);
  window.addEventListener('agenthub:ws_reconnected', changed);
  return () => {
    for (const name of PROJECT_EVENTS) window.removeEventListener(name, onEvent);
    window.removeEventListener('agenthub:ws_reconnected', changed);
  };
}
