import { useCallback, useEffect, useRef } from 'react';

/**
 * Every automatic scroll of the chat list goes through this one controller:
 * following the conversation to its end, and jumping to a pushed message
 * (Channels). One set of pending timers, replaced on every trigger, and each
 * timer decides where to scroll when it fires from the state at that moment,
 * so a scroll queued earlier can never undo a later decision.
 */

/** The chat as rendered now. */
export type AutoScrollView = {
  sessionId: string | null;
  /** `${request}:${messageId}` for a push target, else null. */
  focusKey: string | null;
  /** Row of the pushed message, -1 while it is not loaded. */
  focusIndex: number;
  /** Messages in the chat. */
  count: number;
  /** Interrupt scroll nonce (Cancel, Clear). */
  nonce: number;
  /** Something to scroll to (messages, thinking, streaming, an interrupt). */
  hasContent: boolean;
};

/**
 * A push target the chat is pinned to. Until it is reached the chat keeps
 * trying to scroll there; once reached it stays put (no end-scrolls) until a
 * new message or interrupt arrives, or the chat or target changes.
 */
export type FocusPin = {
  key: string;
  sessionId: string | null;
  reached: boolean;
  count: number;
  nonce: number;
};

export type AutoScrollState = { pin: FocusPin | null; doneKey: string | null };

export const INITIAL_AUTO_SCROLL: AutoScrollState = { pin: null, doneKey: null };

export function reconcileAutoScroll(state: AutoScrollState, view: AutoScrollView): AutoScrollState {
  let { pin, doneKey } = state;
  if (pin && (pin.key !== view.focusKey || pin.sessionId !== view.sessionId)) pin = null;
  if (pin && pin.reached && (pin.count !== view.count || pin.nonce !== view.nonce)) pin = null;
  if (!pin && view.focusKey && view.focusKey !== doneKey && view.focusIndex >= 0) {
    pin = {
      key: view.focusKey,
      sessionId: view.sessionId,
      reached: false,
      count: view.count,
      nonce: view.nonce,
    };
  }
  return pin === state.pin && doneKey === state.doneKey ? state : { pin, doneKey };
}

/** The pin after its scroll landed: reached, and this target is never pinned again. */
export function markFocusReached(state: AutoScrollState, view: AutoScrollView): AutoScrollState {
  if (!state.pin) return state;
  return {
    pin: { ...state.pin, reached: true, count: view.count, nonce: view.nonce },
    doneKey: state.pin.key,
  };
}

export type AutoScrollAction =
  | { kind: 'end' }
  | { kind: 'focus'; index: number }
  | { kind: 'none' };

export function autoScrollAction(state: AutoScrollState, view: AutoScrollView): AutoScrollAction {
  if (state.pin)
    return state.pin.reached ? { kind: 'none' } : { kind: 'focus', index: view.focusIndex };
  return view.hasContent ? { kind: 'end' } : { kind: 'none' };
}

/** What FlatList passes to `onScrollToIndexFailed`. */
export type ScrollToIndexFailure = {
  index: number;
  highestMeasuredFrameIndex: number;
  averageItemLength: number;
};

export type AutoScrollList = {
  scrollToEnd: (animated: boolean) => void;
  scrollToIndex: (index: number) => void;
  scrollToOffset: (offset: number) => void;
};

const END_DELAYS_MS = [50, 150];
const RETRY_MS = 150;
const MAX_RETRIES = 8;

export function useChatAutoScroll(
  view: AutoScrollView,
  list: AutoScrollList,
  /** Changes that start a scroll pass besides the view's own fields. */
  triggers: { messages: unknown; thinking: unknown; streaming: unknown },
): {
  onContentSizeChange: () => void;
  onScrollToIndexFailed: (info: ScrollToIndexFailure) => void;
} {
  const stateRef = useRef<AutoScrollState>(INITIAL_AUTO_SCROLL);
  const viewRef = useRef(view);
  viewRef.current = view;
  const listRef = useRef(list);
  listRef.current = list;
  const timersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  const attemptingRef = useRef(false);
  const failedRef = useRef(false);
  const retriesRef = useRef<{ key: string | null; count: number }>({ key: null, count: 0 });

  const clear = useCallback(() => {
    for (const t of timersRef.current) clearTimeout(t);
    timersRef.current.clear();
  }, []);

  const run = useCallback((immediate: boolean) => {
    const current = viewRef.current;
    stateRef.current = reconcileAutoScroll(stateRef.current, current);
    const action = autoScrollAction(stateRef.current, current);
    if (action.kind === 'end') {
      listRef.current.scrollToEnd(!immediate && current.nonce === 0);
      return 'done' as const;
    }
    if (action.kind !== 'focus' || immediate) return 'done' as const;
    failedRef.current = false;
    attemptingRef.current = true;
    try {
      listRef.current.scrollToIndex(action.index);
    } finally {
      attemptingRef.current = false;
    }
    if (!failedRef.current) {
      stateRef.current = markFocusReached(stateRef.current, current);
      return 'done' as const;
    }
    const pinKey = stateRef.current.pin?.key ?? null;
    if (retriesRef.current.key !== pinKey) retriesRef.current = { key: pinKey, count: 0 };
    if (retriesRef.current.count >= MAX_RETRIES) return 'done' as const;
    retriesRef.current.count += 1;
    return 'retry' as const;
  }, []);

  const schedule = useCallback(
    (delays: readonly number[]) => {
      clear();
      for (const delay of delays) {
        const timer = setTimeout(() => {
          timersRef.current.delete(timer);
          // A failed jump retries on its own; later timers of this pass would
          // only repeat it before the rows on the way are measured.
          if (run(false) === 'retry') schedule([RETRY_MS]);
        }, delay);
        timersRef.current.add(timer);
      }
    },
    [clear, run],
  );

  const { sessionId, focusKey, focusIndex, count, nonce } = view;
  const { messages, thinking, streaming } = triggers;
  useEffect(() => {
    schedule(END_DELAYS_MS);
    return clear;
  }, [
    schedule,
    clear,
    sessionId,
    focusKey,
    focusIndex,
    count,
    nonce,
    messages,
    thinking,
    streaming,
  ]);

  const onContentSizeChange = useCallback(() => {
    // Rows grew: follow the end at once. A pending focus waits for its timer.
    run(true);
  }, [run]);

  const onScrollToIndexFailed = useCallback((info: ScrollToIndexFailure) => {
    // Other scrolls (the timeline panel) fail quietly, as they always have.
    if (!attemptingRef.current) return;
    failedRef.current = true;
    listRef.current.scrollToOffset(Math.max(0, info.averageItemLength * info.index));
  }, []);

  return { onContentSizeChange, onScrollToIndexFailed };
}
