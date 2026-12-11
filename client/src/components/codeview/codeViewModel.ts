/**
 * The Code view's plain logic: whether it is offered, the saved layout of the
 * chat column, where editor requests and links clicked in the column go, and
 * the holds that take the workbench off screen while the page draws over it.
 * No React here, so all of it is tested directly.
 */
import { codeModeAvailable } from '../../utils/codeMode';
import type { PanelLinkTarget } from '../../utils/navigation';

export type CodeViewApi = NonNullable<NonNullable<Window['electronAPI']>['codeView']>;
export type CodeViewState = NonNullable<Awaited<ReturnType<CodeViewApi['getState']>>>;
export type CodeViewStatus = NonNullable<CodeViewState['shown']>['status'];
export type CodeViewRect = { x: number; y: number; width: number; height: number };
export type CodeViewSnapshotPart = Awaited<ReturnType<CodeViewApi['snapshot']>>[number];
export type CodeViewSessionRef = { hubUrl: string; projectId: string; sessionId: string };

/**
 * The main window's Code view API, or null where the app does not offer it (a
 * browser, mobile, an older desktop app). A desktop app
 * can be older than this client, so every method the page needs is checked.
 */
export function codeViewApi(): CodeViewApi | null {
  if (typeof window === 'undefined') return null;
  const api = window.electronAPI?.codeView as Partial<CodeViewApi> | undefined;
  if (!api) return null;
  const needed = ['show', 'setRect', 'getState', 'onState'] as const;
  return needed.every((name) => typeof api[name] === 'function') ? (api as CodeViewApi) : null;
}

/** Whether the session page offers the Code view for this session. */
/**
 * Whether a Code view session shows the editor's own activity bar and side
 * bar instead of the Agent Hub Files and Changes panel: a session of the
 * desktop app's local server, which the local UI opens on its own origin. A
 * Hub session keeps the Agent Hub panel.
 */
export function codeViewUsesEditorSidebar(
  ref: { hubUrl: string } | null | undefined,
  env: { localUi: boolean; pageOrigin: string | null },
): boolean {
  if (!ref || !env.localUi || !env.pageOrigin) return false;
  try {
    return new URL(ref.hubUrl).origin === env.pageOrigin;
  } catch {
    return false;
  }
}

export function codeViewOffered(
  session: Parameters<typeof codeModeAvailable>[0],
  api: CodeViewApi | null,
): boolean {
  return !!api && codeModeAvailable(session);
}

export type ChatSide = 'left' | 'right';

export interface CodeViewLayout {
  side: ChatSide;
  /** Chat column width in CSS pixels. */
  width: number;
  collapsed: boolean;
}

export const DEFAULT_CHAT_WIDTH = 380;
export const CHAT_MIN_WIDTH = 300;
export const WORKBENCH_MIN_WIDTH = 360;
export const DEFAULT_CODE_VIEW_LAYOUT: CodeViewLayout = {
  side: 'right',
  width: DEFAULT_CHAT_WIDTH,
  collapsed: false,
};
export const CODE_VIEW_LAYOUT_KEY = 'agentHub.codeView.layout';

/**
 * The chat width that fits: at least its minimum, and leaving the workbench its
 * own minimum when the row (`total`, without the divider) is wide enough.
 */
export function clampChatWidth(width: number, total?: number | null): number {
  const w = Number.isFinite(width) ? width : DEFAULT_CHAT_WIDTH;
  const max =
    total && Number.isFinite(total) && total > 0
      ? Math.max(CHAT_MIN_WIDTH, total - WORKBENCH_MIN_WIDTH)
      : Infinity;
  return Math.round(Math.min(max, Math.max(CHAT_MIN_WIDTH, w)));
}

/** The chat width for a pointer at `clientX` while the divider is dragged. */
export function chatWidthAtPointer(
  side: ChatSide,
  row: { left: number; right: number },
  clientX: number,
): number {
  return side === 'right' ? row.right - clientX : clientX - row.left;
}

/** The saved layout; anything missing or malformed falls back to the default. */
export function readCodeViewLayout(storage: Storage | null = safeStorage()): CodeViewLayout {
  let raw: unknown = null;
  const api = typeof window === 'undefined' ? undefined : window.electronAPI?.codeView;
  const width = api?.legacyChatWidth;
  const seed =
    typeof width === 'number' && Number.isFinite(width) && width > 0
      ? { ...DEFAULT_CODE_VIEW_LAYOUT, width: clampChatWidth(width) }
      : null;
  try {
    const saved = storage?.getItem(CODE_VIEW_LAYOUT_KEY) ?? null;
    raw = saved === null ? seed : JSON.parse(saved);
    if (storage) {
      if (saved === null && seed) storage.setItem(CODE_VIEW_LAYOUT_KEY, JSON.stringify(seed));
      // A saved layout wins; cleanup follows a successful read/write only.
      api?.chatLayoutMigrated?.();
    }
  } catch {
    raw ??= seed;
  }
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    side: r.side === 'left' ? 'left' : 'right',
    width:
      typeof r.width === 'number' && Number.isFinite(r.width)
        ? clampChatWidth(r.width)
        : DEFAULT_CHAT_WIDTH,
    collapsed: r.collapsed === true,
  };
}

export function writeCodeViewLayout(
  layout: CodeViewLayout,
  storage: Storage | null = safeStorage(),
): void {
  try {
    storage?.setItem(CODE_VIEW_LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    /* storage full or unavailable: the layout lasts for this run only */
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The element's rectangle in viewport CSS pixels; null when it has no area. */
export function rectOfElement(el: Element | null | undefined): CodeViewRect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (!(r.width > 0) || !(r.height > 0)) return null;
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

export function sameRect(a: CodeViewRect | null, b: CodeViewRect | null): boolean {
  if (a === null || b === null) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export type ColumnTab = 'chat' | 'card' | 'epic';

/** What the column shows: a tab, and on Card or Epic the card or epic when it is not the session's. */
export interface ColumnState {
  tab: ColumnTab;
  cardId?: string | null;
  epicId?: string | null;
}

/** A main view to switch to, leaving the Code view. */
export interface MainViewTarget {
  view: string;
  focusCardId?: string | null;
  wikiProjectId?: string | null;
  wikiSlug?: string | null;
}

export type CodeViewRoute =
  | { kind: 'column'; column: ColumnState; log?: FocusPanelTabEvent['target'] }
  | { kind: 'view'; target: MainViewTarget };

export type FocusPanelTabEvent = Parameters<Parameters<CodeViewApi['onFocusPanelTab']>[0]>[0];

/**
 * Where the editor's "show this tab" request goes. Chat, a card and an epic
 * open in the column; the board without a card and the wiki change the main
 * view, since the column has no Board or Wiki tab.
 */
export function routeFocusPanelTab(
  event: Pick<FocusPanelTabEvent, 'tab' | 'target'>,
  projectId: string,
): CodeViewRoute {
  const target = event.target as Record<string, unknown> | undefined;
  const cardId = typeof target?.cardId === 'string' ? target.cardId : null;
  const epicId = typeof target?.epicId === 'string' ? target.epicId : null;
  switch (event.tab) {
    case 'board':
      return cardId
        ? { kind: 'column', column: { tab: 'card', cardId } }
        : { kind: 'view', target: { view: `kanban:${projectId}` } };
    case 'epic':
      return { kind: 'column', column: { tab: 'epic', epicId } };
    case 'wiki':
      return { kind: 'view', target: { view: 'wiki', wikiProjectId: projectId } };
    default:
      return target && 'log' in target
        ? { kind: 'column', column: { tab: 'chat' }, log: event.target }
        : { kind: 'column', column: { tab: 'chat' } };
  }
}

/**
 * Where a card, epic or wiki link clicked in the column goes: this project's
 * card or epic opens in the column, anything else changes the main view.
 * Never another window.
 */
export function routePanelLink(target: PanelLinkTarget, projectId: string): CodeViewRoute {
  const here = target.projectId === projectId;
  if (target.tab === 'board') {
    if (target.cardId && here) {
      return { kind: 'column', column: { tab: 'card', cardId: target.cardId } };
    }
    return {
      kind: 'view',
      target: { view: `kanban:${target.projectId}`, focusCardId: target.cardId },
    };
  }
  if (target.tab === 'epic') {
    if (target.epicId && here) {
      return { kind: 'column', column: { tab: 'epic', epicId: target.epicId } };
    }
    return {
      kind: 'view',
      target: {
        view: target.epicId
          ? `epic:${target.projectId}:${target.epicId}`
          : `epics:${target.projectId}`,
      },
    };
  }
  return {
    kind: 'view',
    target: { view: 'wiki', wikiProjectId: target.projectId, wikiSlug: target.slug },
  };
}

/** The session's own right side panes are not drawn in the narrow chat column. */
export function withoutSidePanes<T extends object>(flags: T, codeView: boolean): T {
  if (!codeView) return flags;
  const out = { ...flags } as Record<string, unknown>;
  for (const key of Object.keys(out)) {
    if (/^showSession\w+Pane$/.test(key)) out[key] = false;
  }
  return out as T;
}

/**
 * Holds on the workbench. The editor is a native view above the page, so
 * anything the page must draw inside the workbench rectangle (a dragged
 * divider, a menu, a dialog) takes a hold: while any hold is on, the page
 * draws still images of the workbench and the workbench itself is hidden.
 */
const holdListeners = new Set<() => void>();
let holdCount = 0;

/** Take a hold; call the returned function once to release it. */
export function holdCodeViewWorkbench(): () => void {
  holdCount += 1;
  for (const l of [...holdListeners]) l();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holdCount -= 1;
    for (const l of [...holdListeners]) l();
  };
}

export function codeViewWorkbenchHeld(): boolean {
  return holdCount > 0;
}

export function subscribeCodeViewHolds(listener: () => void): () => void {
  holdListeners.add(listener);
  return () => holdListeners.delete(listener);
}

/** One line about the editor's progress for the workbench area, or null when it is ready. */
export function describeCodeViewStatus(status: CodeViewStatus | null): string | null {
  if (!status) return 'Opening the editor…';
  switch (status.state) {
    case 'ready':
      return null;
    case 'download': {
      const pct =
        status.totalBytes > 0
          ? ` ${Math.min(100, Math.round((status.receivedBytes / status.totalBytes) * 100))}%`
          : '';
      return `Downloading the editor${pct}`;
    }
    case 'verify':
      return 'Checking the editor download…';
    case 'extract':
      return 'Unpacking the editor…';
    case 'starting':
      return 'Starting the editor…';
    case 'error':
      return status.message;
    default:
      return 'Opening the editor…';
  }
}
