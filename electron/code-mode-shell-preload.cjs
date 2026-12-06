/**
 * Preload for the hosted workbench's shell page (code-mode-shell.html). The
 * page only shows status, Retry, the browser divider and
 * the browser's tab strip, address bar and Problems drawer; it gets no other API.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('codeModeShell', {
  onStatus: (callback) => {
    ipcRenderer.on('code-mode-shell:status', (_event, status) => callback(status));
  },
  onLayout: (callback) => {
    ipcRenderer.on('code-mode-shell:layout', (_event, layout) => callback(layout));
  },
  retry: () => ipcRenderer.send('code-mode-shell:retry'),
  dragStart: () => ipcRenderer.send('code-mode-shell:drag-start'),
  browserDragEnd: (size) => ipcRenderer.send('code-mode-shell:browser-drag-end', size),
  onBrowser: (callback) => {
    ipcRenderer.on('code-mode-shell:browser', (_event, state) => callback(state));
  },
  onBrowserFocusAddress: (callback) => {
    ipcRenderer.on('code-mode-shell:browser-focus-address', () => callback());
  },
  onProblems: (callback) => {
    ipcRenderer.on('code-mode-shell:problems', (_event, view) => callback(view));
  },
  browserCommand: (command) => ipcRenderer.send('code-mode-shell:browser-command', command),
  browserChromeFocus: (focused) =>
    ipcRenderer.send('code-mode-shell:browser-chrome-focus', focused === true),
});
