/**
 * Hosted workbench geometry: the editor fills the native rectangle and the
 * debug browser is drawn over the editor's Browser tab, wherever the editor
 * shows it. The client lays out chat separately.
 */
import { layout } from '../shared/designTokens.js';

export const CODE_MODE_SHELL_CHANNELS = {
  status: 'code-mode-shell:status',
  layout: 'code-mode-shell:layout',
  retry: 'code-mode-shell:retry',
  browser: 'code-mode-shell:browser',
  browserCommand: 'code-mode-shell:browser-command',
  browserChromeFocus: 'code-mode-shell:browser-chrome-focus',
  browserFocusAddress: 'code-mode-shell:browser-focus-address',
  problems: 'code-mode-shell:problems',
} as const;

export const CODE_MODE_PARTITION = 'persist:code-mode';
export const DIVIDER_WIDTH = layout.divider;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The shell's #browser-bar: navigation buttons and the address field. */
export const BROWSER_ADDRESS_BAR_HEIGHT = layout.tabStrip;
/**
 * Height of the browser's tab strip and address bar, drawn by the window's own
 * page. The browser view sits right under it, so it must equal the shell's
 * #browser-chrome height.
 */
export const BROWSER_CHROME_HEIGHT = layout.tabStrip + BROWSER_ADDRESS_BAR_HEIGHT;
/** The flow recording bar under the address bar, and each prompt row it adds. */
export const FLOW_BAR_HEIGHT = 2 * layout.tabStrip;
export const FLOW_PROMPT_ROW_HEIGHT = layout.tabStrip;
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

/** Where the browser goes: the editor's Browser tab, in workbench coordinates. */
export interface BrowserPlacement {
  rect: Rect;
  /** Height the toolbar grows by for the flow recording bar. */
  chromeExtra?: number;
  /** The Problems drawer is open under the page. */
  problems?: boolean;
}

export interface BrowserLayout {
  rect: Rect;
  /** Tab strip and address bar, drawn by the window's page. */
  chrome: Rect;
  /** Where the active tab's page shows. */
  content: Rect;
  /** The Problems drawer under the page, when open. */
  problems: Rect | null;
}

export interface CodeModeLayout {
  editor: Rect;
  browser: BrowserLayout | null;
}

/**
 * The Browser tab's rectangle as the editor page reported it (CSS pixels in
 * the editor view), in workbench coordinates and inside the editor. Null when
 * nothing of it is left on screen.
 */
export function browserTabRect(reported: unknown, editor: Rect, zoomFactor = 1): Rect | null {
  if (!reported || typeof reported !== 'object') return null;
  const r = reported as Record<string, unknown>;
  const nums = [r.x, r.y, r.width, r.height];
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  const [x, y, width, height] = nums as number[];
  const left = Math.max(editor.x, editor.x + Math.round(x * zoom));
  const top = Math.max(editor.y, editor.y + Math.round(y * zoom));
  const right = Math.min(editor.x + editor.width, editor.x + Math.round((x + width) * zoom));
  const bottom = Math.min(editor.y + editor.height, editor.y + Math.round((y + height) * zoom));
  if (right - left < 1 || bottom - top < 1) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** The editor fills the hosted rectangle; the browser sits over its Browser tab. */
export function codeModeLayout(
  size: { width: number; height: number },
  browser: BrowserPlacement | null = null,
): CodeModeLayout {
  const editor = { x: 0, y: 0, width: Math.max(0, size.width), height: Math.max(0, size.height) };
  if (!browser) return { editor, browser: null };
  const rect = browser.rect;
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
    browser: {
      rect,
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

/** A layout moved so `origin` is (0, 0): the shell page drawn over the Browser tab. */
export function offsetLayout(l: CodeModeLayout, origin: { x: number; y: number }): CodeModeLayout {
  const move = (r: Rect): Rect => ({ ...r, x: r.x - origin.x, y: r.y - origin.y });
  return {
    editor: move(l.editor),
    browser: l.browser
      ? {
          rect: move(l.browser.rect),
          chrome: move(l.browser.chrome),
          content: move(l.browser.content),
          problems: l.browser.problems ? move(l.browser.problems) : null,
        }
      : null,
  };
}
