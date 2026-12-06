/**
 * Code mode workbench geometry and the settings it keeps: where the editor,
 * the debug browser and the Agent Hub panel go in the area the workbench
 * fills, and the saved panel width and browser split. Pure apart from the
 * small JSON stores, so it runs under plain Node.
 */
import { promises as fsp, readFileSync } from 'fs';
import path from 'path';
import { layout } from '../shared/designTokens.js';

export const CODE_MODE_SHELL_CHANNELS = {
  status: 'code-mode-shell:status',
  layout: 'code-mode-shell:layout',
  retry: 'code-mode-shell:retry',
  panel: 'code-mode-shell:panel',
  panelRetry: 'code-mode-shell:panel-retry',
  dragStart: 'code-mode-shell:drag-start',
  dragEnd: 'code-mode-shell:drag-end',
  browserDragEnd: 'code-mode-shell:browser-drag-end',
  browser: 'code-mode-shell:browser',
  browserCommand: 'code-mode-shell:browser-command',
  browserChromeFocus: 'code-mode-shell:browser-chrome-focus',
  browserFocusAddress: 'code-mode-shell:browser-focus-address',
  problems: 'code-mode-shell:problems',
} as const;

export const CODE_MODE_PARTITION = 'persist:code-mode';
export const DIVIDER_WIDTH = 6;
export const DEFAULT_PANEL_WIDTH = 380;
const MIN_PANEL_WIDTH = 260;
const MIN_EDITOR_WIDTH = 360;

export function clampPanelWidth(width: unknown, contentWidth: number): number {
  const n = typeof width === 'number' && Number.isFinite(width) ? width : DEFAULT_PANEL_WIDTH;
  const max = Math.max(MIN_PANEL_WIDTH, contentWidth - DIVIDER_WIDTH - MIN_EDITOR_WIDTH);
  return Math.round(Math.min(Math.max(n, MIN_PANEL_WIDTH), max));
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Editor bounds in a content area of `size`, with the panel on the right. */
export function editorBounds(size: { width: number; height: number }, panelWidth: number): Rect {
  return codeModeLayout(size, panelWidth, false).editor;
}

export type BrowserOrientation = 'side' | 'bottom';

/** The shell's #browser-chrome top border, blue while the browser has focus. */
export const BROWSER_CHROME_FOCUS_BORDER = 2;
/** The shell's #browser-bar: navigation buttons and the address field. */
export const BROWSER_ADDRESS_BAR_HEIGHT = 40;
/**
 * Height of the browser's tab strip and address bar, drawn by the window's own
 * page. The browser view sits right under it, so it must equal the shell's
 * #browser-chrome height.
 */
export const BROWSER_CHROME_HEIGHT =
  BROWSER_CHROME_FOCUS_BORDER + layout.tabStrip + BROWSER_ADDRESS_BAR_HEIGHT;
/** The flow recording bar under the address bar, and each prompt row it adds. */
export const FLOW_BAR_HEIGHT = 64;
export const FLOW_PROMPT_ROW_HEIGHT = 30;
/** Prompt fields the bar grows for; more scroll inside it (the shell caps the list at the same height). */
export const FLOW_PROMPT_VISIBLE_ROWS = 4;

/** Extra toolbar height for the flow bar in a given state. */
export function flowBarHeight(view: {
  state: string;
  message: string | null;
  prompt: { fields: unknown[] } | null;
}): number {
  if (view.prompt) {
    return (
      FLOW_BAR_HEIGHT +
      FLOW_PROMPT_ROW_HEIGHT * Math.min(view.prompt.fields.length, FLOW_PROMPT_VISIBLE_ROWS)
    );
  }
  return view.state !== 'idle' || view.message ? FLOW_BAR_HEIGHT : 0;
}
/** Height of the Problems drawer under the page, drawn by the window's own page. */
export const PROBLEMS_DRAWER_HEIGHT = 180;
/** The page keeps at least this much height when the drawer opens. */
const MIN_PAGE_WITH_DRAWER = 60;
export const MIN_BROWSER_WIDTH = 320;
export const MIN_BROWSER_HEIGHT = 200;
const MIN_EDITOR_HEIGHT = 160;
export const DEFAULT_BROWSER_SIZE: Record<BrowserOrientation, number> = { side: 560, bottom: 360 };

/** The browser's place in the window: shown or not, its split orientation and its size along it. */
export interface BrowserSplit {
  visible: boolean;
  /** The orientation the user chose. */
  orientation: BrowserOrientation;
  /** Saved width beside the editor and height below it. */
  sizes: Record<BrowserOrientation, number>;
  /** Height the toolbar grows by for the flow recording bar. */
  chromeExtra?: number;
  /** The Problems drawer is open under the page. */
  problems?: boolean;
}

export interface BrowserLayout {
  /** The orientation used: side falls back to bottom when the editor and browser cannot both fit. */
  orientation: BrowserOrientation;
  rect: Rect;
  /** Tab strip and address bar, drawn by the window's page. */
  chrome: Rect;
  /** Where the active tab's page shows. */
  content: Rect;
  /** The Problems drawer under the page, when open. */
  problems: Rect | null;
  divider: Rect;
}

export interface CodeModeLayout {
  editor: Rect;
  panel: Rect | null;
  /** The divider between the editor (or browser) and the panel. */
  panelDivider: Rect | null;
  browser: BrowserLayout | null;
}

function clampBrowserSize(size: unknown, orientation: BrowserOrientation, room: number): number {
  const fallback = DEFAULT_BROWSER_SIZE[orientation];
  const n = typeof size === 'number' && Number.isFinite(size) ? size : fallback;
  const min = orientation === 'side' ? MIN_BROWSER_WIDTH : MIN_BROWSER_HEIGHT;
  const minEditor = orientation === 'side' ? MIN_EDITOR_WIDTH : MIN_EDITOR_HEIGHT;
  const max = Math.max(min, room - DIVIDER_WIDTH - minEditor);
  return Math.round(Math.min(Math.max(n, min), max));
}

/** Whether the browser can sit beside the editor in a work area `width` wide. */
export function browserFitsBeside(width: number): boolean {
  return width >= MIN_EDITOR_WIDTH + DIVIDER_WIDTH + MIN_BROWSER_WIDTH;
}

/** Clamp a browser size for `orientation` in the area left of the panel. */
export function clampBrowserSplitSize(
  size: unknown,
  orientation: BrowserOrientation,
  work: { width: number; height: number },
): number {
  return clampBrowserSize(size, orientation, orientation === 'side' ? work.width : work.height);
}

/**
 * Editor, browser and panel bounds. The panel keeps the right edge; a
 * collapsed panel gives its room to the rest and takes its divider with it.
 * The browser splits what is left with the editor, beside it or below it.
 * Beside falls back to below when the window is too narrow for both minimum
 * widths; below always fits the window's minimum height. A hidden browser
 * takes no room.
 */
export function codeModeLayout(
  size: { width: number; height: number },
  panelWidth: number,
  collapsed: boolean,
  browser: BrowserSplit | null = null,
): CodeModeLayout {
  const height = Math.max(0, size.height);
  const width = Math.max(0, size.width);
  let workWidth = width;
  let panel: Rect | null = null;
  let panelDivider: Rect | null = null;
  if (!collapsed) {
    const p = clampPanelWidth(panelWidth, width);
    workWidth = Math.max(0, width - p - DIVIDER_WIDTH);
    panelDivider = { x: workWidth, y: 0, width: DIVIDER_WIDTH, height };
    panel = {
      x: workWidth + DIVIDER_WIDTH,
      y: 0,
      width: Math.max(0, width - workWidth - DIVIDER_WIDTH),
      height,
    };
  }
  if (!browser?.visible) {
    return { editor: { x: 0, y: 0, width: workWidth, height }, panel, panelDivider, browser: null };
  }
  const orientation: BrowserOrientation =
    browser.orientation === 'side' && browserFitsBeside(workWidth) ? 'side' : 'bottom';
  // Each orientation has its own saved size, so a narrow window showing the
  // browser below uses (and a drag there saves) the bottom size.
  const wanted = browser.sizes[orientation];
  let editor: Rect;
  let rect: Rect;
  let divider: Rect;
  if (orientation === 'side') {
    const w = clampBrowserSize(wanted, 'side', workWidth);
    const editorWidth = Math.max(0, workWidth - w - DIVIDER_WIDTH);
    editor = { x: 0, y: 0, width: editorWidth, height };
    divider = { x: editorWidth, y: 0, width: DIVIDER_WIDTH, height };
    rect = { x: editorWidth + DIVIDER_WIDTH, y: 0, width: w, height };
  } else {
    const h = clampBrowserSize(wanted, 'bottom', height);
    const editorHeight = Math.max(0, height - h - DIVIDER_WIDTH);
    editor = { x: 0, y: 0, width: workWidth, height: editorHeight };
    divider = { x: 0, y: editorHeight, width: workWidth, height: DIVIDER_WIDTH };
    rect = { x: 0, y: editorHeight + DIVIDER_WIDTH, width: workWidth, height: h };
  }
  const chromeHeight = Math.min(BROWSER_CHROME_HEIGHT + (browser.chromeExtra ?? 0), rect.height);
  const drawerHeight = browser.problems
    ? Math.max(
        0,
        Math.min(PROBLEMS_DRAWER_HEIGHT, rect.height - chromeHeight - MIN_PAGE_WITH_DRAWER),
      )
    : 0;
  const contentHeight = Math.max(0, rect.height - chromeHeight - drawerHeight);
  return {
    editor,
    panel,
    panelDivider,
    browser: {
      orientation,
      rect,
      divider,
      chrome: { x: rect.x, y: rect.y, width: rect.width, height: chromeHeight },
      content: {
        x: rect.x,
        y: rect.y + chromeHeight,
        width: rect.width,
        height: contentHeight,
      },
      problems: browser.problems
        ? {
            x: rect.x,
            y: rect.y + chromeHeight + contentHeight,
            width: rect.width,
            height: drawerHeight,
          }
        : null,
    },
  };
}

/**
 * The browser split every Code mode window shares: orientation and a size per
 * orientation, saved as JSON so switching between side and bottom keeps each.
 */
export function createBrowserSplitStore(filePath: string) {
  type Saved = { orientation: BrowserOrientation; side: number; bottom: number };
  let cached: Saved | null = null;
  const num = (v: unknown, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  function read(): Saved {
    if (cached) return cached;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    cached = {
      orientation: parsed.orientation === 'bottom' ? 'bottom' : 'side',
      side: num(parsed.side, DEFAULT_BROWSER_SIZE.side),
      bottom: num(parsed.bottom, DEFAULT_BROWSER_SIZE.bottom),
    };
    return cached;
  }
  async function write(next: Saved): Promise<void> {
    cached = next;
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, JSON.stringify(next));
  }
  return {
    get(): { orientation: BrowserOrientation; sizes: Record<BrowserOrientation, number> } {
      const s = read();
      return { orientation: s.orientation, sizes: { side: s.side, bottom: s.bottom } };
    },
    setSize(orientation: BrowserOrientation, size: number): Promise<void> {
      return write({ ...read(), [orientation]: size });
    },
    setOrientation(orientation: BrowserOrientation): Promise<void> {
      return write({ ...read(), orientation });
    },
  };
}

export type BrowserSplitStore = ReturnType<typeof createBrowserSplitStore>;

/** The panel width every Code mode window shares, saved as JSON. */
export function createPanelWidthStore(filePath: string) {
  let cached: number | null = null;
  return {
    get(): number {
      if (cached !== null) return cached;
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { panelWidth?: unknown };
        cached =
          typeof parsed.panelWidth === 'number' && Number.isFinite(parsed.panelWidth)
            ? parsed.panelWidth
            : DEFAULT_PANEL_WIDTH;
      } catch {
        cached = DEFAULT_PANEL_WIDTH;
      }
      return cached;
    },
    async set(width: number): Promise<void> {
      cached = width;
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      await fsp.writeFile(filePath, JSON.stringify({ panelWidth: width }));
    },
  };
}

export type PanelWidthStore = ReturnType<typeof createPanelWidthStore>;

export function memoryBrowserSplit(): Pick<
  BrowserSplitStore,
  'get' | 'setSize' | 'setOrientation'
> {
  let orientation: BrowserOrientation = 'side';
  const sizes = { ...DEFAULT_BROWSER_SIZE };
  return {
    get: () => ({ orientation, sizes: { ...sizes } }),
    setSize: async (o, size) => {
      sizes[o] = size;
    },
    setOrientation: async (o) => {
      orientation = o;
    },
  };
}
