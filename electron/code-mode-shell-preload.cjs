/**
 * Preload for the Code mode window's own page (code-mode-shell.html). The
 * page only shows status, Retry, the dividers, the panel's offline state and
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
  onPanel: (callback) => {
    ipcRenderer.on('code-mode-shell:panel', (_event, panel) => callback(panel));
  },
  retry: () => ipcRenderer.send('code-mode-shell:retry'),
  retryPanel: () => ipcRenderer.send('code-mode-shell:panel-retry'),
  dragStart: () => ipcRenderer.send('code-mode-shell:drag-start'),
  dragEnd: (panelWidth) => ipcRenderer.send('code-mode-shell:drag-end', panelWidth),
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
