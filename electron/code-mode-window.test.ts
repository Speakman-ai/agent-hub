import { mkdtempSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CODE_MODE_SHELL_CHANNELS,
  DEFAULT_PANEL_WIDTH,
  DIVIDER_WIDTH,
  clampPanelWidth,
  createPanelWidthStore,
  editorBounds,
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
  });
});
