import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '../context/AppContext';
import { useAppActive } from './useAppActive';

/**
 * Returns a subscribe function that calls back when the app returns to the
 * foreground or its connection comes back: events sent meanwhile are lost. It
 * keeps its identity between renders.
 */
export function useEventsMissed(): (onMissed: () => void) => () => void {
  const { connected } = useApp();
  const live = useAppActive() && !!connected;
  const wasLive = useRef(live);
  const [listeners] = useState(() => new Set<() => void>());
  useEffect(() => {
    if (live && !wasLive.current) for (const onMissed of [...listeners]) onMissed();
    wasLive.current = live;
  }, [live, listeners]);
  return useCallback(
    (onMissed) => {
      listeners.add(onMissed);
      return () => {
        listeners.delete(onMissed);
      };
    },
    [listeners],
  );
}
