import type { QaHistorySource } from '@shared/hooks/useQaHistory';
import { QA_HISTORY_EVENTS } from '@shared/utils/qaHistory';
import { api } from './api';

/** The QA history of the Hub. App.tsx passes the WebSocket events on as window events. */
export const qaHistorySource: QaHistorySource = {
  list: (projectId, query) => api.listQaHistory(projectId, query),
  detail: (projectId, entryId) => api.getQaHistoryEntry(projectId, entryId),
  report: (projectId, days) => api.getQaReport(projectId, days),
  subscribe: (onEvent, onMissed) => {
    const onUpdate = (e: Event) => onEvent((e as CustomEvent).detail);
    for (const name of QA_HISTORY_EVENTS) window.addEventListener(name, onUpdate);
    window.addEventListener('agenthub:ws_reconnected', onMissed);
    return () => {
      for (const name of QA_HISTORY_EVENTS) window.removeEventListener(name, onUpdate);
      window.removeEventListener('agenthub:ws_reconnected', onMissed);
    };
  },
};
