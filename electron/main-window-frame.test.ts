import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { mainWindowFrame } from './main-window-frame.js';
import { colors, layout } from '../shared/designTokens.js';

describe('main window title bar', () => {
  it('places macOS traffic lights inside the token-height bar', () => {
    expect(mainWindowFrame('darwin')).toEqual({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: 13 },
    });
  });
  it('overlays native Windows controls using the shared tokens', () => {
    expect(mainWindowFrame('win32')).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: colors.subtle, symbolColor: colors.fg, height: layout.titleBar },
      autoHideMenuBar: true,
    });
  });
  it('keeps the Linux native frame without an extra menu row', () => {
    expect(mainWindowFrame('linux')).toEqual({ autoHideMenuBar: true });
  });
  it('wires the frame into the main window and advertises Windows overlay to remote clients', () => {
    const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
    const preload = readFileSync(new URL('./preload.cjs', import.meta.url), 'utf8');
    expect(main).toContain('...mainWindowFrame(process.platform)');
    expect(preload).toContain("titleBarOverlay: process.platform === 'win32'");
  });
});
