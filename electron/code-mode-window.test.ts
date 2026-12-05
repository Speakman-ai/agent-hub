import { mkdtempSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BROWSER_CHROME_HEIGHT,
  CODE_MODE_SHELL_CHANNELS,
  DEFAULT_BROWSER_SIZE,
  DEFAULT_PANEL_WIDTH,
  DIVIDER_WIDTH,
  MIN_BROWSER_HEIGHT,
  MIN_BROWSER_WIDTH,
  clampPanelWidth,
  codeModeLayout,
  createBrowserSplitStore,
  createPanelWidthStore,
  editorBounds,
  FLOW_BAR_HEIGHT,
  FLOW_PROMPT_ROW_HEIGHT,
  FLOW_PROMPT_VISIBLE_ROWS,
  flowBarHeight,
  type Rect,
} from './code-mode-window.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('Code mode layout', () => {
  it('puts the editor left of the divider and panel', () => {
    expect(editorBounds({ width: 1400, height: 900 }, 400)).toEqual({
      x: 0,
      y: 0,
      width: 1400 - 400 - DIVIDER_WIDTH,
      height: 900,
    });
  });

  it('keeps the panel and the editor usable', () => {
    expect(clampPanelWidth(10, 1400)).toBe(260);
    expect(clampPanelWidth(5000, 1400)).toBe(1400 - DIVIDER_WIDTH - 360);
    expect(clampPanelWidth('wide', 1400)).toBe(DEFAULT_PANEL_WIDTH);
    expect(clampPanelWidth(Number.NaN, 1400)).toBe(DEFAULT_PANEL_WIDTH);
  });
});

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

describe('Code mode layout with the browser', () => {
  const size = { width: 1600, height: 900 };

  it('takes no room while hidden', () => {
    const l = codeModeLayout(size, 400, false, {
      visible: false,
      orientation: 'side',
      sizes: { side: 500, bottom: 500 },
    });
    expect(l.browser).toBeNull();
    expect(l.editor).toEqual({ x: 0, y: 0, width: 1600 - 400 - DIVIDER_WIDTH, height: 900 });
    expect(codeModeLayout(size, 400, false)).toEqual(l);
  });

  it('sits beside the editor, left of the panel, with the tab strip above the page', () => {
    const l = codeModeLayout(size, 400, false, {
      visible: true,
      orientation: 'side',
      sizes: { side: 500, bottom: 500 },
    });
    const work = 1600 - 400 - DIVIDER_WIDTH;
    expect(l.browser!.orientation).toBe('side');
    expect(l.browser!.rect).toEqual({ x: work - 500, y: 0, width: 500, height: 900 });
    expect(l.editor).toEqual({ x: 0, y: 0, width: work - 500 - DIVIDER_WIDTH, height: 900 });
    expect(l.browser!.divider).toEqual({
      x: work - 500 - DIVIDER_WIDTH,
      y: 0,
      width: DIVIDER_WIDTH,
      height: 900,
    });
    expect(l.browser!.chrome.height).toBe(BROWSER_CHROME_HEIGHT);
    expect(l.browser!.content).toEqual({
      x: work - 500,
      y: BROWSER_CHROME_HEIGHT,
      width: 500,
      height: 900 - BROWSER_CHROME_HEIGHT,
    });
    expect(l.panel).toEqual({ x: work + DIVIDER_WIDTH, y: 0, width: 400, height: 900 });
    for (const [a, b] of [
      [l.editor, l.browser!.rect],
      [l.browser!.rect, l.panel!],
      [l.editor, l.panel!],
    ] as const) {
      expect(overlaps(a, b)).toBe(false);
    }
  });

  it('sits below the editor in the bottom orientation', () => {
    const l = codeModeLayout(size, 400, false, {
      visible: true,
      orientation: 'bottom',
      sizes: { side: 300, bottom: 300 },
    });
    const work = 1600 - 400 - DIVIDER_WIDTH;
    expect(l.browser!.rect).toEqual({ x: 0, y: 900 - 300, width: work, height: 300 });
    expect(l.editor).toEqual({ x: 0, y: 0, width: work, height: 900 - 300 - DIVIDER_WIDTH });
    expect(l.browser!.divider).toEqual({
      x: 0,
      y: 900 - 300 - DIVIDER_WIDTH,
      width: work,
      height: DIVIDER_WIDTH,
    });
  });

  it('gives a collapsed panel its room to the editor and browser', () => {
    const l = codeModeLayout(size, 400, true, {
      visible: true,
      orientation: 'side',
      sizes: { side: 500, bottom: 500 },
    });
    expect(l.panel).toBeNull();
    expect(l.panelDivider).toBeNull();
    expect(l.browser!.rect).toEqual({ x: 1100, y: 0, width: 500, height: 900 });
    expect(l.editor.width).toBe(1100 - DIVIDER_WIDTH);
  });

  it('keeps the minimum sizes and never lets a view collapse to nothing', () => {
    // Too small asked: minimums.
    const side = codeModeLayout(size, 400, false, {
      visible: true,
      orientation: 'side',
      sizes: { side: 10, bottom: 10 },
    });
    expect(side.browser!.rect.width).toBe(MIN_BROWSER_WIDTH);
    const bottom = codeModeLayout(size, 400, false, {
      visible: true,
      orientation: 'bottom',
      sizes: { side: 10, bottom: 10 },
    });
    expect(bottom.browser!.rect.height).toBe(MIN_BROWSER_HEIGHT);
    // Too large asked: the editor keeps its minimum.
    const wide = codeModeLayout(size, 400, false, {
      visible: true,
      orientation: 'side',
      sizes: { side: 5000, bottom: 5000 },
    });
    expect(wide.editor.width).toBe(360);
    const tall = codeModeLayout(size, 400, false, {
      visible: true,
      orientation: 'bottom',
      sizes: { side: 5000, bottom: 5000 },
    });
    expect(tall.editor.height).toBe(160);
  });

  it('falls back to below the editor when the window is too narrow for side by side', () => {
    const narrow = { width: 800, height: 500 };
    const l = codeModeLayout(narrow, 260, false, {
      visible: true,
      orientation: 'side',
      sizes: { side: 500, bottom: 500 },
    });
    expect(l.browser!.orientation).toBe('bottom');
    // The bottom default does not fit a 500 px window; the editor keeps its 160 px.
    expect(l.browser!.rect.height).toBe(500 - DIVIDER_WIDTH - 160);
    expect(l.editor.height).toBe(160);
    expect(l.editor.width).toBeGreaterThanOrEqual(360);
    // A height saved for below is used while the window is too narrow for beside.
    const saved = codeModeLayout(narrow, 260, false, {
      visible: true,
      orientation: 'side',
      sizes: { side: 500, bottom: 250 },
    });
    expect(saved.browser!.orientation).toBe('bottom');
    expect(saved.browser!.rect.height).toBe(250);
    // With the panel collapsed the same window fits both side by side.
    const collapsed = codeModeLayout(narrow, 260, true, {
      visible: true,
      orientation: 'side',
      sizes: { side: 320, bottom: 320 },
    });
    expect(collapsed.browser!.orientation).toBe('side');
  });

  it('fits editor and browser at the minimum window size in both orientations', () => {
    const min = { width: 800, height: 500 };
    for (const orientation of ['side', 'bottom'] as const) {
      for (const collapsed of [false, true]) {
        const l = codeModeLayout(min, 260, collapsed, {
          visible: true,
          orientation,
          sizes: { side: 9999, bottom: 9999 },
        });
        const b = l.browser!;
        expect(b.content.height, `${orientation} ${collapsed}`).toBeGreaterThan(0);
        expect(b.rect.width).toBeGreaterThanOrEqual(MIN_BROWSER_WIDTH);
        expect(l.editor.width).toBeGreaterThan(0);
        expect(l.editor.height).toBeGreaterThan(0);
        expect(overlaps(l.editor, b.rect)).toBe(false);
        if (l.panel) expect(overlaps(b.rect, l.panel)).toBe(false);
      }
    }
  });
});

describe('browser split store', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('defaults to side, then keeps a size per orientation and the orientation across restarts', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'code-mode-browser-'));
    const file = path.join(dir, 'code-mode-browser.json');
    const store = createBrowserSplitStore(file);
    expect(store.get()).toEqual({ orientation: 'side', sizes: DEFAULT_BROWSER_SIZE });
    await store.setSize('side', 640);
    await store.setOrientation('bottom');
    expect(store.get()).toEqual({
      orientation: 'bottom',
      sizes: { side: 640, bottom: DEFAULT_BROWSER_SIZE.bottom },
    });
    await store.setSize('bottom', 420);
    const reopened = createBrowserSplitStore(file);
    expect(reopened.get()).toEqual({ orientation: 'bottom', sizes: { side: 640, bottom: 420 } });
    await reopened.setOrientation('side');
    expect(reopened.get()).toEqual({ orientation: 'side', sizes: { side: 640, bottom: 420 } });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      orientation: 'side',
      side: 640,
      bottom: 420,
    });
  });
});

describe('panel width store', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('defaults, then persists the dragged width across restarts', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'code-mode-layout-'));
    const file = path.join(dir, 'nested', 'code-mode-layout.json');
    const store = createPanelWidthStore(file);
    expect(store.get()).toBe(DEFAULT_PANEL_WIDTH);
    await store.set(512);
    expect(store.get()).toBe(512);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ panelWidth: 512 });
    expect(createPanelWidthStore(file).get()).toBe(512);
  });
});

describe('shell page wiring', () => {
  it('the shell preload uses the channels the window listens on', () => {
    const preload = readFileSync(path.join(here, 'code-mode-shell-preload.cjs'), 'utf8');
    for (const channel of Object.values(CODE_MODE_SHELL_CHANNELS)) {
      expect(preload).toContain(`'${channel}'`);
    }
  });

  it('the shell page has a Retry button and the panel slot', () => {
    const html = readFileSync(path.join(here, 'code-mode-shell.html'), 'utf8');
    expect(html).toContain('id="retry"');
    expect(html).toContain('data-testid="code-mode-panel"');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('data-testid="code-mode-browser"');
    expect(html).toContain('id="browser-devtools"');
    // Tabs that do not fit stay reachable: the strip scrolls and keeps the active tab in view.
    expect(html).toMatch(/#browser-tabs \{[^}]*overflow-x: auto/);
    expect(html).toContain("scrollIntoView({ block: 'nearest', inline: 'nearest' })");
  });
});

describe('flowBarHeight', () => {
  const idle = { state: 'idle', message: null, prompt: null };
  it('grows for the recording bar and for up to four prompt fields', () => {
    expect(flowBarHeight(idle)).toBe(0);
    expect(flowBarHeight({ ...idle, state: 'recording' })).toBe(FLOW_BAR_HEIGHT);
    const fields = (n: number) => ({ ...idle, prompt: { fields: Array.from({ length: n }) } });
    expect(flowBarHeight(fields(2))).toBe(FLOW_BAR_HEIGHT + 2 * FLOW_PROMPT_ROW_HEIGHT);
    expect(flowBarHeight(fields(9))).toBe(
      FLOW_BAR_HEIGHT + FLOW_PROMPT_VISIBLE_ROWS * FLOW_PROMPT_ROW_HEIGHT,
    );
  });
});
