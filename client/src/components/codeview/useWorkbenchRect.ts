import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import {
  codeViewWorkbenchHeld,
  holdCodeViewWorkbench,
  rectOfElement,
  sameRect,
  subscribeCodeViewHolds,
  type CodeViewApi,
  type CodeViewRect,
  type CodeViewSnapshotPart,
} from './codeViewModel';

/** A safety net for moves no observer sees (a sibling above changes, an animation ends). */
const REMEASURE_MS = 750;

/** True while anything holds the workbench off screen (see `holdCodeViewWorkbench`). */
export function useCodeViewHeld(): boolean {
  return useSyncExternalStore(subscribeCodeViewHolds, codeViewWorkbenchHeld, () => false);
}

/** Open dialogs that must not sit under the editor: modal dialogs, or anything that opts in. */
export const CODE_VIEW_MODAL_SELECTOR = '[aria-modal="true"], [data-code-view-hold]';

/**
 * While the Code view is on screen, holds the workbench for as long as a
 * modal dialog is open anywhere in the page (a step log, help, a bug report),
 * so the native editor view neither hides it nor takes its clicks. The
 * rectangle comes back when the last one closes.
 */
export function useModalDialogHold(active: boolean): void {
  useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined;
    let release: (() => void) | null = null;
    const check = () => {
      const open = !!document.querySelector(CODE_VIEW_MODAL_SELECTOR);
      if (open && !release) release = holdCodeViewWorkbench();
      if (!open && release) {
        release();
        release = null;
      }
    };
    check();
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(check);
    observer?.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-modal', 'data-code-view-hold'],
    });
    return () => {
      observer?.disconnect();
      release?.();
    };
  }, [active]);
}

/**
 * Reports the slot element's rectangle to Electron main so the workbench sits
 * exactly over it, and null whenever the Code view is not on screen. While
 * `held`, the workbench is hidden and the returned still images are drawn in
 * its place: they are taken first, so the swap does not flash.
 *
 * `layoutKey` changes when the slot can move without changing size (the chat
 * column switching sides), so it is measured again.
 */
export function useWorkbenchRect(params: {
  api: CodeViewApi | null;
  slot: RefObject<HTMLElement | null>;
  active: boolean;
  held: boolean;
  layoutKey: string;
}): CodeViewSnapshotPart[] {
  const { api, slot, active, held, layoutKey } = params;
  // What main was last told; undefined before anything was sent.
  const sent = useRef<CodeViewRect | null | undefined>(undefined);
  const [snapshots, setSnapshots] = useState<CodeViewSnapshotPart[]>([]);

  useEffect(() => {
    if (!api) return undefined;
    const send = (rect: CodeViewRect | null) => {
      if (sent.current !== undefined && sameRect(sent.current, rect)) return;
      sent.current = rect;
      api.setRect(rect);
    };
    if (!active) {
      setSnapshots([]);
      if (sent.current !== undefined && sent.current !== null) send(null);
      return undefined;
    }
    const measure = () => send(rectOfElement(slot.current));

    if (held) {
      let cancelled = false;
      const hide = () => {
        if (!cancelled) send(null);
      };
      if (typeof api.snapshot === 'function' && sent.current) {
        api
          .snapshot()
          .then((parts) => {
            if (cancelled) return;
            setSnapshots(Array.isArray(parts) ? parts : []);
            hide();
          })
          .catch(hide);
      } else {
        hide();
      }
      return () => {
        cancelled = true;
      };
    }

    setSnapshots([]);
    measure();
    window.addEventListener('resize', measure);
    const viewport = window.visualViewport;
    viewport?.addEventListener('resize', measure);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      if (slot.current) observer.observe(slot.current);
      observer.observe(document.documentElement);
    }
    const timer = window.setInterval(measure, REMEASURE_MS);
    return () => {
      window.removeEventListener('resize', measure);
      viewport?.removeEventListener('resize', measure);
      observer?.disconnect();
      window.clearInterval(timer);
    };
  }, [api, slot, active, held, layoutKey]);

  // Leaving the page (route change, session page unmounted) always hides the workbench.
  useEffect(
    () => () => {
      if (api && sent.current) {
        sent.current = null;
        api.setRect(null);
      }
    },
    [api],
  );

  return snapshots;
}
