import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import {
  OVERLAY_URL,
  TAKEOVER_URL,
  createAgentOverlay,
  type OverlayView,
} from './debug-browser-overlay.js';

function setup(opts: { focus?: boolean } = {}) {
  const views: Array<OverlayView & { events: EventEmitter; bounds: unknown }> = [];
  const attached: OverlayView[] = [];
  const detached: OverlayView[] = [];
  const onTakeOver = vi.fn();
  const refocus = vi.fn();
  const overlay = createAgentOverlay({
    createView: () => {
      const events = new EventEmitter();
      const view = {
        events,
        bounds: null as unknown,
        webContents: {
          loadURL: vi.fn(async () => {}),
          on: (e: string, l: (...a: any[]) => void) => events.on(e, l),
          setWindowOpenHandler: vi.fn(),
          focus: vi.fn(),
          isDestroyed: () => false,
          close: vi.fn(),
        },
        setBounds(b: unknown) {
          this.bounds = b;
        },
      };
      views.push(view);
      return view;
    },
    attach: (v) => attached.push(v),
    detach: (v) => detached.push(v),
    onTakeOver,
    shouldFocus: () => opts.focus ?? true,
    refocus,
  });
  return { overlay, views, attached, detached, onTakeOver, refocus };
}

const B = { x: 0, y: 70, width: 600, height: 400 };

describe('the cover over a tab the agent holds', () => {
  it('covers the tab while an op holds it, on top and with focus, and uncovers after', () => {
    const t = setup();
    t.overlay.update({ holding: false, bounds: B });
    expect(t.views).toHaveLength(0);
    t.overlay.update({ holding: true, bounds: B });
    const v = t.views[0];
    expect(v.webContents.loadURL).toHaveBeenCalledWith(OVERLAY_URL);
    expect(v.bounds).toEqual(B);
    expect(v.webContents.focus).toHaveBeenCalledTimes(1);
    // Raised again on every update, focus taken only once.
    t.overlay.update({ holding: true, bounds: B });
    expect(t.attached).toHaveLength(2);
    expect(v.webContents.focus).toHaveBeenCalledTimes(1);
    t.overlay.update({ holding: false, bounds: B });
    expect(t.detached).toEqual([v]);
    expect(t.refocus).toHaveBeenCalled();
    expect(t.overlay.isShown()).toBe(false);
  });

  it('takes focus meant for the page while it covers it', () => {
    const t2 = setup({ focus: false });
    expect(t2.overlay.focus()).toBe(false);
    t2.overlay.update({ holding: true, bounds: B });
    expect(t2.overlay.focus()).toBe(true);
    expect(t2.views[0].webContents.focus).toHaveBeenCalledTimes(1);
    t2.overlay.update({ holding: false, bounds: B });
    expect(t2.overlay.focus()).toBe(false);
  });

  it('does not take focus from the address bar or the editor', () => {
    const t = setup({ focus: false });
    t.overlay.update({ holding: true, bounds: B });
    expect(t.views[0].webContents.focus).not.toHaveBeenCalled();
  });

  it('uncovers when the page is not on screen', () => {
    const t = setup();
    t.overlay.update({ holding: true, bounds: B });
    t.overlay.update({ holding: true, bounds: null });
    expect(t.overlay.isShown()).toBe(false);
  });

  it('reports Take over and lets nothing load in it', () => {
    const t = setup();
    t.overlay.update({ holding: true, bounds: B });
    const nav = (url: string) => {
      const e = { preventDefault: vi.fn() };
      t.views[0].events.emit('will-navigate', e, url);
      return e.preventDefault;
    };
    expect(nav(TAKEOVER_URL)).toHaveBeenCalled();
    expect(t.onTakeOver).toHaveBeenCalledTimes(1);
    expect(nav('https://example.com/')).toHaveBeenCalled();
    expect(t.onTakeOver).toHaveBeenCalledTimes(1);
  });

  it('its page has a Take over button and no em or en dashes', () => {
    const html = decodeURIComponent(OVERLAY_URL.replace(/^data:text\/html;charset=utf-8,/, ''));
    expect(html).toContain('Take over');
    expect(html).toContain(TAKEOVER_URL);
    expect(html).not.toMatch(/[–—]/);
  });
});
