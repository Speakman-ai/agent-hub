/**
 * Scrolls a variable-height list to one row and keeps trying until that row is
 * on screen. A row outside the measured window makes `scrollToIndex` fail, so
 * the controller jumps near it by the average row height, lets the list render
 * there, and tries again. The target stays pending until the row is reported
 * visible or the attempts run out.
 */
export interface FocusScrollList {
  scrollToIndex(params: { index: number; animated?: boolean; viewPosition?: number }): void;
  scrollToOffset(params: { offset: number; animated?: boolean }): void;
}

export interface FocusScroller {
  start(key: string, index: number): void;
  /** FlatList `onScrollToIndexFailed`. */
  failed(info: { index: number; averageItemLength: number }): void;
  /** Keys of the rows now on screen (FlatList `onViewableItemsChanged`). */
  visible(keys: string[]): void;
  pending(): string | null;
  cancel(): void;
}

export function createFocusScroller(
  list: () => FocusScrollList | null,
  {
    maxAttempts = 6,
    retryMs = 60,
    schedule = (fn: () => void, ms: number) => setTimeout(fn, ms),
    clear = (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }: {
    maxAttempts?: number;
    retryMs?: number;
    schedule?: (fn: () => void, ms: number) => unknown;
    clear?: (handle: unknown) => void;
  } = {},
): FocusScroller {
  let target: { key: string; index: number } | null = null;
  let attempts = 0;
  let timer: unknown = null;
  const stopTimer = () => {
    if (timer !== null) clear(timer);
    timer = null;
  };
  const tryScroll = () => {
    if (!target) return;
    list()?.scrollToIndex({ index: target.index, animated: true, viewPosition: 0 });
  };
  return {
    start(key, index) {
      stopTimer();
      target = { key, index };
      attempts = 0;
      tryScroll();
    },
    failed(info) {
      if (!target) return;
      attempts += 1;
      if (attempts > maxAttempts) {
        target = null;
        stopTimer();
        return;
      }
      list()?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
      stopTimer();
      timer = schedule(() => {
        timer = null;
        tryScroll();
      }, retryMs);
    },
    visible(keys) {
      if (target && keys.includes(target.key)) {
        target = null;
        stopTimer();
      }
    },
    pending: () => target?.key ?? null,
    cancel() {
      target = null;
      stopTimer();
    },
  };
}
