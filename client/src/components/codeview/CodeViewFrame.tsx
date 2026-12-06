import { workbenchOverlay, useWorkbenchOverlays } from './workbenchOverlay';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import {
  FileText,
  Layers,
  MessageSquare,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  RotateCw,
} from 'lucide-react';
import { layout as layoutTokens } from '@shared/designTokens';
import CodeModeFallbackBanner from '../CodeModeFallbackBanner';
import EpicView from '../EpicView';
import { ActiveTaskSessionsProvider } from '../ActiveTaskSessionsContext';
import { HubPanelNoEpic, panelClickCapture } from '../HubPanelShell';
import CodeViewCardTab from './CodeViewCardTab';
import type { SessionView } from './sessionViews';
import type { CodeViewController } from './useCodeView';
import { useCodeViewSession } from './useCodeViewSession';
import { useCodeViewHeld, useWorkbenchRect } from './useWorkbenchRect';
import {
  CHAT_MIN_WIDTH,
  DEFAULT_CHAT_WIDTH,
  WORKBENCH_MIN_WIDTH,
  chatWidthAtPointer,
  clampChatWidth,
  describeCodeViewStatus,
  holdCodeViewWorkbench,
  type ColumnTab,
  type MainViewTarget,
} from './codeViewModel';

const TABS: Array<{ id: ColumnTab; label: string; Icon: typeof MessageSquare }> = [
  { id: 'chat', label: 'Chat', Icon: MessageSquare },
  { id: 'card', label: 'Card', Icon: FileText },
  { id: 'epic', label: 'Epic', Icon: Layers },
];

const KEY_STEP = 16;

export interface CodeViewEpicProps {
  project?: unknown;
  agents?: unknown[];
  refreshKey?: unknown;
  activeTasks?: Record<string, unknown>;
  onNavigateToSession?: (agentId: string, sessionId: string) => void;
  onOpenPull?: (projectId: string, prNumber: number) => void;
  onOpenQaPlan?: (projectId: string, planId: string) => void;
}

/**
 * The session page with the Code view: the workbench rectangle (Electron main
 * lays the session's editor over it) and the session's own chat in a column
 * beside it. When the Code view is not on screen it renders only the chat,
 * in the same element, so switching views never remounts the chat.
 */
export default function CodeViewFrame({
  controller,
  epic,
  onOpenView,
  children,
}: {
  controller: CodeViewController;
  epic: CodeViewEpicProps;
  onOpenView: (target: MainViewTarget) => void;
  children: ReactNode;
}) {
  const { api, onScreen: active, session, layout, column } = controller;
  const chatRef = useRef<HTMLDivElement | null>(null);
  const [chatFocused, setChatFocused] = useState(false);
  const [focusChat, setFocusChat] = useState<{ sessionId: string; hubUrl: string } | null>(null);
  useEffect(() => {
    if (!api || !active || !session) return;
    const mine = (event: { sessionId: string; hubUrl?: string }) =>
      event.sessionId === session.sessionId && (!event.hubUrl || event.hubUrl === session.hubUrl);
    const offFocus = api.onPaneFocus?.((event) => {
      if (mine(event)) setChatFocused(event.pane === 'panel');
    });
    const offChat = api.onFocusPanelTab?.((event) => {
      if (mine(event) && event.tab === 'chat') setFocusChat(session);
    });
    return () => {
      offFocus?.();
      offChat?.();
    };
  }, [api, active, session]);
  useEffect(() => {
    if (
      !active ||
      !focusChat ||
      focusChat.sessionId !== session?.sessionId ||
      focusChat.hubUrl !== session.hubUrl ||
      layout.collapsed ||
      column.tab !== 'chat'
    )
      return;
    const frame = requestAnimationFrame(() => {
      const column = chatRef.current;
      const input = column?.querySelector<HTMLElement>(
        'textarea[data-message-composer]:not([disabled])',
      );
      (input ?? column)?.focus();
      setFocusChat(null);
    });
    return () => {
      cancelAnimationFrame(frame);
      setFocusChat((pending) => (pending === focusChat ? null : pending));
    };
  }, [active, focusChat, session, layout.collapsed, column.tab]);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const releaseDrag = useRef<(() => void) | null>(null);
  useWorkbenchOverlays(active, slotRef);
  const held = useCodeViewHeld();
  const collapsed = active && layout.collapsed;
  const side = layout.side;
  const width = dragWidth ?? layout.width;

  const snapshots = useWorkbenchRect({
    api,
    slot: slotRef,
    active,
    held,
    layoutKey: `${side}:${collapsed}:${layout.width}`,
  });
  const { status, error, dismiss, retry } = useCodeViewSession({
    api,
    session,
    active,
    onFailure: () => controller.setView('chat'),
  });

  const endDrag = useCallback(() => {
    releaseDrag.current?.();
    releaseDrag.current = null;
    setDragWidth((w) => {
      if (w !== null) controller.updateLayout({ width: w });
      return null;
    });
  }, [controller]);
  // A drag or menu never outlives the Code view.
  useEffect(() => {
    if (!active) {
      endDrag();
      setMenuOpen(false);
    }
  }, [active, endDrag]);
  useEffect(() => () => releaseDrag.current?.(), []);

  const onDividerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    releaseDrag.current?.();
    releaseDrag.current = holdCodeViewWorkbench();
    setDragWidth(layout.width);
  };
  const onDividerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (dragWidth === null || !rowRef.current) return;
    const row = rowRef.current.getBoundingClientRect();
    setDragWidth(
      clampChatWidth(
        chatWidthAtPointer(side, row, event.clientX),
        row.width - layoutTokens.divider,
      ),
    );
  };
  const onDividerKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const grow = side === 'right' ? 'ArrowLeft' : 'ArrowRight';
    const shrink = side === 'right' ? 'ArrowRight' : 'ArrowLeft';
    if (event.key !== grow && event.key !== shrink) return;
    event.preventDefault();
    const total = rowRef.current?.getBoundingClientRect().width;
    controller.updateLayout({
      width: clampChatWidth(
        layout.width + (event.key === grow ? KEY_STEP : -KEY_STEP),
        total ? total - layoutTokens.divider : null,
      ),
    });
  };

  const projectId = session?.projectId ?? '';
  const statusLine = describeCodeViewStatus(status);
  const failed = status?.state === 'error';
  const workbenchOrder = side === 'right' ? 0 : 2;
  const chatOrder = side === 'right' ? 2 : 0;

  const onColumnClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!active) return;
    panelClickCapture(event, {
      projectId,
      onOpenFile: controller.openFile,
      onOpenLink: controller.openLink,
    });
  };

  return (
    <div
      ref={rowRef}
      className={`flex min-h-0 min-w-0 flex-1 overflow-hidden ${active ? 'flex-row bg-gh-canvas' : 'flex-col'}`}
      data-testid={active ? 'code-view' : undefined}
    >
      {active ? (
        <div
          ref={slotRef}
          className="relative min-w-0 flex-1 overflow-hidden bg-gh-canvas"
          style={{ order: workbenchOrder }}
          data-testid="code-view-workbench"
        >
          {snapshots.map((part, i) => (
            <img
              key={i}
              src={part.dataUrl}
              alt=""
              aria-hidden
              draggable={false}
              className="pointer-events-none absolute select-none"
              style={part.style}
            />
          ))}
          {snapshots.length === 0 && statusLine ? (
            <div
              className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center text-sm text-gh-muted"
              data-testid="code-view-status"
              role={failed ? 'alert' : 'status'}
            >
              <span className={failed ? 'text-gh-danger' : undefined}>{statusLine}</span>
              {failed ? (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={retry}
                    className="inline-flex items-center gap-1 rounded-md border border-gh-border px-2.5 py-1 text-xs text-gh-fg hover:bg-gh-overlay"
                    data-testid="code-view-retry"
                  >
                    <RotateCw size={12} aria-hidden />
                    Retry
                  </button>
                  <button
                    type="button"
                    onClick={() => controller.setView('chat')}
                    className="rounded-md border border-gh-border px-2.5 py-1 text-xs text-gh-fg hover:bg-gh-overlay"
                  >
                    Use the Chat view
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {active && !collapsed ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the chat"
          aria-valuemin={CHAT_MIN_WIDTH}
          aria-valuenow={width}
          tabIndex={0}
          title="Drag to resize the chat. Double-click to reset."
          onPointerDown={onDividerDown}
          onPointerMove={onDividerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onDoubleClick={() => controller.updateLayout({ width: DEFAULT_CHAT_WIDTH })}
          onKeyDown={onDividerKey}
          className="group relative flex-shrink-0 cursor-col-resize touch-none focus:outline-none"
          style={{ order: 1, width: 5 }}
          data-testid="code-view-divider"
        >
          <div
            className={`absolute inset-y-0 ${side === 'right' ? 'left-0' : 'right-0'} ${
              dragWidth !== null
                ? 'bg-gh-accent'
                : 'bg-gh-borderMuted group-hover:bg-gh-border group-focus-visible:bg-gh-accent'
            }`}
            style={{ width: layoutTokens.divider }}
          />
        </div>
      ) : null}
      {collapsed ? (
        <div
          className={`flex flex-shrink-0 flex-col items-center bg-gh-subtle py-1 ${
            side === 'right' ? 'border-l' : 'border-r'
          } border-gh-borderMuted`}
          style={{ order: chatOrder, width: 36 }}
        >
          <button
            type="button"
            onClick={() => controller.updateLayout({ collapsed: false })}
            className="rounded p-1.5 text-gh-muted hover:bg-gh-overlay hover:text-gh-fg"
            aria-label="Show the chat"
            title="Show the chat"
            data-testid="code-view-show-chat"
          >
            <MessageSquare size={16} aria-hidden />
          </button>
        </div>
      ) : null}
      <div
        className={`${collapsed ? 'hidden' : 'flex'} min-h-0 flex-col overflow-hidden ${
          active ? 'relative flex-shrink-0' : 'min-w-0 flex-1'
        }`}
        style={
          active
            ? {
                order: chatOrder,
                width,
                minWidth: CHAT_MIN_WIDTH,
                maxWidth: `calc(100% - ${WORKBENCH_MIN_WIDTH + layoutTokens.divider}px)`,
              }
            : undefined
        }
        ref={chatRef}
        tabIndex={active ? -1 : undefined}
        data-chat-focused={active && chatFocused ? '' : undefined}
        data-testid={active ? 'code-view-chat-column' : undefined}
        data-code-mode-files={active && controller.openFile ? '' : undefined}
        onClickCapture={onColumnClick}
      >
        {active && chatFocused && !held && (
          <div
            data-testid="chat-focus-ring"
            aria-hidden
            className="pointer-events-none absolute inset-0 z-20 border-2 border-gh-accent"
          />
        )}
        {active ? (
          <div
            className="relative flex flex-shrink-0 items-stretch border-b border-gh-borderMuted bg-gh-subtle"
            style={{ height: layoutTokens.tabStrip }}
          >
            <div role="tablist" aria-label="Session" className="flex min-w-0 flex-1">
              {TABS.map(({ id, label, Icon }) => {
                const selected = column.tab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => controller.selectTab(id)}
                    className={`flex min-w-0 items-center gap-1.5 border-b-2 px-3 text-[13px] ${
                      selected
                        ? 'border-gh-accent text-gh-fg'
                        : 'border-transparent text-gh-muted hover:text-gh-fg'
                    }`}
                    data-testid={`code-view-tab-${id}`}
                  >
                    <Icon size={14} className="flex-shrink-0" aria-hidden />
                    <span className="truncate">{label}</span>
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() => setMenuOpen((open) => !open)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label="Chat layout"
              title="Chat layout"
              className="px-2 text-gh-muted hover:text-gh-fg"
              data-testid="code-view-chat-menu"
            >
              <MoreHorizontal size={16} aria-hidden />
            </button>
            {menuOpen ? (
              <>
                <div
                  className="fixed inset-0 z-40"
                  aria-hidden
                  onClick={() => setMenuOpen(false)}
                />
                <div
                  {...workbenchOverlay}
                  role="menu"
                  className="absolute right-1 top-full z-50 mt-1 w-52 rounded-md border border-gh-border bg-gh-overlay py-1 text-[13px] text-gh-fg shadow-lg"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      controller.updateLayout({ side: side === 'right' ? 'left' : 'right' });
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-gh-subtle"
                    data-testid="code-view-move-chat"
                  >
                    {side === 'right' ? (
                      <PanelLeft size={14} aria-hidden />
                    ) : (
                      <PanelRight size={14} aria-hidden />
                    )}
                    {side === 'right' ? 'Move chat to the left' : 'Move chat to the right'}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      controller.updateLayout({ collapsed: true });
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-gh-subtle"
                    data-testid="code-view-hide-chat"
                  >
                    <MessageSquare size={14} aria-hidden />
                    Hide the chat
                  </button>
                </div>
              </>
            ) : null}
          </div>
        ) : null}
        <div
          className={`${!active || column.tab === 'chat' ? 'flex' : 'hidden'} min-h-0 min-w-0 flex-1 flex-col overflow-hidden`}
        >
          {!active && error && (
            <CodeModeFallbackBanner
              error={error}
              onRetry={async () => controller.setView('code')}
              onDismiss={dismiss}
            />
          )}
          {children}
        </div>
        {active && column.tab === 'card' && session ? (
          <CodeViewCardTab
            projectId={session.projectId}
            sessionId={session.sessionId}
            cardId={column.cardId ?? null}
            refreshKey={epic.refreshKey}
            onOpenOnBoard={(cardId) =>
              onOpenView({ view: `kanban:${session.projectId}`, focusCardId: cardId })
            }
          />
        ) : null}
        {active && column.tab === 'epic' && session ? (
          (column.epicId ?? controller.linkedEpicId) ? (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <ActiveTaskSessionsProvider value={epic.activeTasks ?? {}}>
                <EpicView
                  projectId={session.projectId}
                  epicId={column.epicId ?? controller.linkedEpicId}
                  project={epic.project}
                  agents={epic.agents ?? []}
                  refreshKey={epic.refreshKey}
                  onNavigateToSession={epic.onNavigateToSession}
                  onBackToBoard={() => onOpenView({ view: `kanban:${session.projectId}` })}
                  onOpenEpicsList={() => onOpenView({ view: `epics:${session.projectId}` })}
                  onOpenEpic={(epicId: string) =>
                    controller.setColumn({ tab: 'epic', epicId: epicId || null })
                  }
                  onOpenQaPlan={(planId: string) => epic.onOpenQaPlan?.(session.projectId, planId)}
                  onOpenPull={(prNumber: number) => epic.onOpenPull?.(session.projectId, prNumber)}
                />
              </ActiveTaskSessionsProvider>
            </div>
          ) : (
            <HubPanelNoEpic loading={false} />
          )
        ) : null}
      </div>
    </div>
  );
}

/** Four views of the selected session; Code is offered only where it can run. */
export function CodeViewToggle({
  view,
  onChange,
  codeOffered = true,
  codeDisabledReason = null,
}: {
  view: SessionView;
  onChange: (view: SessionView) => void;
  codeOffered?: boolean;
  codeDisabledReason?: string | null;
}) {
  return (
    <div
      role="group"
      aria-label="Session view"
      className="inline-flex flex-shrink-0 items-center rounded-md border border-gh-border bg-gh-subtle p-0.5 text-[11px]"
      data-testid="code-view-toggle"
    >
      {(['chat', 'code', 'board', 'wiki'] as const)
        .filter((id) => id !== 'code' || codeOffered || codeDisabledReason)
        .map((id) => (
          <button
            key={id}
            type="button"
            aria-pressed={view === id}
            disabled={id === 'code' && !codeOffered}
            title={id === 'code' ? (codeDisabledReason ?? undefined) : undefined}
            onClick={() => onChange(id)}
            className={`rounded px-2 py-0.5 disabled:cursor-not-allowed disabled:opacity-50 ${
              view === id ? 'bg-gh-overlay text-gh-fg' : 'text-gh-muted hover:text-gh-fg'
            }`}
            data-testid={`code-view-toggle-${id}`}
          >
            {id[0].toUpperCase() + id.slice(1)}
          </button>
        ))}
    </div>
  );
}
