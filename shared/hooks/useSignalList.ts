import { useCallback, useEffect, useRef, useState } from 'react';
import { createRefreshScheduler } from '../utils/kanbanRefresh.js';
import { errorDetail } from '../utils/signalErrors.js';
import type { SignalList, SignalListItem, SignalSource } from '../utils/signals.js';

export const SIGNAL_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

export interface SignalListQuery {
  source?: SignalSource;
  held?: boolean;
  limit?: number;
  cursor?: string;
}

/** Must keep its identity between renders. */
export interface SignalListApi {
  listSignals: (projectId: string, query: SignalListQuery) => Promise<SignalList>;
}

/**
 * Calls `changed` when signals of the project, or the board their cards are on,
 * may have changed. Must keep its identity between renders.
 */
export type SignalsSubscribe = (projectId: string, changed: () => void) => () => void;

const withoutRepeats = (rows: SignalListItem[]): SignalListItem[] => [
  ...new Map(rows.map((row) => [row.id, row])).values(),
];

/** The production signals of a project, a page at a time, kept current from events. */
export function useSignalList(
  projectId: string,
  opts: {
    source: SignalSource | null;
    /** Null shows both. */
    held: boolean | null;
    api: SignalListApi;
    subscribe: SignalsSubscribe;
  },
) {
  const { source, held, api, subscribe } = opts;
  const [list, setList] = useState<SignalList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const shown = useRef<SignalList | null>(null);
  const more = useRef<() => Promise<void>>(async () => {});
  const again = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    let active = true;
    // One read at a time, so a next page is never added to a list that a refresh replaces.
    let queue: Promise<void> = Promise.resolve();
    const show = (next: SignalList | null) => {
      shown.current = next;
      setList(next);
    };
    const read = (limit: number, cursor?: string | null) =>
      api.listSignals(projectId, {
        ...(source ? { source } : {}),
        ...(held === null ? {} : { held }),
        limit,
        ...(cursor ? { cursor } : {}),
      });
    const enqueue = (work: () => Promise<SignalList | null>) => {
      queue = queue.then(async () => {
        if (!active) return;
        try {
          const next = await work();
          if (!active) return;
          if (next) show(next);
          setError(null);
        } catch (err) {
          if (active) setError(errorDetail(err, 'The signals could not be loaded.'));
        }
      });
      return queue;
    };

    /** Reads as many rows as are shown, from the top. */
    const refresh = () =>
      enqueue(async () => {
        const wanted = Math.max(shown.current?.signals.length ?? 0, SIGNAL_PAGE_SIZE);
        let page = await read(Math.min(wanted, MAX_PAGE_SIZE));
        let rows = page.signals;
        while (active && page.nextCursor && rows.length < wanted) {
          page = await read(Math.min(wanted - rows.length, MAX_PAGE_SIZE), page.nextCursor);
          rows = [...rows, ...page.signals];
        }
        return { ...page, signals: withoutRepeats(rows) };
      });
    const loadMore = () =>
      enqueue(async () => {
        const before = shown.current;
        if (!before?.nextCursor) return null;
        const page = await read(SIGNAL_PAGE_SIZE, before.nextCursor);
        return { ...page, signals: withoutRepeats([...before.signals, ...page.signals]) };
      });

    show(null);
    setError(null);
    again.current = refresh;
    more.current = loadMore;
    void refresh();
    const scheduler = createRefreshScheduler(() => void refresh());
    const unsubscribe = subscribe(projectId, scheduler.schedule);
    return () => {
      active = false;
      unsubscribe();
      scheduler.dispose();
    };
  }, [api, projectId, source, held, subscribe]);

  const loadMore = useCallback(async () => {
    setLoadingMore(true);
    await more.current();
    setLoadingMore(false);
  }, []);

  return { list, error, loadingMore, loadMore, reload: useCallback(() => again.current(), []) };
}
