import { useMemo } from 'react';
import type { QaHistorySource } from '@shared/hooks/useQaHistory';
import { api } from '../utils/api';
import { qaHistoryEvents } from '../utils/qaHistoryEvents';
import { useEventsMissed } from './useEventsMissed';

/** The QA history of the Hub, read again when the app or its connection comes back. */
export function useQaHistorySource(): QaHistorySource {
  const subscribeMissed = useEventsMissed();
  return useMemo(
    () => ({
      list: (projectId, query) => api.listQaHistory(projectId, query),
      detail: (projectId, entryId) => api.getQaHistoryEntry(projectId, entryId),
      report: (projectId, days) => api.getQaReport(projectId, days),
      subscribe: (onEvent, onMissed) => {
        const offEvents = qaHistoryEvents.subscribe(onEvent);
        const offMissed = subscribeMissed(onMissed);
        return () => {
          offEvents();
          offMissed();
        };
      },
    }),
    [subscribeMissed],
  );
}
