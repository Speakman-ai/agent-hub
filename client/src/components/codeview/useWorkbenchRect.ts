import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import {
  codeViewWorkbenchHeld,
  rectOfElement,
  sameRect,
  subscribeCodeViewHolds,
  type CodeViewApi,
  type CodeViewRect,
  type CodeViewSnapshotPart,
} from './codeViewModel';

export function useCodeViewHeld(): boolean {
  return useSyncExternalStore(subscribeCodeViewHolds, codeViewWorkbenchHeld, () => false);
}

/** Decode before mounting, then give the committed images a paint before hiding
 * native views. A rejected capture/decoder still hides them, without an image.
 */
export async function decodeWorkbenchSnapshots(parts: CodeViewSnapshotPart[]): Promise<void> {
  await Promise.all(
    parts.map(async (part) => {
      const image = new Image();
      image.src = part.dataUrl;
      if (image.decode) await image.decode();
    }),
  );
}
const painted = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

type WorkbenchStill = {
  dataUrl: string;
  style: { left: string; top: string; width: string; height: string };
};

/** Store fractions of the captured slot before asynchronous image decoding.
 * CSS then follows every later layout change, even while native views are hidden
 * on a legacy desktop and without waiting for another observer/render cycle.
 */
function relativeStills(
  parts: CodeViewSnapshotPart[],
  bounds: CodeViewRect | null,
): WorkbenchStill[] {
  return parts.flatMap((part) => {
    // New hosts provide the exact frame; older apps use the last reported slot.
    const frame = part.frame ?? bounds;
    if (!frame || frame.width <= 0 || frame.height <= 0) return [];
    return [
      {
        dataUrl: part.dataUrl,
        style: {
          left: `${((part.x - frame.x) / frame.width) * 100}%`,
          top: `${((part.y - frame.y) / frame.height) * 100}%`,
          width: `${(part.width / frame.width) * 100}%`,
          height: `${(part.height / frame.height) * 100}%`,
        },
      },
    ];
  });
}

/** Rect reporting stays live during a hold; native visibility is a separate
 * acknowledged operation. Serialize swaps, invalidate captures on close, and
 * retain the still until Electron has put the live views back in place.
 */
export function useWorkbenchRect(params: {
  api: CodeViewApi | null;
  slot: RefObject<HTMLElement | null>;
  active: boolean;
  held: boolean;
  layoutKey: string;
}): WorkbenchStill[] {
  const { api, slot, active, held, layoutKey } = params;
  const sent = useRef<CodeViewRect | null | undefined>(undefined);
  const current = useRef({ active });
  current.current = { active };
  const queue = useRef(Promise.resolve());
  const frozen = useRef(false);
  const legacyVisibility = useRef(false);
  const legacyHidden = useRef(false);
  const [snapshots, setSnapshots] = useState<WorkbenchStill[]>([]);

  useEffect(() => {
    if (!api) return;
    const measure = () => {
      const rect = active ? rectOfElement(slot.current) : null;
      // Older desktop builds only support hiding through setRect(null).
      const visibleRect = legacyHidden.current ? null : rect;
      if (sent.current !== undefined && sameRect(sent.current, visibleRect)) return;
      sent.current = visibleRect;
      api.setRect(visibleRect);
    };
    // Only the swap changes legacyHidden, after capture, decode and paint.
    // ResizeObserver also delivers an initial callback, so skipping measure
    // here alone cannot protect an asynchronous capture.
    measure();
    window.addEventListener('resize', measure);
    const viewport = window.visualViewport;
    viewport?.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (slot.current) observer?.observe(slot.current);
    observer?.observe(document.documentElement);
    const timer = window.setInterval(measure, 750);
    return () => {
      window.removeEventListener('resize', measure);
      viewport?.removeEventListener('resize', measure);
      observer?.disconnect();
      window.clearInterval(timer);
    };
  }, [api, slot, active, held, layoutKey]);

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    const hide = async (hidden: boolean) => {
      if (api.setOverlayHidden && !legacyVisibility.current) {
        try {
          await api.setOverlayHidden(hidden);
          return;
        } catch {
          // An unavailable IPC must never leave native views over app UI.
          legacyVisibility.current = true;
        }
      }
      legacyHidden.current = hidden;
      const rect = hidden || !current.current.active ? null : rectOfElement(slot.current);
      sent.current = rect;
      api.setRect(rect);
    };
    const swap = async () => {
      if (cancelled) return;
      if (!active || !held) {
        await hide(false);
        frozen.current = false;
        if (!cancelled) setSnapshots([]);
        return;
      }
      // A popup reopened before restore ran: keep the original image/focus.
      if (frozen.current) return;
      let parts: WorkbenchStill[] = [];
      try {
        // Bound capture time: even an unresponsive renderer must not cover a dialog forever.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          parts = await Promise.race([
            api.snapshot().then(async (result) => {
              // The host returns page coordinates fitted to the latest reported
              // slot. Preserve that coordinate frame through decode and paint.
              const stills = relativeStills(result, sent.current ?? rectOfElement(slot.current));
              await decodeWorkbenchSnapshots(result);
              return stills;
            }),
            new Promise<WorkbenchStill[]>((resolve) => {
              timer = setTimeout(() => resolve([]), 1000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      } catch {
        parts = [];
      }
      if (cancelled) return;
      flushSync(() => setSnapshots(parts));
      if (parts.length) await painted();
      if (!cancelled) {
        await hide(true);
        frozen.current = true;
      }
    };
    queue.current = queue.current.then(swap, swap);
    return () => {
      cancelled = true;
    };
  }, [api, slot, active, held]);

  useEffect(
    () => () => {
      if (!api) return;
      sent.current = null;
      api.setRect(null);
    },
    [api],
  );
  return snapshots;
}
