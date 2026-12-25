import type { QaUpdateSubscribe } from '@shared/hooks/useQaSetup';

/** `qa_update` events, which App.tsx passes on from the WebSocket. */
export const subscribeQaUpdates: QaUpdateSubscribe = (listener) => {
  const onUpdate = (e: Event) => listener((e as CustomEvent).detail ?? {});
  window.addEventListener('qa_update', onUpdate);
  return () => window.removeEventListener('qa_update', onUpdate);
};
