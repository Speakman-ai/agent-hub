import { useCallback, useEffect, useRef, useState } from 'react';
import { isQaRunVideoEvent, type QaRunVideo, type QaRunVideoEntry } from '../utils/qaRunVideo.js';

export interface QaRunVideoSource {
  /** Rejects with the HTTP `status` on the error. */
  read: (projectId: string, runId: string) => Promise<QaRunVideo>;
  /**
   * Calls `onEvent` with each `qa_update` event, and `onMissed` when some may
   * have been lost. Must keep its identity between renders.
   */
  subscribe: (onEvent: (event: unknown) => void, onMissed: () => void) => () => void;
}

/** What is known of the videos of these runs, kept up to date once `enabled`. */
export function useQaRunVideoEntries(
  { read, subscribe }: QaRunVideoSource,
  projectId: string | null,
  runIds: string[],
  enabled: boolean,
) {
  const [entries, setEntries] = useState<Record<string, QaRunVideoEntry>>({});
  const latest = useRef<Record<string, number>>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(
    async (runId: string): Promise<QaRunVideo> => {
      const request = (latest.current[runId] ?? 0) + 1;
      latest.current[runId] = request;
      const store = (entry: (before: QaRunVideoEntry | undefined) => QaRunVideoEntry) => {
        if (!mounted.current || latest.current[runId] !== request) return;
        setEntries((all) => ({ ...all, [runId]: entry(all[runId]) }));
      };
      try {
        const video = await read(projectId!, runId);
        store(() => ({ video }));
        return video;
      } catch (err) {
        const missing = (err as { status?: number } | null)?.status === 404;
        // A failed refresh does not take away what is there.
        store((before) =>
          before && 'video' in before && !missing
            ? before
            : { problem: missing ? 'missing' : 'failed' },
        );
        throw err;
      }
    },
    [read, projectId],
  );

  const key = runIds.join(' ');
  useEffect(() => {
    if (!projectId || !enabled || !key) return undefined;
    const ids = key.split(' ');
    const refresh = (runId: string) => void reload(runId).catch(() => {});
    ids.forEach(refresh);
    return subscribe(
      (event) => {
        if (isQaRunVideoEvent(event) && ids.includes(event.runId)) refresh(event.runId);
      },
      () => ids.forEach(refresh),
    );
  }, [projectId, enabled, key, reload, subscribe]);

  return { entries, reload };
}
