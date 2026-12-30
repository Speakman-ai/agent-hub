import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { createRefreshScheduler, kanbanEventTargetsProject } from '../utils/kanbanRefresh';
import { MAX_ISSUE_IDS_QUERY, withSignalCards, type WithSignalCard } from '../utils/logIssueSignal';

/**
 * Keeps the signal cards of a loaded issue list current. A card is filed or held
 * (`signals_updated`), or moved, assigned or closed like any other card
 * (`kanban_update`); `subscribe` reports the project of both. Only the cards are
 * taken over, so the list does not jump and the selection stays.
 */
export function useIssueCardRefresh<T extends WithSignalCard & { id: string }>(opts: {
  projectId: string;
  issues: T[];
  setIssues: Dispatch<SetStateAction<T[]>>;
  /** Stable across renders. */
  subscribe: (changed: (projectId: unknown) => void) => () => void;
  /** Stable across renders. */
  list: (projectId: string, params: Record<string, unknown>) => Promise<unknown>;
}): void {
  const { projectId, issues, setIssues, subscribe, list } = opts;
  const loaded = useRef<string[]>([]);
  loaded.current = issues.map((issue) => issue.id);

  useEffect(() => {
    let started = 0;
    let applied = 0;
    let active = true;

    const refresh = async () => {
      const request = ++started;
      // By id and without the status: other issues may have moved these off the
      // pages they came from, or someone may have resolved them since.
      const ids = loaded.current;
      const pages: Promise<unknown>[] = [];
      for (let i = 0; i < ids.length; i += MAX_ISSUE_IDS_QUERY) {
        pages.push(list(projectId, { ids: ids.slice(i, i + MAX_ISSUE_IDS_QUERY).join(',') }));
      }
      const fresh = (await Promise.all(pages)).flatMap(
        (page) => (page as { issues?: T[] } | null)?.issues ?? [],
      );
      // An answer that was overtaken by a later one is older than what is shown.
      if (!active || request < applied) return;
      applied = request;
      setIssues((prev) => withSignalCards(prev, fresh));
    };

    const scheduler = createRefreshScheduler(() => void refresh().catch(() => {}));
    const unsubscribe = subscribe((changedProjectId) => {
      if (kanbanEventTargetsProject(changedProjectId, projectId)) scheduler.schedule();
    });
    return () => {
      active = false;
      unsubscribe();
      scheduler.dispose();
    };
  }, [projectId, setIssues, subscribe, list]);
}
