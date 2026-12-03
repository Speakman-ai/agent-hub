/**
 * Preload for the Import Editor Settings page (editor-import.html). Channel
 * names match EDITOR_IMPORT_CHANNELS in editor-import-window.ts.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('editorImport', {
  start: () => ipcRenderer.invoke('editor-import:start'),
  preview: (sourceId) => ipcRenderer.invoke('editor-import:preview', sourceId),
  apply: (token, choices) => ipcRenderer.invoke('editor-import:apply', token, choices),
  onProgress: (callback) => {
    ipcRenderer.on('editor-import:progress', (_event, progress) => callback(progress));
  },
  close: () => ipcRenderer.send('editor-import:close'),
});
