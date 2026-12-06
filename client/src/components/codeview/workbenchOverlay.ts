import { useLayoutEffect, type RefObject } from 'react';
import {
  codeViewWorkbenchHeld,
  holdCodeViewWorkbench,
  rectOfElement,
  type CodeViewRect,
} from './codeViewModel';

/** Spread on the painted root of every popup (and each outlying submenu).
 * Register the backdrop too when it paints a scrim, but not transparent
 * click-away layers. No effect outside the desktop Code view.
 */
export const workbenchOverlay = { 'data-workbench-overlay': '' } as const;
export const WORKBENCH_OVERLAY_SELECTOR = '[data-workbench-overlay]';

export function rectsOverlap(a: CodeViewRect | null, b: CodeViewRect | null): boolean {
  return (
    !!a &&
    !!b &&
    a.width > 0 &&
    a.height > 0 &&
    b.width > 0 &&
    b.height > 0 &&
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

/** One observer per visible workbench, including portals elsewhere in the page.
 * Measure while popups exist so CSS transitions, scrolling and moving anchors
 * are covered as well as React commits. Nested popups share this single hold.
 */
export function useWorkbenchOverlays(active: boolean, slot: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    if (!active) return;
    let release: (() => void) | undefined;
    let frame = 0;
    let interactionFrame = 0;
    const check = () => {
      cancelAnimationFrame(frame);
      const overlays = [...document.querySelectorAll(WORKBENCH_OVERLAY_SELECTOR)];
      const bounds = rectOfElement(slot.current);
      const overlaps = overlays.some((element) => {
        const style = getComputedStyle(element);
        return (
          style.visibility !== 'hidden' &&
          style.display !== 'none' &&
          style.opacity !== '0' &&
          rectsOverlap(bounds, rectOfElement(element))
        );
      });
      if (overlaps && !release) release = holdCodeViewWorkbench();
      if (!overlaps && release) {
        release();
        release = undefined;
      }
      if (overlays.length) frame = requestAnimationFrame(check);
    };
    // Mouse focus transfers before the click opens a menu. Let React commit
    // and the overlap observer acquire its hold before accepting page focus.
    // Start on pointerup/click, not pointerdown: a long press may still open a menu.
    const settleInteraction = () => {
      cancelAnimationFrame(interactionFrame);
      interactionFrame = requestAnimationFrame(() => {
        interactionFrame = requestAnimationFrame(() => {
          check();
          if (!codeViewWorkbenchHeld()) window.electronAPI?.codeView?.confirmPageFocus?.();
        });
      });
    };
    const events = ['pointerup', 'click', 'keydown'] as const;
    for (const event of events) document.addEventListener(event, settleInteraction, true);
    const observer = new MutationObserver(check);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-workbench-overlay', 'class', 'style', 'hidden'],
    });
    window.addEventListener('resize', check);
    document.addEventListener('scroll', check, true);
    check();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(interactionFrame);
      for (const event of events) document.removeEventListener(event, settleInteraction, true);
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', check);
      document.removeEventListener('scroll', check, true);
      release?.();
    };
  }, [active, slot]);
}
