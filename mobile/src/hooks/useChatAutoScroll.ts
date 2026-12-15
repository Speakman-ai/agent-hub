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
  /** Latest message the user sent; a new one brings the chat back to the end. */
  followKey?: string | null;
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

export function autoScrollAction(
  state: AutoScrollState,
  view: AutoScrollView,
  following = true,
): AutoScrollAction {
  if (state.pin)
    return state.pin.reached ? { kind: 'none' } : { kind: 'focus', index: view.focusIndex };
  return view.hasContent && following ? { kind: 'end' } : { kind: 'none' };
}

/** Id of the last message the user sent, or null. */
export function lastUserMessageId(
  messages: ReadonlyArray<{ id?: unknown; role?: unknown }> | null | undefined,
): string | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === 'user' && m.id != null) return String(m.id);
  }
  return null;
}

/** Within this many points of the bottom counts as reading the latest. */
export const FOLLOW_THRESHOLD_PX = 80;

export type ScrollMetrics = {
  contentOffset: { y: number };
  contentSize: { height: number };
  layoutMeasurement: { height: number };
};

export function isNearEnd(m: ScrollMetrics, threshold = FOLLOW_THRESHOLD_PX): boolean {
  return m.contentSize.height - m.layoutMeasurement.height - m.contentOffset.y <= threshold;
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
/** Quiet time after which a push jump's scroll events are over. */
const OWN_JUMP_SETTLE_MS = 150;

export function useChatAutoScroll(
  view: AutoScrollView,
  list: AutoScrollList,
  /** Changes that start a scroll pass besides the view's own fields. */
  triggers: { messages: unknown; thinking: unknown; streaming: unknown },
): {
  onContentSizeChange: () => void;
  onScrollToIndexFailed: (info: ScrollToIndexFailure) => void;
  onScroll: (e: { nativeEvent: ScrollMetrics }) => void;
  onScrollBeginDrag: () => void;
  onScrollEndDrag: (e: { nativeEvent: ScrollMetrics }) => void;
  onMomentumScrollBegin: () => void;
  onMomentumScrollEnd: (e: { nativeEvent: ScrollMetrics }) => void;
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
  // The chat follows the end only while the user is at the bottom. Scrolling
  // up to read stops it; scrolling back down, sending, switching chat, or an
  // interrupt starts it again. While a finger is on the list nothing moves it.
  const followingRef = useRef(true);
  const touchingRef = useRef(false);
  const momentumRef = useRef(false);
  const streamingRef = useRef(false);
  streamingRef.current = !!triggers.streaming;

  // Scroll events carry no origin. The hook's own end-scrolls only move down;
  // its push jumps (and their offset fallback) can move up, so events are
  // attributed to a jump until they settle. Every other upward move is the
  // user's, whatever else is going on (a reached pin, a timeline jump).
  const ownJumpRef = useRef(false);
  const ownJumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const armOwnJumpSettle = useCallback(() => {
    if (ownJumpTimerRef.current) clearTimeout(ownJumpTimerRef.current);
    ownJumpTimerRef.current = setTimeout(() => {
      ownJumpTimerRef.current = null;
      ownJumpRef.current = false;
    }, OWN_JUMP_SETTLE_MS);
  }, []);
  const beginOwnJump = useCallback(() => {
    ownJumpRef.current = true;
    armOwnJumpSettle();
  }, [armOwnJumpSettle]);
  useEffect(
    () => () => {
      if (ownJumpTimerRef.current) clearTimeout(ownJumpTimerRef.current);
    },
    [],
  );

  const clear = useCallback(() => {
    for (const t of timersRef.current) clearTimeout(t);
    timersRef.current.clear();
  }, []);

  const run = useCallback(
    (immediate: boolean) => {
      const current = viewRef.current;
      stateRef.current = reconcileAutoScroll(stateRef.current, current);
      const userScrolling = touchingRef.current || momentumRef.current;
      const action = autoScrollAction(
        stateRef.current,
        current,
        followingRef.current && !userScrolling,
      );
      if (action.kind === 'end') {
        // Animated scrolls restarted on every streamed chunk overlap and bounce.
        listRef.current.scrollToEnd(!immediate && current.nonce === 0 && !streamingRef.current);
        return 'done' as const;
      }
      if (action.kind !== 'focus' || immediate) return 'done' as const;
      failedRef.current = false;
      attemptingRef.current = true;
      beginOwnJump();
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
    },
    [beginOwnJump],
  );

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

  const { sessionId, focusKey, focusIndex, count, nonce, followKey } = view;
  const { messages, thinking, streaming } = triggers;
  const resumeRef = useRef({ sessionId, nonce, followKey });
  const resume = resumeRef.current;
  if (
    resume.sessionId !== sessionId ||
    resume.nonce !== nonce ||
    (resume.followKey !== followKey && followKey != null)
  ) {
    followingRef.current = true;
  }
  resumeRef.current = { sessionId, nonce, followKey };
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

  const lastOffsetRef = useRef<number | null>(null);
  const onScroll = useCallback(
    (e: { nativeEvent: ScrollMetrics }) => {
      const m = e.nativeEvent;
      const previous = lastOffsetRef.current;
      lastOffsetRef.current = m.contentOffset.y;
      if (touchingRef.current || momentumRef.current) {
        followingRef.current = isNearEnd(m);
        return;
      }
      // No gesture callbacks: Expo web (wheel, trackpad, scrollbar, touch)
      // only sends onScroll, and so does a timeline jump.
      if (ownJumpRef.current) {
        armOwnJumpSettle();
        return;
      }
      if (isNearEnd(m)) followingRef.current = true;
      else if (previous != null && m.contentOffset.y < previous - 1) followingRef.current = false;
    },
    [armOwnJumpSettle],
  );

  // A slow release has no momentum phase, so the gesture ends shortly after
  // the finger lifts unless momentum starts. Its own timer: a scroll pass
  // clears the pass timers and must not leave the gesture open forever.
  const releaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelRelease = () => {
    if (releaseTimerRef.current) clearTimeout(releaseTimerRef.current);
    releaseTimerRef.current = null;
  };
  useEffect(() => cancelRelease, []);

  const onScrollBeginDrag = useCallback(() => {
    cancelRelease();
    touchingRef.current = true;
    momentumRef.current = false;
    clear();
  }, [clear]);

  const onScrollEndDrag = useCallback((e: { nativeEvent: ScrollMetrics }) => {
    touchingRef.current = false;
    followingRef.current = isNearEnd(e.nativeEvent);
    momentumRef.current = true;
    cancelRelease();
    releaseTimerRef.current = setTimeout(() => {
      releaseTimerRef.current = null;
      momentumRef.current = false;
    }, 150);
  }, []);

  // Momentum is the user's only when it carries on a drag: onScrollEndDrag
  // has just set momentumRef. Animated programmatic scrolls (a push jump, a
  // timeline jump) also send momentum events on native, with no drag before
  // them; those are left to onScroll's origin rules.
  const onMomentumScrollBegin = useCallback(() => {
    if (!momentumRef.current && !touchingRef.current) return;
    cancelRelease();
    momentumRef.current = true;
  }, []);

  const onMomentumScrollEnd = useCallback((e: { nativeEvent: ScrollMetrics }) => {
    if (!momentumRef.current) return;
    cancelRelease();
    momentumRef.current = false;
    followingRef.current = isNearEnd(e.nativeEvent);
  }, []);

  return {
    onContentSizeChange,
    onScrollToIndexFailed,
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
    onMomentumScrollBegin,
    onMomentumScrollEnd,
  };
}
