/**
 * Preload for the Hub sign-in window (see hub-login-window.ts). The Hub's web
 * UI calls `electronAPI.saveAuthToken` after a successful login; that is the
 * only thing exposed here. It deliberately has no `isElectron`, so the Hub
 * page behaves as it does in a browser.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  saveAuthToken: (record) => ipcRenderer.sendSync('hub-login:save-auth-token', record || null),
});
