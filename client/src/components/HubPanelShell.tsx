import type { MouseEvent, ReactNode } from 'react';
import { BookOpen, Kanban, Layers, MessageSquare } from 'lucide-react';
import {
  PANEL_TABS,
  resolvePanelLink,
  type PanelLinkTarget,
  type PanelTab,
} from '../utils/navigation';
import { fileRefFromElement, type FileRef } from '../utils/fileRef';

const TAB_LABELS: Record<PanelTab, string> = {
  chat: 'Chat',
  board: 'Board',
  epic: 'Epic',
  wiki: 'Wiki',
};

const TAB_ICONS: Record<PanelTab, typeof MessageSquare> = {
  chat: MessageSquare,
  board: Kanban,
  epic: Layers,
  wiki: BookOpen,
};

type Props = {
  projectId: string;
  sessionName?: string | null;
  /** Null when the panel shows a view outside the four tabs (a PR, a ticket). */
  activeTab: PanelTab | null;
  onSelectTab: (tab: PanelTab) => void;
  onOpenLink: (target: PanelLinkTarget) => void;
  /** Desktop Code mode only: open a file reference clicked in the panel in the editor. */
  onOpenFile?: ((ref: FileRef) => void) | null;
  /** Defaults to the page origin; injectable for tests. */
  origin?: string;
  /** An action beside the session name (Review). */
  headerAction?: ReactNode;
  children: ReactNode;
};

/**
 * The compact Hub panel that sits beside the desktop editor: a session header
 * and a tab strip over the normal app views. Card, epic and wiki links clicked
 * anywhere inside switch the panel tab instead of opening the full app.
 */
export default function HubPanelShell({
  projectId,
  sessionName,
  activeTab,
  onSelectTab,
  onOpenLink,
  onOpenFile,
  origin,
  headerAction,
  children,
}: Props) {
  const handleClickCapture = (event: MouseEvent<HTMLDivElement>) =>
    panelClickCapture(event, { projectId, origin, onOpenFile, onOpenLink });

  return (
    <div
      className="flex min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-hidden"
      data-testid="hub-panel"
      data-code-mode-files={onOpenFile ? '' : undefined}
      onClickCapture={handleClickCapture}
    >
      <header className="flex-shrink-0 border-b border-gray-800 bg-gray-900">
        <div className="flex min-w-0 items-center gap-2 px-3 pt-2">
          <div
            className="min-w-0 flex-1 truncate text-sm font-medium text-gray-200"
            data-testid="hub-panel-session-name"
            title={sessionName || undefined}
          >
            {sessionName || 'Session'}
          </div>
          {headerAction}
        </div>
        <div role="tablist" aria-label="Panel" className="flex min-w-0 px-1">
          {PANEL_TABS.map((tab) => {
            const Icon = TAB_ICONS[tab];
            const selected = tab === activeTab;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid={`hub-panel-tab-${tab}`}
                onClick={() => onSelectTab(tab)}
                className={`flex min-w-0 flex-1 items-center justify-center gap-1.5 border-b-2 px-1 py-2 text-xs transition-colors ${
                  selected
                    ? 'border-sky-400 text-white'
                    : 'border-transparent text-gray-400 hover:text-gray-200'
                }`}
              >
                <Icon size={14} className="flex-shrink-0" aria-hidden />
                <span className="truncate">{TAB_LABELS[tab]}</span>
              </button>
            );
          })}
        </div>
      </header>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}</div>
    </div>
  );
}

/**
 * Click handling for a compact session column: a file reference opens in the
 * editor, and a card, epic or wiki link on this Hub goes to `onOpenLink`
 * instead of navigating. Anything else keeps its normal behavior.
 */
export function panelClickCapture(
  event: MouseEvent<HTMLElement>,
  opts: {
    projectId: string;
    origin?: string;
    onOpenFile?: ((ref: FileRef) => void) | null;
    onOpenLink: (target: PanelLinkTarget) => void;
  },
): void {
  if (event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (opts.onOpenFile) {
    const ref = fileRefFromElement(event.target as Element | null);
    // A drag that selected text is not a click on the path.
    const selecting = !!window.getSelection?.()?.toString();
    if (ref && !selecting) {
      event.preventDefault();
      event.stopPropagation();
      opts.onOpenFile(ref);
      return;
    }
  }
  const anchor = (event.target as Element | null)?.closest?.('a[href]');
  if (!anchor) return;
  const target = resolvePanelLink(
    anchor.getAttribute('href'),
    opts.origin ?? window.location.origin,
    opts.projectId,
  );
  if (!target) return;
  event.preventDefault();
  event.stopPropagation();
  opts.onOpenLink(target);
}

export function HubPanelNoEpic({ loading }: { loading: boolean }) {
  return (
    <div
      className="code-pane-state flex flex-1 items-center justify-center p-6 text-center text-sm text-gray-500"
      data-testid="hub-panel-no-epic"
    >
      {loading ? 'Loading the session…' : 'This session is not linked to an epic.'}
    </div>
  );
}

/**
 * The app's main content column. With `panel` set it carries the panel header
 * and tab strip; without it, it is the plain column the full app always had.
 */
export function HubPanelFrame({
  panel,
  children,
}: {
  panel: Omit<Props, 'children'> | null;
  children: ReactNode;
}) {
  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
      {panel ? <HubPanelShell {...panel}>{children}</HubPanelShell> : children}
    </div>
  );
}
