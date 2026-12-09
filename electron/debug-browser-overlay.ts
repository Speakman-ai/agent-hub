/**
 * The cover over a debug browser tab while an agent op holds it. The agent
 * and the person share the browser, and their input cannot be told apart
 * reliably once it reaches the page (Electron reports injected and physical
 * input events alike), so turns are made exclusive instead: while an op is
 * queued or running on the tab, this transparent view sits on top of it and
 * takes keyboard focus, so the person's clicks and keys never reach the page.
 * They still see the page, and a Take over button stops the agent at once.
 *
 * The page is a fixed data: URL with no preload; its one action is a
 * navigation to `TAKEOVER_URL`, which is cancelled here and reported.
 */

import { colors, fontSizes, fonts, palette, withAlpha } from '../shared/designTokens.js';

/**
 * A web address, so Chromium reports the navigation (`will-navigate`) instead
 * of handing an unknown scheme to the system; it is cancelled before any
 * request, and `.invalid` never resolves anyway.
 */
export const TAKEOVER_URL = 'https://agenthub-take-over.invalid/';

const BAR_BG = palette.blue900;
const BAR_FG = palette.blue50;

const OVERLAY_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:${withAlpha(colors.subtle, 0.08)};cursor:not-allowed;font:${fontSizes.ui}px ${fonts.sans}}
#bar{position:fixed;top:8px;left:50%;transform:translateX(-50%);display:flex;gap:10px;align-items:center;padding:6px 8px 6px 12px;border-radius:16px;background:${BAR_BG};color:${BAR_FG};box-shadow:0 2px 8px ${withAlpha(palette.black, 0.3)};cursor:default}
button{border:0;border-radius:10px;padding:3px 10px;background:${BAR_FG};color:${BAR_BG};font:inherit;font-weight:600;cursor:pointer}
</style></head><body><div id="bar" role="status"><span>The agent is using this tab</span><button id="take" type="button">Take over</button></div>
<script>document.getElementById('take').addEventListener('click',function(){location.href=${JSON.stringify(TAKEOVER_URL)};});</script>
</body></html>`;

export const OVERLAY_URL = `data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`;

export interface OverlayView {
  webContents: {
    loadURL(url: string): Promise<void>;
    on(event: string, listener: (...args: any[]) => void): unknown;
    setWindowOpenHandler?(handler: (details: unknown) => { action: 'deny' }): void;
    focus(): void;
    isDestroyed(): boolean;
    close(): void;
  };
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void;
}

export interface AgentOverlayDeps {
  createView(): OverlayView;
  /** Put the view on top of the window's views (adding it again raises it). */
  attach(view: OverlayView): void;
  detach(view: OverlayView): void;
  /** The person pressed Take over. */
  onTakeOver(): void;
  /** Whether the browser had keyboard focus, so the cover should take it. */
  shouldFocus(): boolean;
  /** Give focus back to the tab when the cover goes. */
  refocus(): void;
  log?(message: string): void;
}

export function createAgentOverlay(deps: AgentOverlayDeps) {
  let view: OverlayView | null = null;
  let shown = false;

  function ensureView(): OverlayView {
    if (view && !view.webContents.isDestroyed()) return view;
    const v = deps.createView();
    // Its only navigation is Take over; nothing ever loads in it.
    v.webContents.on('will-navigate', (e: { preventDefault(): void }, url: string) => {
      e.preventDefault();
      if (typeof url === 'string' && url.startsWith(TAKEOVER_URL)) deps.onTakeOver();
    });
    v.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    v.webContents.loadURL(OVERLAY_URL).catch((err: unknown) => {
      deps.log?.(`[overlay] load failed: ${(err as Error)?.message ?? err}`);
    });
    view = v;
    return v;
  }

  return {
    /**
     * Cover the tab while an op holds it and its page is on screen at
     * `bounds`; uncover otherwise. Called on every browser state or layout change.
     */
    update(state: {
      holding: boolean;
      bounds: { x: number; y: number; width: number; height: number } | null;
    }) {
      if (state.holding && state.bounds) {
        const v = ensureView();
        v.setBounds(state.bounds);
        // Again on every update: a tab view attached since then would sit above it.
        deps.attach(v);
        if (!shown) {
          shown = true;
          if (deps.shouldFocus()) v.webContents.focus();
        }
        return;
      }
      if (shown && view) {
        shown = false;
        deps.detach(view);
        deps.refocus();
      }
    },
    isShown: () => shown,
    /**
     * Keyboard focus meant for the covered page goes to the cover instead.
     * True when the cover is up and took it.
     */
    focus(): boolean {
      if (!shown || !view || view.webContents.isDestroyed()) return false;
      view.webContents.focus();
      return true;
    },
    dispose() {
      if (view && !view.webContents.isDestroyed()) view.webContents.close();
      view = null;
      shown = false;
    },
  };
}

export type AgentOverlay = ReturnType<typeof createAgentOverlay>;
