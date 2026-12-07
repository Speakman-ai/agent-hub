import { useEffect, useRef, useState } from 'react';
import { findFinalizeRunMessageId } from '../utils/finalizeRunMessage';

export interface FinalizeRunFocusTarget {
  sessionId: string;
  runId: string;
}

/**
 * Show a deep-linked Finalize run (`run=` in a chat link): once that
 * session's messages are loaded, pick the run's last timeline message,
 * return its id for highlighting and scroll it into view. When the run is not
 * in the loaded messages, older pages are loaded until it is found or the
 * history ends; only then is it reported through `onMissing`.
 */
/** Older pages fetched while looking for one run, at most. */
export const RUN_FOCUS_MAX_PAGES = 50;

export function useFinalizeRunFocus({
  initial,
  activeSessionId,
  messages,
  loading,
  loadedSessionId,
  scrollContainer,
  onFocus,
  onMissing,
  older,
}: {
  initial: FinalizeRunFocusTarget | null;
  activeSessionId: string | null;
  messages: ReadonlyArray<{ id?: unknown; session_id?: unknown; metadata?: unknown }>;
  loading: boolean;
  /**
   * The session whose messages finished loading into `messages`. Tells an
   * empty loaded session apart from messages still on their way.
   */
  loadedSessionId: string | null;
  scrollContainer: () => ParentNode | null | undefined;
  onFocus?: () => void;
  onMissing?: () => void;
  /** Older history: whether more exists, whether a page is loading, and fetch the next one. */
  older?: { hasMore: () => boolean; loading: boolean; load: () => void };
}) {
  const [target, setTarget] = useState<FinalizeRunFocusTarget | null>(initial);
  const [messageId, setMessageId] = useState<string | null>(null);
  const pagesRef = useRef(0);
  const olderLoading = older?.loading ?? false;

  useEffect(() => {
    if (!target) return;
    if (activeSessionId !== target.sessionId || loading || olderLoading) return;
    if (loadedSessionId !== target.sessionId) return;
    const id = findFinalizeRunMessageId(messages, target.runId);
    if (!id && older?.hasMore() && pagesRef.current < RUN_FOCUS_MAX_PAGES) {
      pagesRef.current += 1;
      older.load();
      return;
    }
    setTarget(null);
    pagesRef.current = 0;
    if (!id) {
      onMissing?.();
      return;
    }
    setMessageId(id);
    onFocus?.();
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(id)
        : id.replace(/"/g, '\\"');
    let attempts = 0;
    const tryScroll = () => {
      const node = scrollContainer()?.querySelector(`[data-run-focus="${escaped}"]`);
      if (node) {
        (node as Element).scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        return;
      }
      if (attempts++ < 10 && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(tryScroll);
      }
    };
    tryScroll();
    // The callbacks are read at the moment the messages arrive.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, activeSessionId, messages, loading, loadedSessionId, olderLoading]);

  return {
    focusedMessageId: messageId,
    focusRun: (next: FinalizeRunFocusTarget | null) => {
      pagesRef.current = 0;
      setMessageId(null);
      setTarget(next);
    },
  };
}
