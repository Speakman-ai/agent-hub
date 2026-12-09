import { useCallback, useEffect, useRef, useState } from 'react';
import { projectChoiceEpoch } from '../utils/startupHubProject';

/**
 * Opens a project after the project list was read again. A Hub that did not
 * answer earlier lists its projects with no agents, so opening one right
 * after its Hub signs in would find nothing to chat with. `open` runs on the
 * render after the refresh, so it sees the new list.
 *
 * Only the newest request opens, and only if the person made no project
 * choice since it was asked (`noteProjectChoice`).
 */
export function useOpenAfterRefresh<K extends string>(
  refresh: () => Promise<unknown>,
  openers: Record<K, (projectId: string) => void>,
): (projectId: string, kind: K) => Promise<void> {
  const [queued, setQueued] = useState<{
    projectId: string;
    kind: K;
    seq: number;
    epoch: number;
  } | null>(null);
  const seqRef = useRef(0);
  const openersRef = useRef(openers);
  openersRef.current = openers;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (!queued) return;
    setQueued(null);
    if (queued.seq !== seqRef.current || queued.epoch !== projectChoiceEpoch()) return;
    openersRef.current[queued.kind](queued.projectId);
  }, [queued]);

  return useCallback(async (projectId: string, kind: K) => {
    const seq = ++seqRef.current;
    const epoch = projectChoiceEpoch();
    try {
      await refreshRef.current();
    } catch {
      // Open with the list already loaded.
    }
    if (seq === seqRef.current && epoch === projectChoiceEpoch()) {
      setQueued({ projectId, kind, seq, epoch });
    }
  }, []);
}
