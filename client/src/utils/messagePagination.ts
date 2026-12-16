/**
 * Chat reverse-infinite-scroll loader: when to fetch, when older pages remain,
 * prepend without duplicating, and keep the viewport anchored after prepend.
 */
export {
  MESSAGES_PAGE_SIZE,
  inferHasMore,
  prependOlderMessages,
  mergeNewestMessages,
} from '@shared/utils/messagePagination';

/** Load older messages once the user scrolls within this many px of the top. */
export const LOAD_OLDER_THRESHOLD_PX = 250;

/**
 * Whether a scroll position should trigger loading the next older page.
 * True only when near the top, more history exists, and no fetch is in flight.
 */
export function shouldLoadOlder({
  scrollTop,
  hasMore,
  loading,
  threshold = LOAD_OLDER_THRESHOLD_PX,
}: any) {
  if (loading || !hasMore) return false;
  return scrollTop <= threshold;
}

/**
 * The scrollTop that keeps the viewport anchored on the same content after a
 * prepend grows the container: shift down by exactly the height added above.
 */
export function restoredScrollTop({ prevScrollTop, prevScrollHeight, newScrollHeight }: any) {
  return prevScrollTop + (newScrollHeight - prevScrollHeight);
}
