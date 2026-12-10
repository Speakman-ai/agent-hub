import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import {
  BROWSER_CHROME_HEIGHT,
  CODE_MODE_SHELL_CHANNELS,
  PROBLEMS_DRAWER_HEIGHT,
  browserTabRect,
  codeModeLayout,
  offsetLayout,
  FLOW_BAR_HEIGHT,
  FLOW_PROMPT_ROW_HEIGHT,
  FLOW_PROMPT_VISIBLE_ROWS,
  flowBarHeight,
} from './code-mode-layout.js';

const here = path.dirname(fileURLToPath(import.meta.url));

describe('Code mode layout with the browser in an editor tab', () => {
  const size = { width: 1600, height: 900 };
  const tab = { x: 800, y: 35, width: 800, height: 843 };

  it('gives the editor the whole area, with or without the browser', () => {
    expect(codeModeLayout(size)).toEqual({
      editor: { x: 0, y: 0, width: 1600, height: 900 },
      browser: null,
    });
    expect(codeModeLayout(size, { rect: tab }).editor).toEqual({
      x: 0,
      y: 0,
      width: 1600,
      height: 900,
    });
  });

  it('draws the toolbar at the top of the tab and the page under it', () => {
    const b = codeModeLayout(size, { rect: tab }).browser!;
    expect(b.rect).toEqual(tab);
    expect(b.chrome).toEqual({ x: 800, y: 35, width: 800, height: BROWSER_CHROME_HEIGHT });
    expect(b.content).toEqual({
      x: 800,
      y: 35 + BROWSER_CHROME_HEIGHT,
      width: 800,
      height: 843 - BROWSER_CHROME_HEIGHT,
    });
    expect(b.problems).toBeNull();
  });

  it('grows the toolbar for the flow bar and fits the Problems drawer under the page', () => {
    const b = codeModeLayout(size, {
      rect: tab,
      chromeExtra: FLOW_BAR_HEIGHT,
      problems: true,
    }).browser!;
    expect(b.chrome.height).toBe(BROWSER_CHROME_HEIGHT + FLOW_BAR_HEIGHT);
    expect(b.problems).toEqual({
      x: 800,
      y: 35 + 843 - PROBLEMS_DRAWER_HEIGHT,
      width: 800,
      height: PROBLEMS_DRAWER_HEIGHT,
    });
    expect(b.content.y + b.content.height).toBe(b.problems!.y);
  });

  it('moves a layout so the Browser tab is the origin, for the raised shell page', () => {
    const moved = offsetLayout(codeModeLayout(size, { rect: tab }), tab);
    expect(moved.browser!.rect).toEqual({ x: 0, y: 0, width: 800, height: 843 });
    expect(moved.browser!.content.y).toBe(BROWSER_CHROME_HEIGHT);
    expect(moved.editor).toMatchObject({ x: -800, y: -35 });
  });
});

describe('browserTabRect', () => {
  const editor = { x: 0, y: 0, width: 1000, height: 700 };

  it('scales by the editor zoom and stays inside the editor', () => {
    expect(browserTabRect({ x: 400, y: 35, width: 600, height: 665 }, editor)).toEqual({
      x: 400,
      y: 35,
      width: 600,
      height: 665,
    });
    expect(browserTabRect({ x: 200, y: 20, width: 300, height: 400 }, editor, 2)).toEqual({
      x: 400,
      y: 40,
      width: 600,
      height: 660,
    });
  });

  it('is null for a missing, malformed or off-screen report', () => {
    expect(browserTabRect(null, editor)).toBeNull();
    expect(browserTabRect({ x: 1, y: 2 }, editor)).toBeNull();
    expect(browserTabRect({ x: 'a', y: 0, width: 10, height: 10 }, editor)).toBeNull();
    expect(browserTabRect({ x: 2000, y: 0, width: 300, height: 300 }, editor)).toBeNull();
  });
});

describe('shell page wiring', () => {
  it('the shell preload uses the channels the window listens on', () => {
    const preload = readFileSync(path.join(here, 'code-mode-shell-preload.cjs'), 'utf8');
    for (const channel of Object.values(CODE_MODE_SHELL_CHANNELS)) {
      expect(preload).toContain(`'${channel}'`);
    }
  });

  it('the shell page has a Retry button and browser chrome without a panel slot', () => {
    const html = readFileSync(path.join(here, 'code-mode-shell.html'), 'utf8');
    expect(html).toContain('id="retry"');
    expect(html).not.toContain('data-testid="code-mode-panel"');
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
