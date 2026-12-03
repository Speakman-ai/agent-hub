/**
 * Preload for the Code mode window's own page (code-mode-shell.html). The
 * page only shows status, Retry and the divider; it gets no other API.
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
  dragEnd: (panelWidth) => ipcRenderer.send('code-mode-shell:drag-end', panelWidth),
});
