import { useCallback, useEffect, useRef, useState } from 'react';
import {
  appendQaHistory,
  isQaHistoryEvent,
  refreshQaHistory,
  type QaHistoryDetail,
  type QaHistoryFilter,
  type QaHistoryPage,
} from '../utils/qaHistory.js';
import type { QaReport, QaReportGroup } from '../utils/qaReport.js';

/** The changes behind a number of the report. Must keep its identity between renders. */
export interface QaHistoryMatch {
  group: QaReportGroup;
  days: number;
}

export interface QaHistoryQuery extends Partial<QaHistoryMatch> {
  result: QaHistoryFilter;
  q: string;
  cursor?: string;
}

/** Must keep its identity between renders. */
export interface QaHistorySource {
  /** `GET /api/projects/:projectId/qa/history`. */
  list: (projectId: string, query: QaHistoryQuery) => Promise<QaHistoryPage>;
  /** `GET /api/projects/:projectId/qa/history/:entryId`. Rejects with the HTTP `status`. */
  detail: (projectId: string, entryId: string) => Promise<QaHistoryDetail>;
  /** `GET /api/projects/:projectId/qa/report`. */
  report: (projectId: string, days: number) => Promise<QaReport>;
  /**
   * Calls `onEvent` with each of `QA_HISTORY_EVENTS`, and `onMissed` when some
   * may have been lost.
   */
  subscribe: (onEvent: (event: unknown) => void, onMissed: () => void) => () => void;
}

/** A running round sends an event every few seconds; the page need not be faster. */
const REFRESH_MS = 1_500;

/** Calls `refresh` once a while after the first of a burst of events about the project. */
function useRefresh(
  subscribe: QaHistorySource['subscribe'],
  projectId: string,
  refresh: () => unknown,
): void {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
      timer ??= setTimeout(() => {
        timer = null;
        refresh();
      }, REFRESH_MS);
    };
    const unsubscribe = subscribe((event) => {
      if (isQaHistoryEvent(event, projectId)) soon();
    }, refresh);
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [subscribe, projectId, refresh]);
}

/** The QA results of a project, kept up to date. `page` is null until the first answer. */
export function useQaHistory(
  { list, subscribe }: QaHistorySource,
  projectId: string,
  {
    filter,
    search,
    match = null,
  }: { filter: QaHistoryFilter; search: string; match?: QaHistoryMatch | null },
) {
  const [page, setPage] = useState<QaHistoryPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  /** Changes with the query, so that an answer to an older one is dropped. */
  const query = useRef(0);
  const refreshes = useRef(0);

  /** Settles once the answer is in, also when that failed. */
  const refresh = useCallback((): Promise<void> => {
    const asked = query.current;
    const nth = ++refreshes.current;
    return list(projectId, { result: filter, q: search, ...match })
      .then((first) => {
        if (asked !== query.current || nth !== refreshes.current) return;
        setPage((before) => (before ? refreshQaHistory(before, first) : first));
        setFailed(false);
      })
      .catch(() => {
        if (asked === query.current && nth === refreshes.current) setFailed(true);
      });
  }, [list, projectId, filter, search, match]);

  useEffect(() => {
    query.current += 1;
    setPage(null);
    setFailed(false);
    setLoadingMore(false);
    void refresh();
    return () => {
      query.current += 1;
    };
  }, [refresh]);
  useRefresh(subscribe, projectId, refresh);

  const cursor = page?.nextCursor ?? null;
  const loadMore = useCallback(() => {
    if (cursor === null || loadingMore) return;
    const asked = query.current;
    setLoadingMore(true);
    list(projectId, { result: filter, q: search, ...match, cursor })
      .then((next) => {
        if (asked !== query.current) return;
        // A refresh may have started the list over, and this page is not next then.
        setPage((before) =>
          before?.nextCursor === cursor ? appendQaHistory(before, next) : before,
        );
        setFailed(false);
      })
      .catch(() => {
        if (asked === query.current) setFailed(true);
      })
      .finally(() => {
        if (asked === query.current) setLoadingMore(false);
      });
  }, [list, projectId, filter, search, match, cursor, loadingMore]);

  return { page, failed, loadingMore, loadMore, refresh };
}

/** One result with its rounds, kept up to date. */
export function useQaHistoryDetail(
  { detail, subscribe }: QaHistorySource,
  projectId: string,
  entryId: string,
) {
  const [data, setData] = useState<QaHistoryDetail | null>(null);
  const [problem, setProblem] = useState<'missing' | 'failed' | null>(null);
  const latest = useRef(0);

  /** Settles once the answer is in, also when that failed. */
  const refresh = useCallback((): Promise<void> => {
    const nth = ++latest.current;
    return detail(projectId, entryId)
      .then((next) => {
        if (nth !== latest.current) return;
        setData(next);
        setProblem(null);
      })
      .catch((err: { status?: number } | null) => {
        if (nth === latest.current) setProblem(err?.status === 404 ? 'missing' : 'failed');
      });
  }, [detail, projectId, entryId]);

  useEffect(() => {
    setData(null);
    setProblem(null);
    void refresh();
    return () => {
      latest.current += 1;
    };
  }, [refresh]);
  useRefresh(subscribe, projectId, refresh);

  return { data, problem, refresh };
}

/** The report of a project, kept up to date. `report` keeps the last one while another period loads. */
export function useQaReport(
  { report: read, subscribe }: Pick<QaHistorySource, 'report' | 'subscribe'>,
  projectId: string,
  days: number,
) {
  const [report, setReport] = useState<QaReport | null>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);

  /** Settles once the answer is in, also when that failed. */
  const refresh = useCallback((): Promise<void> => {
    const nth = ++latest.current;
    return read(projectId, days)
      .then((next) => {
        if (nth !== latest.current) return;
        setReport(next);
        setFailed(false);
      })
      .catch(() => {
        if (nth === latest.current) setFailed(true);
      });
  }, [read, projectId, days]);

  useEffect(() => {
    void refresh();
    return () => {
      latest.current += 1;
    };
  }, [refresh]);
  useRefresh(subscribe, projectId, refresh);

  return { report, failed, refresh };
}
