/**
 * The debug browser's editor tab. The page itself is not in the editor: the
 * desktop app draws its browser view over this tab's area (see
 * code-view-editor-preload.cjs), so the tab moves, splits and closes like any
 * other editor while the page keeps the app's recording and agent tools.
 * There is at most one such tab, and it is not restored on reload.
 */
import * as vscode from 'vscode';
import { BROWSER_TAB_COMMANDS, BROWSER_TAB_VIEW_TYPE } from '../../code-mode-editor-protocol.js';

export interface BrowserTabPanel {
  reveal(preserveFocus: boolean): void;
  dispose(): void;
  onDidDispose(listener: () => void): unknown;
}

/** Shown only for the moment before the app draws over the tab. */
export const BROWSER_TAB_HTML = `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>html,body{margin:0;height:100%;background:var(--vscode-editor-background);color:var(--vscode-descriptionForeground);font:13px var(--vscode-font-family);display:flex;align-items:center;justify-content:center}</style>
</head><body>Opening the browser</body></html>`;

export function createBrowserTab(createPanel: (preserveFocus: boolean) => BrowserTabPanel) {
  let panel: BrowserTabPanel | null = null;
  return {
    /** `preserveFocus` keeps keyboard focus where it is (VS Code's own contract). */
    show(preserveFocus = false) {
      if (panel) {
        panel.reveal(preserveFocus);
        return;
      }
      const opened = createPanel(preserveFocus);
      panel = opened;
      opened.onDidDispose(() => {
        if (panel === opened) panel = null;
      });
    },
    close() {
      panel?.dispose();
    },
    isOpen: () => panel !== null,
  };
}

function vscodePanel(preserveFocus: boolean): BrowserTabPanel {
  const p = vscode.window.createWebviewPanel(
    BROWSER_TAB_VIEW_TYPE,
    'Browser',
    { viewColumn: vscode.ViewColumn.Active, preserveFocus },
    { enableScripts: false },
  );
  p.webview.html = BROWSER_TAB_HTML;
  return {
    reveal: (keep) => p.reveal(undefined, keep),
    dispose: () => p.dispose(),
    onDidDispose: (listener) => p.onDidDispose(listener),
  };
}

export function registerBrowserTab(
  context: { subscriptions: Array<{ dispose(): unknown }> },
  createPanel: (preserveFocus: boolean) => BrowserTabPanel = vscodePanel,
) {
  const tab = createBrowserTab(createPanel);
  context.subscriptions.push(
    vscode.commands.registerCommand(BROWSER_TAB_COMMANDS.show, () => tab.show(false)),
    vscode.commands.registerCommand(BROWSER_TAB_COMMANDS.showInBackground, () => tab.show(true)),
    vscode.commands.registerCommand(BROWSER_TAB_COMMANDS.close, () => tab.close()),
    { dispose: () => tab.close() },
  );
  return tab;
}
