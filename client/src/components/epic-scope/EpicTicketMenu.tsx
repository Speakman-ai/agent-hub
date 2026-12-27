import { useEffect, useRef, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, FileText, Play } from 'lucide-react';
import { workbenchOverlay } from '../codeview/workbenchOverlay';
import { ticketStartBlock } from '@shared/utils/epicTicketStart';

const MENU_WIDTH = 220;
const MENU_HEIGHT = 130;

/** Right-click menu for a ticket in an epic: start it, open its session, or open the ticket. */
export default function EpicTicketMenu({
  ticket,
  columnName,
  x,
  y,
  starting,
  onStart,
  onOpenSession,
  onOpenCard,
  onClose,
}: {
  ticket: any;
  columnName: string;
  x: number;
  y: number;
  starting?: boolean;
  onStart?: (ticket: any) => void;
  onOpenSession?: (ticket: any) => void;
  onOpenCard?: (ticket: any) => void;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const block = ticketStartBlock(ticket, columnName);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('scroll', onClose, true);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('scroll', onClose, true);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  // Focus returns to the ticket when the menu closes.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    rootRef.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
    return () => opener?.focus?.({ preventScroll: true });
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [
      ...(rootRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? []),
    ];
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const step = e.key === 'ArrowDown' ? 1 : -1;
    items[(at + step + items.length) % items.length].focus();
  };

  const pick = (action?: (ticket: any) => void) => () => {
    onClose();
    action?.(ticket);
  };
  const itemClass =
    'w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-gray-200 hover:bg-white/[0.06] focus:bg-white/[0.06] focus:outline-none disabled:text-gray-600 disabled:hover:bg-transparent';

  return createPortal(
    <div
      {...workbenchOverlay}
      ref={rootRef}
      role="menu"
      aria-label={`Actions for ${ticket.title}`}
      data-testid="epic-ticket-menu"
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-[60] rounded-lg border border-white/10 bg-gray-900/95 backdrop-blur shadow-2xl shadow-black/50 py-1 text-sm"
      style={{
        left: Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8)),
        top: Math.max(8, Math.min(y, window.innerHeight - MENU_HEIGHT - 8)),
        width: MENU_WIDTH,
      }}
    >
      {onStart && (
        <button
          type="button"
          role="menuitem"
          disabled={!!block || starting}
          onClick={pick(onStart)}
          data-testid="epic-ticket-start"
          className={itemClass}
        >
          <Play size={14} className="shrink-0 opacity-80" />
          <span className="min-w-0">
            {starting ? 'Starting…' : 'Start session'}
            {block && <span className="block text-[10px] text-gray-500">{block}</span>}
          </span>
        </button>
      )}
      {ticket.session_id && onOpenSession && (
        <button
          type="button"
          role="menuitem"
          onClick={pick(onOpenSession)}
          data-testid="epic-ticket-open-session"
          className={itemClass}
        >
          <ExternalLink size={14} className="shrink-0 opacity-80" />
          Open session
        </button>
      )}
      {onOpenCard && (
        <button type="button" role="menuitem" onClick={pick(onOpenCard)} className={itemClass}>
          <FileText size={14} className="shrink-0 opacity-80" />
          Open ticket
        </button>
      )}
    </div>,
    document.body,
  );
}
