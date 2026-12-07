import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { workbenchOverlay } from './codeview/workbenchOverlay';

/**
 * A top bar dropdown. The panel is registered as a workbench overlay so the
 * desktop app moves its native editor out of the way while it is open.
 */
export default function TopBarMenu({
  label,
  trigger,
  triggerClassName = 'rounded p-1 text-gh-muted hover:bg-gh-overlay hover:text-gh-fg',
  rootClassName = 'shrink-0',
  panelClassName = 'w-64',
  align = 'right',
  testId,
  onOpen,
  children,
}: {
  label: string;
  trigger: ReactNode;
  triggerClassName?: string;
  /** Sizing of the menu's slot; a shrinkable trigger passes `min-w-0` and a width cap. */
  rootClassName?: string;
  panelClassName?: string;
  align?: 'left' | 'right';
  testId?: string;
  onOpen?: () => void;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', key);
    };
  }, [open]);

  return (
    <div className={`electron-no-drag relative min-w-0 ${rootClassName}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-testid={testId}
        className={triggerClassName}
        onClick={() => {
          if (!open) onOpen?.();
          setOpen((value) => !value);
        }}
      >
        {trigger}
      </button>
      {open && (
        <div
          id={id}
          role="menu"
          aria-label={label}
          data-testid={testId ? `${testId}-panel` : undefined}
          {...workbenchOverlay}
          className={`absolute ${align === 'right' ? 'right-0' : 'left-0'} top-full z-50 mt-1 max-h-[70vh] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-md border border-gh-border bg-gh-subtle py-1 text-[13px] text-gh-fg shadow-xl ${panelClassName}`}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}
