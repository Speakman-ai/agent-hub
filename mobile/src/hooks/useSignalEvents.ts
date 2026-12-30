import { useCallback } from 'react';
import type { SignalsSubscribe } from '@shared/hooks/useSignalList';
import { subscribeIssueCards } from '../utils/issueCardEvents';
import { useEventsMissed } from './useEventsMissed';

/**
 * Subscribes to changes of a project's signals and of the board their cards are
 * on, and to the moments when such events may have been missed.
 */
export function useSignalEvents(): SignalsSubscribe {
  const subscribeMissed = useEventsMissed();
  return useCallback(
    (projectId, changed) => {
      const offEvents = subscribeIssueCards((of) => {
        if (of === projectId) changed();
      });
      const offMissed = subscribeMissed(changed);
      return () => {
        offEvents();
        offMissed();
      };
    },
    [subscribeMissed],
  );
}
