/**
 * The editor's workbench UI (tabs, side bar, menus, status bar, settings)
 * takes its font from CSS, not from a setting: code-server sets a platform
 * system stack on `.monaco-workbench`. Code mode injects the app's sans stack
 * over it, so the editor's chrome uses the same font as the rest of Agent
 * Hub. Code keeps `editor.fontFamily`, which the editor sets on its own text,
 * and menus in shadow roots inherit from the workbench.
 *
 * Injected CSS lasts for one document, so it is applied again on every load.
 */
import { fonts } from '../shared/designTokens.js';

export const EDITOR_UI_FONT_CSS = `.monaco-workbench { font-family: ${fonts.sans} !important; }`;

export interface CssTarget {
  on(event: 'dom-ready', listener: () => void): unknown;
  insertCSS(css: string): Promise<string>;
  isDestroyed(): boolean;
}

/** Apply the app's UI font to every document the editor view loads. */
export function applyEditorUiFont(webContents: CssTarget): void {
  webContents.on('dom-ready', () => {
    if (webContents.isDestroyed()) return;
    webContents.insertCSS(EDITOR_UI_FONT_CSS).catch(() => {
      // The page went away mid-load; the next load applies it again.
    });
  });
}
