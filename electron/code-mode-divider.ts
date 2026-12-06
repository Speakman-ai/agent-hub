/** A transparent native hit target above the panes; hover/drag paints a hairline.
 * CSS in the shell cannot receive input through an adjacent WebContentsView.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContentsView, type View } from 'electron';
import { colors, layout } from '../shared/designTokens.js';
import type { Rect } from './code-mode-layout.js';

export const DIVIDER_HIT_WIDTH = 7;
export const DIVIDER_INPUT = 'code-mode-divider:input';
export const DIVIDER_STATE = 'code-mode-divider:state';

export interface DividerPlacement {
  rect: Rect;
  axis: 'x' | 'y';
  size: number;
  surface: { width: number; height: number };
}

export function dividerHitBounds({ rect, axis }: DividerPlacement): Rect {
  const outset = (DIVIDER_HIT_WIDTH - layout.divider) / 2;
  return axis === 'x'
    ? { ...rect, x: rect.x - outset, width: DIVIDER_HIT_WIDTH }
    : { ...rect, y: rect.y - outset, height: DIVIDER_HIT_WIDTH };
}

// The shell paints the idle line and keyboard focus. Staying transparent at rest
// keeps its focus indication visible through this native view.
const HTML = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;cursor:col-resize;user-select:none}
body[data-axis=y]{cursor:row-resize}#line{position:absolute;pointer-events:none;background:transparent}
body:hover #line,body[data-dragging=true] #line{background:${colors.accent}}</style></head>
<body><div id="line"></div></body></html>`;

export function createNativeDivider(deps: {
  container: { addChildView(view: View): void; removeChildView(view: View): void };
  start(): void;
  end(size: number | null, restoreFocus: boolean): void;
  log(message: string): void;
}) {
  let view: WebContentsView | null = null;
  let placement: DividerPlacement | null = null;
  let drag: { start: number; delta: number; placement: DividerPlacement } | null = null;
  let disposed = false;
  let ready = false;

  function paint() {
    if (!view || !placement || disposed) return;
    const p = drag?.placement ?? placement;
    const bounds = drag ? { x: 0, y: 0, ...p.surface } : dividerHitBounds(p);
    const delta = drag?.delta ?? 0;
    view.setBounds(bounds);
    if (ready)
      view.webContents.send(DIVIDER_STATE, {
        axis: p.axis,
        dragging: !!drag,
        line: {
          x: p.rect.x - bounds.x + (p.axis === 'x' ? delta : 0),
          y: p.rect.y - bounds.y + (p.axis === 'y' ? delta : 0),
          width: p.rect.width,
          height: p.rect.height,
        },
      });
  }
  function finish(cancel: boolean) {
    if (!drag) return;
    const size = cancel ? null : drag.placement.size - drag.delta;
    drag = null;
    paint();
    deps.end(size, view?.webContents.isFocused() ?? false);
  }
  function ensure() {
    if (view) return view;
    const v = new WebContentsView({
      webPreferences: {
        preload: path.join(
          path.dirname(fileURLToPath(import.meta.url)),
          'code-mode-divider-preload.cjs',
        ),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    view = v;
    v.setBackgroundColor('#00000000');
    v.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    v.webContents.on('will-navigate', (event) => event.preventDefault());
    v.webContents.on('blur', () => finish(true));
    v.webContents.on('render-process-gone', () => finish(true));
    v.webContents.on('did-finish-load', () => {
      ready = true;
      paint();
    });
    v.webContents.ipc.on(DIVIDER_INPUT, (event, input: unknown) => {
      if (
        disposed ||
        !placement ||
        event.senderFrame !== v.webContents.mainFrame ||
        !input ||
        typeof input !== 'object'
      )
        return;
      const { phase, x, y } = input as { phase?: unknown; x?: unknown; y?: unknown };
      if (phase === 'cancel') {
        finish(true);
        return;
      }
      if (
        typeof x !== 'number' ||
        !Number.isFinite(x) ||
        typeof y !== 'number' ||
        !Number.isFinite(y)
      )
        return;
      if (phase === 'start' && !drag) {
        drag = { start: placement.axis === 'x' ? x : y, delta: 0, placement };
        paint();
        deps.start();
      } else if (drag && (phase === 'move' || phase === 'end')) {
        drag.delta = (drag.placement.axis === 'x' ? x : y) - drag.start;
        if (phase === 'end') finish(false);
        else paint();
      }
    });
    v.webContents
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(HTML)}`)
      .catch((error) => {
        deps.log(`[code-mode] resize target failed: ${String(error)}`);
      });
    return v;
  }
  return {
    update(next: DividerPlacement | null) {
      if (disposed) return;
      placement = next;
      if (next) {
        const v = ensure();
        paint();
        v.setVisible(true);
        deps.container.addChildView(v);
      } else if (view) {
        view.setVisible(false);
        finish(true);
      }
    },
    /** Newly attached tabs and focus edges must remain below the resize target. */
    raise() {
      if (view && placement && !disposed) deps.container.addChildView(view);
    },
    dispose() {
      disposed = true;
      drag = null;
      if (view) {
        deps.container.removeChildView(view);
        if (!view.webContents.isDestroyed()) view.webContents.close();
      }
      view = null;
    },
  };
}
