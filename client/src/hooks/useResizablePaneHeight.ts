import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';

function readViewportHeight(): number {
  if (typeof window === 'undefined') return Number.POSITIVE_INFINITY;
  const h = window.innerHeight;
  return typeof h === 'number' && h > 0 ? h : Number.POSITIVE_INFINITY;
}

/** Stored preference: a finite height of at least `min`, viewport cap not applied. */
export function parseStoredPaneHeight(value: unknown, min: number, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.round(n));
}

export function clampPaneHeight(
  value: number,
  {
    min,
    viewportHeight,
    maxViewportFraction,
  }: {
    min: number;
    viewportHeight: number;
    maxViewportFraction: number;
  },
): number {
  const max = Number.isFinite(viewportHeight)
    ? Math.max(min, Math.floor(viewportHeight * maxViewportFraction))
    : Number.POSITIVE_INFINITY;
  return Math.round(Math.min(max, Math.max(min, value)));
}

/**
 * Height for a bottom-docked pane resized from its top edge: dragging the
 * handle up makes the pane taller. The stored height is the user's choice; the
 * shown height is re-clamped against the live viewport, so shrinking the
 * window never pushes the content above off screen and growing it back
 * restores the choice.
 */
export function useResizablePaneHeight({
  storageKey,
  defaultHeight,
  min,
  maxViewportFraction = 0.75,
  keyStep = 16,
  keyPageStep = 64,
}: {
  storageKey: string;
  defaultHeight: number;
  min: number;
  maxViewportFraction?: number;
  keyStep?: number;
  keyPageStep?: number;
}) {
  const [height, setHeight] = useState<number>(() => {
    try {
      return parseStoredPaneHeight(window.localStorage.getItem(storageKey), min, defaultHeight);
    } catch {
      return defaultHeight;
    }
  });
  const [viewportHeight, setViewportHeight] = useState(readViewportHeight);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onResize = () => setViewportHeight(readViewportHeight());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const clamp = useCallback(
    (value: number) => clampPaneHeight(value, { min, viewportHeight, maxViewportFraction }),
    [min, viewportHeight, maxViewportFraction],
  );
  const shownHeight = clamp(height);
  const maxHeight = clamp(Number.MAX_SAFE_INTEGER);

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, String(height));
    } catch {
      /* the height just won't survive a reload */
    }
  }, [storageKey, height]);

  const [isResizing, setIsResizing] = useState(false);
  const dragRef = useRef<{ startY: number; startHeight: number } | null>(null);

  const onPointerDown = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragRef.current = { startY: e.clientY, startHeight: shownHeight };
      setIsResizing(true);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* unsupported in some test environments */
      }
    },
    [shownHeight],
  );

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      setHeight(clamp(drag.startHeight + (drag.startY - e.clientY)));
    },
    [clamp],
  );

  const endResize = useCallback(() => {
    dragRef.current = null;
    setIsResizing(false);
  }, []);

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      const step = e.shiftKey ? keyPageStep : keyStep;
      let next: number;
      switch (e.key) {
        case 'ArrowUp':
          next = shownHeight + step;
          break;
        case 'ArrowDown':
          next = shownHeight - step;
          break;
        case 'PageUp':
          next = shownHeight + keyPageStep;
          break;
        case 'PageDown':
          next = shownHeight - keyPageStep;
          break;
        case 'Home':
          next = min;
          break;
        case 'End':
          next = maxHeight;
          break;
        default:
          return;
      }
      e.preventDefault();
      setHeight(clamp(next));
    },
    [shownHeight, maxHeight, min, clamp, keyStep, keyPageStep],
  );

  const resetHeight = useCallback(() => setHeight(defaultHeight), [defaultHeight]);

  useEffect(() => {
    if (!isResizing) return undefined;
    const prevSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'row-resize';
    return () => {
      document.body.style.userSelect = prevSelect;
      document.body.style.cursor = prevCursor;
    };
  }, [isResizing]);

  const handleProps = {
    role: 'separator' as const,
    tabIndex: 0,
    'aria-orientation': 'horizontal' as const,
    'aria-valuenow': shownHeight,
    'aria-valuemin': min,
    'aria-valuemax': maxHeight,
    onPointerDown,
    onPointerMove,
    onPointerUp: endResize,
    onPointerCancel: endResize,
    onKeyDown,
    onDoubleClick: resetHeight,
  };

  return { height: shownHeight, isResizing, handleProps, resetHeight };
}

export default useResizablePaneHeight;
