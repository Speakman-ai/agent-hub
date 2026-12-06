import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { holdCodeViewWorkbench } from './codeViewModel';

/** A title-bar dropdown must hold the native editor until its last child closes. */
export default function TitleBarMenu({
  label,
  panelLabel = label,
  icon,
  children,
  panelClassName = 'w-[460px]',
}: {
  label: string;
  panelLabel?: string;
  icon: ReactNode;
  children: ReactNode;
  panelClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const release = holdCodeViewWorkbench();
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false);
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
      release();
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', key);
    };
  }, [open]);

  return (
    <div className="electron-no-drag relative shrink-0" ref={menuRef}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-controls={id}
        className="rounded p-1 text-gh-muted hover:bg-gh-overlay hover:text-gh-fg"
        onClick={() => setOpen((value) => !value)}
      >
        {icon}
      </button>
      {open && (
        <div
          id={id}
          role="dialog"
          aria-label={panelLabel}
          data-code-view-hold=""
          className={`absolute right-0 top-full z-40 mt-2 max-w-[calc(100vw-2rem)] rounded-md border border-gh-border bg-gh-subtle text-gh-fg shadow-xl ${panelClassName}`}
        >
          {children}
        </div>
      )}
    </div>
  );
}
