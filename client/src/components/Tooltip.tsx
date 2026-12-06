import { workbenchOverlay } from './codeview/workbenchOverlay';
import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';

export const TOOLTIP_DELAY_MS = 300;

type TriggerProps = {
  onMouseEnter?: (e: MouseEvent<HTMLElement>) => void;
  onMouseLeave?: (e: MouseEvent<HTMLElement>) => void;
  onFocus?: (e: FocusEvent<HTMLElement>) => void;
  onBlur?: (e: FocusEvent<HTMLElement>) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
  'aria-describedby'?: string;
};

interface TooltipProps {
  label: string;
  /** A single element that accepts mouse, focus and key handlers (usually a button). */
  children: ReactElement<TriggerProps>;
  placement?: 'top' | 'bottom';
  delayMs?: number;
}

/**
 * Hover and keyboard-focus tooltip. Rendered into a portal with fixed
 * positioning so it is not clipped by scrolling containers like the sidebar.
 */
export default function Tooltip({
  label,
  children,
  placement = 'top',
  delayMs = TOOLTIP_DELAY_MS,
}: TooltipProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [codeSurface, setCodeSurface] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchor = useRef<HTMLElement | null>(null);

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  const show = useCallback(
    (el: HTMLElement) => {
      anchor.current = el;
      setCodeSurface(!!el.closest('.code-view-surface'));
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        timer.current = null;
        setOpen(true);
      }, delayMs);
    },
    [delayMs],
  );

  const hide = useCallback(() => {
    clear();
    setOpen(false);
  }, []);

  useEffect(() => clear, []);

  useLayoutEffect(() => {
    if (!open || !anchor.current) return;
    const r = anchor.current.getBoundingClientRect();
    setPos({
      left: r.left + r.width / 2,
      top: placement === 'top' ? r.top - 6 : r.bottom + 6,
    });
  }, [open, placement]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') hide();
    };
    const onScroll = () => hide();
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, hide]);

  const p = children.props;
  const trigger = cloneElement(children, {
    onMouseEnter: (e: MouseEvent<HTMLElement>) => {
      p.onMouseEnter?.(e);
      show(e.currentTarget);
    },
    onMouseLeave: (e: MouseEvent<HTMLElement>) => {
      p.onMouseLeave?.(e);
      hide();
    },
    onFocus: (e: FocusEvent<HTMLElement>) => {
      p.onFocus?.(e);
      show(e.currentTarget);
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      p.onBlur?.(e);
      hide();
    },
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      p.onKeyDown?.(e);
      if (e.key === 'Escape') hide();
    },
    'aria-describedby': open
      ? [p['aria-describedby'], id].filter(Boolean).join(' ')
      : p['aria-describedby'],
  });

  return (
    <>
      {trigger}
      {open &&
        createPortal(
          <div
            {...workbenchOverlay}
            id={id}
            role="tooltip"
            className={`${codeSurface ? 'code-view-surface ' : ''}pointer-events-none fixed z-[1000] whitespace-nowrap rounded border border-gray-700 bg-gray-900 px-2 py-1 text-[11px] text-gray-200 shadow-lg`}
            style={{
              left: pos?.left ?? 0,
              top: pos?.top ?? 0,
              transform: placement === 'top' ? 'translate(-50%, -100%)' : 'translate(-50%, 0)',
              visibility: pos ? 'visible' : 'hidden',
            }}
          >
            {label}
          </div>,
          document.body,
        )}
    </>
  );
}
