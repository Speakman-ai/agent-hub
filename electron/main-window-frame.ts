import type { BrowserWindowConstructorOptions } from 'electron';
import { colors, layout } from '../shared/designTokens.js';

/** Native controls belong to the client's single title bar. Linux keeps its frame. */
export function mainWindowFrame(platform: string): BrowserWindowConstructorOptions {
  if (platform === 'darwin') {
    return {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: Math.round((layout.titleBar - 14) / 2) },
    };
  }
  if (platform === 'win32') {
    return {
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: colors.subtle,
        symbolColor: colors.fg,
        height: layout.titleBar,
      },
      autoHideMenuBar: true,
    };
  }
  return { autoHideMenuBar: true };
}
