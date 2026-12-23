/**
 * Preload script — runs in the renderer's isolated context.
 * Exposes a small API to the React app via window.electronAPI.
 */

const { contextBridge, ipcRenderer } = require('electron');

// False only when the code editor cannot run on this platform: every page
// then lacks openCodeMode, which is how the web client hides Code mode.
const codeModeSupported = ipcRenderer.sendSync('code-mode:supported') !== false;

contextBridge.exposeInMainWorld('electronAPI', {
  /** Opens a native directory picker dialog. Returns the path or null if cancelled. */
  selectDirectory: () => ipcRenderer.invoke('select-directory'),

  /**
   * Add project, From a Hub: ask where to clone a saved Hub's project and
   * clone it. Resolves { ok: true, path } or { ok: false, cancelled?, error }.
   */
  cloneHubProject: (request) => ipcRenderer.invoke('add-project:clone-hub-project', request),

  /**
   * Subscribe to File > Open Folder… (CmdOrCtrl+O). Returns an unsubscribe
   * function.
   */
  onOpenFolderRequest: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('menu:open-folder', handler);
    return () => ipcRenderer.removeListener('menu:open-folder', handler);
  },

  /**
   * Subscribe to File > Open Recent: callback(folderPath). Returns an
   * unsubscribe function.
   */
  onOpenRecentFolderRequest: (callback) => {
    const handler = (_event, folder) => {
      if (typeof folder === 'string') callback(folder);
    };
    ipcRenderer.on('menu:open-recent-folder', handler);
    return () => ipcRenderer.removeListener('menu:open-recent-folder', handler);
  },

  onOpenCodeViewRequest: (callback) => {
    const handler = (_event, target) => callback(target);
    ipcRenderer.on('code-view:open-request', handler);
    ipcRenderer.send('code-view:open-ready', true);
    return () => {
      ipcRenderer.removeListener('code-view:open-request', handler);
      ipcRenderer.send('code-view:open-ready', false);
    };
  },

  onSessionViewRequest: (callback) => {
    const handler = (_event, view) => {
      if (['chat', 'code', 'board', 'repo', 'wiki'].includes(view)) callback(view);
    };
    ipcRenderer.on('menu:session-view', handler);
    return () => ipcRenderer.removeListener('menu:session-view', handler);
  },

  /** True when running inside Electron (vs. a regular browser). */
  isElectron: true,

  /** Platform string (darwin, win32, linux). */
  platform: process.platform,

  /** Main window uses native Windows controls over the web title bar. */
  titleBarOverlay: process.platform === 'win32',

  /**
   * CPU architecture to pick a DMG for (arm64, x64, ia32). This is the
   * *machine's* architecture, not the binary's: an Intel build running under
   * Rosetta on Apple Silicon reports `arm64` here so the update prompt offers
   * the native build instead of perpetuating the translated one.
   */
  arch: ipcRenderer.sendSync('get-effective-arch'),

  /** True when this is an Intel build being translated by Rosetta on an Apple Silicon Mac. */
  runningUnderArm64Translation: ipcRenderer.sendSync('get-running-under-arm64-translation'),

  /** DMG / installer semver from electron-builder (`app.getVersion()`). */
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),

  /**
   * Desktop auto-update: the running version, whether automatic checks are on,
   * and the update state. `check()` runs a check now. Changing the setting and
   * restarting live in `appUpdateControls`, on the app's own pages only.
   */
  appUpdates: {
    get: () => ipcRenderer.invoke('app-updates:get'),
    check: () => ipcRenderer.invoke('app-updates:check'),
    onChange: (callback) => {
      const handler = (_event, snapshot) => callback(snapshot);
      ipcRenderer.on('app-updates:changed', handler);
      return () => ipcRenderer.removeListener('app-updates:changed', handler);
    },
  },

  /**
   * Fetch `/api/health` JSON from an absolute http(s) URL in the main process
   * (avoids renderer CORS when comparing the desktop bundle to a canonical hub).
   */
  fetchRemoteHealth: (url) => ipcRenderer.invoke('agenthub-fetch-health', url),

  /** HEAD-check a published S3 release DMG. Resolves true / false, or null when the URL is not probeable. */
  probeInstallerUrl: (url) => ipcRenderer.invoke('agenthub-probe-installer', url),

  // ─── Desktop Notifications ──────────────────────────────────────

  /** Show a native desktop notification (fire-and-forget). */
  showNotification: (options) => ipcRenderer.send('show-notification', options),

  /** Check if the system supports native notifications. */
  isNotificationSupported: () => ipcRenderer.sendSync('get-notification-support'),

  // ─── Bug Report ─────────────────────────────────────────────────

  /**
   * Capture the current window as a PNG data URL using Electron's native
   * webContents.capturePage(). Returns null if capture fails or no window
   * is available. Used by the Bug Report button in place of html2canvas.
   */
  captureBugScreenshot: () => ipcRenderer.invoke('bug-report:capture-page'),

  /**
   * Save a rendered design PDF via the native OS save dialog (main process).
   * @param {{ defaultFilename: string, data: Uint8Array }} payload
   * @returns {Promise<{ ok?: true, filePath?: string, cancelled?: true, error?: string }>}
   */
  saveDesignPdf: (payload) => ipcRenderer.invoke('design-pdf:save', payload),

  // ─── Preview Pane — Detached Window ─────────────────────────────

  /**
   * Open the session preview URL in a dedicated, sandboxed BrowserWindow
   * owned by the main process. The renderer fires this when the user hits
   * "Pop out" on a session's preview pane so the running app can sit
   * side-by-side on a second monitor.
   *
   * Idempotent per sessionId — invoking twice for the same session
   * focuses the existing window and navigates it to the new URL rather
   * than spawning a duplicate.
   *
   * @param {{ sessionId: string, url: string }} payload
   * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
   */
  popOutPreview: (payload) => ipcRenderer.invoke('preview:pop-out', payload),

  // The app's own local UI only (main decides): Code mode for sessions of the
  // bundled local server. `codeModeLocalUi` tells the page it is that UI.
  ...(ipcRenderer.sendSync('code-mode:local-ui') === true
    ? {
        codeModeLocalUi: true,
        // The project to open on after saved remote-mode connections were
        // turned into Hub projects; null otherwise. It stays pending until
        // the page acknowledges it with the id it opened on.
        peekStartupProjectId: () =>
          ipcRenderer.sendSync('remote-mode-migration:peek-startup-project') || null,
        acknowledgeStartupProjectId: (projectId) =>
          ipcRenderer.sendSync('remote-mode-migration:ack-startup-project', projectId) === true,
        // The start project became available after this page loaded (a slow
        // migration). Returns an unsubscribe function.
        onStartupProjectReady: (callback) => {
          const handler = () => callback();
          ipcRenderer.on('remote-mode-migration:startup-project-ready', handler);
          return () =>
            ipcRenderer.removeListener('remote-mode-migration:startup-project-ready', handler);
        },
        desktopRunnerMachineId: ipcRenderer.sendSync('local-session:machine-id') || null,
        ...(codeModeSupported
          ? { openCodeMode: (payload) => ipcRenderer.invoke('code-mode:open', payload) }
          : {}),
        // Record a folder opened with Open Folder for File > Open Recent.
        addRecentFolder: (folder) => ipcRenderer.invoke('recent-folders:add', folder),
        // Settings > AI providers. Main never returns a key, only a masked prefix.
        aiProviders: {
          list: () => ipcRenderer.invoke('ai-providers:list'),
          save: (payload) => ipcRenderer.invoke('ai-providers:save', payload),
          remove: (provider) => ipcRenderer.invoke('ai-providers:delete', { provider }),
          test: (payload) => ipcRenderer.invoke('ai-providers:test', payload),
          models: (provider) => ipcRenderer.invoke('ai-providers:models', { provider }),
          setModels: (payload) => ipcRenderer.invoke('ai-providers:set-models', payload),
          setDefaults: (payload) => ipcRenderer.invoke('ai-providers:set-defaults', payload),
          usage: () => ipcRenderer.invoke('ai-providers:usage'),
          resetUsage: (provider) =>
            ipcRenderer.invoke('ai-providers:reset-usage', provider ? { provider } : {}),
        },
        // Account > Connections on macOS: Notes, Calendar and Mail access.
        ...(process.platform === 'darwin'
          ? {
              appleAutomation: {
                status: () => ipcRenderer.invoke('apple-automation:status'),
                check: (app) => ipcRenderer.invoke('apple-automation:check', { app }),
              },
            }
          : {}),
        // First-run setup: the import row (asks once, shared with Code mode's
        // first-open offer) and the import window. Channels: desktop-setup-channels.ts.
        desktopSetup: {
          claimImportOffer: () => ipcRenderer.invoke('desktop-setup:import-offer'),
          openImport: () => ipcRenderer.invoke('desktop-setup:open-import'),
        },
        focusCodeMode: () => ipcRenderer.invoke('code-mode:focus-last'),
        onCodeModeRequest: (callback) => {
          const handler = () => callback();
          ipcRenderer.on('menu:code-mode', handler);
          return () => ipcRenderer.removeListener('menu:code-mode', handler);
        },
        // Settings > General, desktop updates.
        appUpdateControls: {
          setAutomatic: (on) => ipcRenderer.invoke('app-updates:set-automatic', on),
          restart: () => ipcRenderer.invoke('app-updates:restart'),
          cancelWait: () => ipcRenderer.invoke('app-updates:cancel-wait'),
        },
      }
    : {}),
  // The main window's page only, where it may open Code mode (main decides):
  // a session's editor and browser shown inside this window over a
  // rectangle the page reserves. Absent everywhere else, so the page
  // feature-detects it.
  ...(ipcRenderer.sendSync('code-view:allowed') === true ? { codeView: codeViewApi() } : {}),
});

function codeViewApi() {
  // Editor events for the page; inserts that arrive before anyone subscribes are held.
  const listeners = {
    insertIntoComposer: new Set(),
    focusPanelTab: new Set(),
    toggleChat: new Set(),
  };
  const early = [];
  ipcRenderer.on('code-view:event', (_event, data) => {
    const set = data && listeners[data.type];
    if (!set) return;
    if (set.size === 0) {
      if (data.type === 'insertIntoComposer') early.push(data);
      return;
    }
    for (const l of set) l(data);
  });
  const subscribe = (type, callback) => {
    listeners[type].add(callback);
    if (type === 'insertIntoComposer') for (const data of early.splice(0)) callback(data);
    return () => listeners[type].delete(callback);
  };
  return {
    legacyChatWidth: ipcRenderer.sendSync('code-view:legacy-chat-width'),
    chatLayoutMigrated: () => ipcRenderer.send('code-view:chat-layout-migrated'),
    /**
     * Show a session's workbench in this window, starting its editor or reusing it.
     * @param {{ hubUrl: string, projectId: string, sessionId: string }} payload
     * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
     */
    setShortcutsBlocked: (blocked) => ipcRenderer.send('code-view:shortcuts-blocked', blocked),
    onPaneFocus: (callback) => {
      const handler = (_event, data) => callback(data);
      ipcRenderer.on('code-view:pane-focus', handler);
      return () => ipcRenderer.removeListener('code-view:pane-focus', handler);
    },
    automation: (payload) => ipcRenderer.invoke('code-view:automation', payload),
    files: (payload) => ipcRenderer.invoke('code-view:files', payload),
    onFilesChanged: (callback) => {
      const handler = (_event, data) => callback(data);
      ipcRenderer.on('code-view:files-changed', handler);
      return () => ipcRenderer.removeListener('code-view:files-changed', handler);
    },
    onEditorState: (callback) => {
      const handler = (_event, data) => callback(data);
      ipcRenderer.on('code-view:editor-state', handler);
      return () => ipcRenderer.removeListener('code-view:editor-state', handler);
    },
    show: (payload) => ipcRenderer.invoke('code-view:show', payload),
    /**
     * Where the workbench goes, in CSS pixels of this page's viewport, or null
     * to hide it (nothing stops). Send again on every resize and zoom change.
     * @param {{ x: number, y: number, width: number, height: number } | null} rect
     */
    setRect: (rect) => ipcRenderer.send('code-view:rect', rect),
    /**
     * Close a session's workbench. Asks about unsaved files first; resolves
     * { ok: false, error } when the person keeps it open.
     * @param {{ hubUrl: string, projectId: string, sessionId: string }} payload
     * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
     */
    close: (payload) => ipcRenderer.invoke('code-view:close', payload),
    /**
     * Open a file of a loaded session's worktree in its editor, at a 1-based
     * line and column. Paths outside the worktree are refused.
     * @param {{ hubUrl: string, projectId: string, sessionId: string, path: string, line?: number, column?: number }} payload
     * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
     */
    openFile: (payload) => ipcRenderer.invoke('code-view:open-file', payload),
    /**
     * Open an image from chat or an artifact in a loaded session's editor.
     * Main writes the bytes outside the worktree; only image types are taken.
     * @param {{ hubUrl: string, projectId: string, sessionId: string, name: string, contentType: string, bytes: ArrayBuffer }} payload
     * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
     */
    openImage: (payload) => ipcRenderer.invoke('code-view:open-image', payload),
    /**
     * Open a web address in a loaded session's Browser tab, such as its dev
     * preview. `focus: false` shows the tab without moving keyboard focus.
     * @param {{ hubUrl: string, projectId: string, sessionId: string, url: string, focus?: boolean }} payload
     * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
     */
    openUrl: (payload) => ipcRenderer.invoke('code-view:open-url', payload),
    /**
     * Show a loaded session's Browser tab, with an empty tab when it has none.
     * @param {{ hubUrl: string, projectId: string, sessionId: string }} payload
     * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
     */
    showBrowser: (payload) => ipcRenderer.invoke('code-view:show-browser', payload),
    /**
     * Show the live Agent browser in a loaded session's Browser tab, without
     * moving keyboard focus. `auto`: the agent started using it; honored once
     * per agent turn.
     * @param {{ hubUrl: string, projectId: string, sessionId: string, auto?: boolean }} payload
     * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
     */
    showAgentBrowser: (payload) => ipcRenderer.invoke('code-view:show-agent-browser', payload),
    /**
     * Reveal a loaded session's Agent changes view in its editor.
     * @param {{ hubUrl: string, projectId: string, sessionId: string }} payload
     * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
     */
    showChanges: (payload) => ipcRenderer.invoke('code-view:show-changes', payload),
    /**
     * Search a loaded session's worktree files and symbols through its editor,
     * for the composer's `@` picker. Paths are worktree-relative.
     * @param {{ hubUrl: string, projectId: string, sessionId: string, query: string, kind?: 'all' | 'file' | 'symbol', limit?: number }} payload
     * @returns {Promise<{ items: object[], active: object | null, symbols: boolean, reason?: string } | { error: string }>}
     */
    searchRefs: (payload) => ipcRenderer.invoke('code-view:search-refs', payload),
    /**
     * A loaded session's active editor file and selected lines, read now.
     * @param {{ hubUrl: string, projectId: string, sessionId: string }} payload
     * @returns {Promise<{ items: [], active: { path: string, selection: { startLine: number, endLine: number } | null } | null, symbols: boolean, reason?: string } | { error: string }>}
     */
    activeEditorRef: (payload) => ipcRenderer.invoke('code-view:active-ref', payload),
    /** The current state: { shown, visible, loaded }. */
    getState: () => ipcRenderer.invoke('code-view:state'),
    /** callback({ shown, visible, loaded }) on every change. Returns an unsubscribe function. */
    onState: (callback) => {
      const handler = (_event, state) => callback(state);
      ipcRenderer.on('code-view:state-changed', handler);
      return () => ipcRenderer.removeListener('code-view:state-changed', handler);
    },
    /**
     * Still images of the shown workbench in this page's CSS pixels, to draw
     * under a menu or dialog while the workbench is hidden.
     * @returns {Promise<Array<{ x: number, y: number, width: number, height: number, dataUrl: string }>>}
     */
    snapshot: () => ipcRenderer.invoke('code-view:snapshot'),
    confirmPageFocus: () => ipcRenderer.send('code-view:confirm-page-focus'),
    setOverlayHidden: (hidden) => ipcRenderer.invoke('code-view:overlay', hidden),
    /** callback({ hubUrl, projectId, sessionId, insert }): a selection or a prompt for the composer. */
    onInsertIntoComposer: (callback) => subscribe('insertIntoComposer', callback),
    /** callback({ hubUrl, projectId, sessionId, tab, target? }): show that tab of the session. */
    onFocusPanelTab: (callback) => subscribe('focusPanelTab', callback),
    /** callback({ hubUrl, projectId, sessionId }): show or hide the chat beside the workbench. */
    onToggleChat: (callback) => subscribe('toggleChat', callback),
  };
}

// Local server status banner. Main pushes { state, message } whenever the
// bundled server stops, restarts, or comes back; a page that loads while it is
// down asks for the current status here. The banner is drawn in the page DOM so
// it shows on the local UI and on a remote Hub page alike.
const LOCAL_SERVER_BANNER_ID = 'agent-hub-local-server-banner';

// Latest status from main. A draw deferred to DOMContentLoaded renders this,
// not the status it was queued with, so a later update can't be overwritten.
let localServerStatus = null;
let localServerDrawQueued = false;

function drawLocalServerBanner() {
  const status = localServerStatus;
  const message = status && typeof status.message === 'string' ? status.message : null;
  let el = document.getElementById(LOCAL_SERVER_BANNER_ID);
  if (!message) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = LOCAL_SERVER_BANNER_ID;
    el.setAttribute('role', 'status');
    el.style.cssText =
      'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;' +
      'max-width:560px;padding:8px 14px;border-radius:8px;font:13px/1.4 system-ui,sans-serif;' +
      'color:#fef3c7;background:#78350f;border:1px solid #b45309;box-shadow:0 4px 12px rgba(0,0,0,.4);';
    document.body.appendChild(el);
  }
  el.textContent = message;
}

function renderLocalServerBanner(status) {
  localServerStatus = status;
  if (typeof document === 'undefined') return;
  if (document.body) {
    drawLocalServerBanner();
  } else if (!localServerDrawQueued) {
    localServerDrawQueued = true;
    document.addEventListener('DOMContentLoaded', drawLocalServerBanner, { once: true });
  }
}

renderLocalServerBanner(ipcRenderer.sendSync('local-server:status'));
ipcRenderer.on('local-server:status', (_event, status) => renderLocalServerBanner(status));

// Automated turns banner (Linux, where some desktops show no tray icon). Main
// pushes the text while automated turns run on this computer, null to clear.
const AUTOMATION_BANNER_ID = 'agent-hub-automation-banner';
let automationBannerText = null;
let automationDrawQueued = false;

function drawAutomationBanner() {
  const text = typeof automationBannerText === 'string' ? automationBannerText : null;
  let el = document.getElementById(AUTOMATION_BANNER_ID);
  if (!text) {
    if (el) el.remove();
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = AUTOMATION_BANNER_ID;
    el.setAttribute('role', 'status');
    el.style.cssText =
      'position:fixed;right:16px;top:16px;z-index:2147483647;max-width:420px;' +
      'padding:8px 14px;border-radius:8px;font:13px/1.4 system-ui,sans-serif;' +
      'color:#dbeafe;background:#1e3a8a;border:1px solid #2563eb;box-shadow:0 4px 12px rgba(0,0,0,.4);';
    document.body.appendChild(el);
  }
  el.textContent = text;
}

function renderAutomationBanner(text) {
  automationBannerText = text;
  if (typeof document === 'undefined') return;
  if (document.body) {
    drawAutomationBanner();
  } else if (!automationDrawQueued) {
    automationDrawQueued = true;
    document.addEventListener('DOMContentLoaded', drawAutomationBanner, { once: true });
  }
}

renderAutomationBanner(ipcRenderer.sendSync('automation:banner'));
ipcRenderer.on('automation:banner', (_event, text) => renderAutomationBanner(text));
