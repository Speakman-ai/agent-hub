import { createChatLayoutMigration } from './code-view-layout-migration.js';
import { codeViewAutomation } from './code-view-automation.js';
import { createFilesController } from './code-view-files-ipc.js';
/**
 * Electron main process for Agent Hub.
 *
 * Boots the Express server (same one used in dev), then opens a
 * BrowserWindow pointing at it.  In production the server also
 * serves the pre-built React client from client/dist.
 */

import {
  app,
  autoUpdater as nativeAutoUpdater,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  session,
  safeStorage,
  screen,
  shell,
  systemPreferences,
  Menu,
  nativeImage,
  Tray,
  webContents,
  type MenuItemConstructorOptions,
} from 'electron';
import os from 'os';
import { randomUUID } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile, fork, spawn, type ChildProcess } from 'child_process';
import {
  mkdirSync,
  createWriteStream,
  type WriteStream,
  readFileSync,
  writeFileSync,
  existsSync,
  unlinkSync,
  renameSync,
  statSync,
} from 'fs';
import { createServerConnectionStore } from './server-connections.js';
import {
  createNotificationHandlers,
  showNotification,
  turnFromOtherDeviceNotice,
} from './notifications.js';
import {
  createServerSupervisor,
  localServerBannerText,
  watchServerProcess,
  type ServerState,
} from './server-supervisor.js';
import { resolvePermissionRequest } from './media-permission.js';
import { saveDesignPdfWithDialog } from './save-design-pdf-dialog.js';
import {
  devServerCommandDialogOptions,
  parseDevServerCommandConfirm,
} from './dev-server-command-dialog.js';
import { mergeElectronServerPath } from './merge-server-path.js';
import { resolveElectronDevUserDataDir } from './resolve-user-data-dir.js';
import {
  remoteAuthHeaders,
  authRecordFromIpc,
  type RemoteConnection,
  type ScopedAuthRecord,
} from './remote-auth-scope.js';
import { resolveEffectiveArch } from './effective-arch.js';
import {
  codeModeSupport,
  codeServerArch,
  resolveEditorDownloadBase,
} from './code-server-release.js';
import { probeInstallerUrl } from './release-asset-probe.js';
import { probeRemoteConnection } from './remote-connection-probe.js';
import {
  OPEN_FOLDER_CHANNEL,
  OPEN_RECENT_FOLDER_CHANNEL,
  adaptMenuForPlatform,
  fileMenuTemplate,
  helpMenuTemplate,
  openRecentItems,
} from './app-menu.js';
import {
  createAppUpdater,
  createUpdateSettings,
  macAppBundlePath,
  parseCodesignDetails,
  resolvePackagedFeedUrl,
  resolveUpdateSkip,
  readPackagedPublishers,
  resolveLinuxPackage,
  type MacSignature,
  type UpdateState,
  type UpdaterLike,
} from './app-updater.js';
import {
  installFailedDialog,
  manualCheckDialog,
  quitWithTurnsDialog,
  readyDialog,
  runningTurnsDialog,
  saveFailedDialog,
  unreachableEditorsDialog,
  unsavedDialog,
  closeUnsavedDialog,
  closeUnreachableDialog,
  closeSaveFailedDialog,
  type UpdateDialog,
} from './app-update-dialogs.js';
import { UNCONFIGURED_FEED_URL, UPDATE_FEED_PLATFORMS } from './update-feed.mjs';
import { createUpdateQuitGuard, createUpdateRestart, type RunningTurn } from './update-restart.js';
import {
  createCodeModeCloseGuard,
  createUnsavedFilesQuery,
  createUnsavedQuitGuard,
} from './code-mode-unsaved-files.js';
import {
  SESSION_VIEW_CHANNEL,
  matchSessionView,
  routeCodeViewKey,
  sessionViewMenuItems,
  mainWindowViewMenuItems,
  type SessionView,
} from './code-view-shortcuts.js';
import { codeModeMenuTemplate, type CodeModeShellAction } from './code-mode-shortcuts.js';
import { DESKTOP_SETUP_CHANNELS } from './desktop-setup-channels.js';
import { RECENT_FOLDERS_ADD_CHANNEL, createRecentFolders } from './recent-folders.js';
import { createRemoteHubKeystore } from './remote-hub-keystore.js';
import { safeStorageCipher } from './key-cipher.js';
import { desktopServerHost } from './local-network-host.js';
import { createAiProviderStore } from './ai-provider-store.js';
import { createAiProviderGateway } from './ai-provider-auth.js';
import { createAiModelGateway } from './ai-model-gateway.js';
import { createAiUsageStore } from './ai-usage-store.js';
import { registerAiProviderIpc } from './ai-provider-ipc.js';
import { pushSessionBranch } from './session-branch-push.js';
import { attachRemoteHubBridge, createRemoteHubService } from './remote-hub-service.js';
import { createHubLoginWindows, HUB_LOGIN_TOKEN_CHANNEL } from './hub-login-window.js';
import {
  createDesktopRunner,
  createDesktopRunnerSettings,
  linkedFolders,
  sendToServerProcess,
  withRunnerOps,
  type RunnerSocket,
} from './desktop-runner.js';
import {
  LOCAL_SESSION_ALLOWED_CHANNEL,
  PREPARE_LOCAL_SESSION_CHANNEL,
  createLocalServerApi,
  authorizeStartLocalSession,
  authorizeLocalSessionStatus,
  localSessionStatus,
  LOCAL_SESSION_STATUS_CHANNEL,
  type LocalSessionStatus,
  isAllowedBridgeOrigin,
  prepareLocalSession,
  LOCAL_SESSION_PROGRESS_CHANNEL,
  LOCAL_MACHINE_ID_CHANNEL,
  type StartLocalSessionResult,
} from './local-session-bridge.js';
import {
  closePreviewWindowsWhenUiGone,
  createPreviewDriver,
  handlePreviewOpMessage,
} from './preview-driver.js';
import { createPreviewScreencaster, type ScreencastWindow } from './preview-screencast.js';
import {
  DESKTOP_RUNNER_IPC_DEVTOOLS_OP,
  DESKTOP_RUNNER_IPC_DEVTOOLS_RESULT,
  DESKTOP_RUNNER_IPC_PREVIEW_OP,
  DESKTOP_RUNNER_IPC_PREVIEW_RESULT,
} from '../shared/utils/desktopRunnerProtocol.js';
import { colors } from '../shared/designTokens.js';
import { mainWindowFrame } from './main-window-frame.js';
import { createDebugBrowserInspector, handleDevtoolsOpMessage } from './debug-browser-inspect.js';
import { createDevtoolsRouter } from './debug-browser-control.js';
import { createDebugBrowserPerf, nodePerfFiles } from './debug-browser-perf.js';
import { agentActiveOf, agentIdleOf } from './debug-browser-debugger.js';
import { cloneProjectRepo, parseGhGitProtocol, type RepoSource } from './hub-repo-clone.js';
import {
  CLONE_HUB_PROJECT_CHANNEL,
  cloneHubProject,
  type CloneHubProjectResult,
} from './add-project-clone.js';
import {
  createCodeServerQuitGuard,
  createCodeServerRuntime,
  readBundledExtension,
} from './code-server-runtime.js';
import { createEditorBridge, createHubSessionContextLoader } from './code-mode-editor-bridge.js';
import { hubHost, type AutomationAction, type AutomationMenuEntry } from './automated-turns.js';
import {
  createAutomationIndicator,
  createBannerSubscribers,
  type AutomationIndicator,
} from './automation-indicator.js';
import {
  createRemoteHubsSettingsOpener,
  type SettingsWindowLike,
} from './remote-hubs-settings-opener.js';
import {
  createLocalFolderOpener,
  keepHubListed,
  OPEN_LOCAL_FOLDER_CHANNEL,
  TAKE_PENDING_LOCAL_FOLDER_CHANNEL,
  type SavedServer,
} from './local-folder-opener.js';
import {
  CODE_MODE_FOCUS_LAST_CHANNEL,
  CODE_MODE_MENU_CHANNEL,
  CODE_MODE_OPEN_CHANNEL,
  CODE_MODE_LOCAL_UI_CHANNEL,
  CODE_MODE_SUPPORTED_CHANNEL,
  authorizeCodeModeOpen,
  createCodeModeFolderClient,
  isCodeModeLocalUiSender,
  routeCodeModeMenu,
  type CodeModeOpenResult,
} from './code-mode-bridge.js';
import {
  routeOpenToCodeView as routeCodeViewOpen,
  CODE_VIEW_OPEN_READY,
  codeViewOpenResult,
  CODE_VIEW_UPDATE_HUB_MESSAGE,
} from './code-view-open.js';
import { createCodeModeSessions } from './code-mode-sessions.js';
import {
  CODE_VIEW_ALLOWED_CHANNEL,
  CODE_VIEW_CLOSE_CHANNEL,
  CODE_VIEW_ACTIVE_REF_CHANNEL,
  CODE_VIEW_OPEN_FILE_CHANNEL,
  CODE_VIEW_RECT_CHANNEL,
  CODE_VIEW_SEARCH_REFS_CHANNEL,
  CODE_VIEW_SHOW_CHANNEL,
  CODE_VIEW_SNAPSHOT_CHANNEL,
  CODE_VIEW_OVERLAY_CHANNEL,
  CODE_VIEW_PAGE_FOCUS_CHANNEL,
  CODE_VIEW_STATE_CHANNEL,
  codeViewSenderAllowed,
  createCodeViewHost,
  isLoadedCodeViewSession,
  createMainWindowCloseGuard,
  parseCodeViewRect,
  type CodeViewSnapshotPart,
  type CodeViewState,
} from './code-view-host.js';
import { createEditorLayouts } from './editor-layout.js';
import { createCodeViewWorkbench } from './code-view-workbench.js';
import type { WorkbenchOptions } from './code-mode-workbench.js';
import { lazyFlowSiteSealer } from './flow-site-seal.js';
import { createHubShipStateFetcher, createShipStateFollowers } from './code-mode-ship-state.js';
import {
  createEpicProgressFollowers,
  createHubBoardProgressFetcher,
} from './code-mode-epic-progress.js';
import { createEditorFinalize } from './code-mode-finalize.js';
import { createEditorOnDemandReview } from './code-mode-on-demand-review.js';
import { createHubFindingReplies, createReviewActions } from './code-mode-review-actions.js';
import { createCodeModeWorkspaces } from './code-mode-workspace.js';
import { createTurnChanges } from './code-mode-turn-changes.js';
import { createBrowserSplitStore } from './code-mode-layout.js';
import {
  DEBUG_BROWSER_PARTITION,
  configureDebugBrowserSession,
  fetchFaviconDataUrl,
} from './debug-browser.js';
import {
  createMaskingStore,
  unmaskConfirmation,
  type MaskingMenuItem,
} from './debug-browser-masking.js';
import { createCodeModeEditorImport } from './editor-import.js';
import { createEditorImportWindows } from './editor-import-window.js';
import { urlOrigin } from './remote-auth-scope.js';
import { buildPreviewExclusionsMessage } from './preview-exclusions.js';
import { embeddablePreviewHeaders } from './preview-frame-headers.js';
import { parseFileOpenRequest } from './code-mode-worktree-path.js';
import {
  createRefSearch,
  parseRefSearchRequest,
  type RefSearchResult,
} from './code-mode-ref-search.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const isDev = process.env.NODE_ENV === 'development';

// One app per user profile. A second launch (a double click on Windows, the
// launcher again on Linux) would start a second bundled server on the same
// database; it hands over to the running app, which comes to the front.
if (!app.requestSingleInstanceLock()) app.exit(0);

// Packaged builds isolate under Electron userData. Dev uses the same default
// data dir as `npm run dev:server` (~/.agent-hub/data) unless AGENT_HUB_DATA_DIR
// is set, so GitHub OAuth and SQLite survive switching between dev modes.
const USER_DATA = isDev
  ? resolveElectronDevUserDataDir()
  : path.join(app.getPath('userData'), 'data');

type ConnectionConfig = RemoteConnection;
type AuthTokenRecord = ScopedAuthRecord;

let mainWindow: BrowserWindow | null = null;
let serverProcess: ChildProcess | null = null;

// Connection config (file-backed for Electron)

const CONNECTION_CONFIG_PATH = path.join(USER_DATA, 'connection.json');
const serverConnections = createServerConnectionStore(USER_DATA);
// JWT bearer tokens are persisted alongside the legacy apiKey so the
// webRequest interceptor can inject Authorization headers on the very
// first request (before the React app boots).
const AUTH_TOKEN_PATH = path.join(USER_DATA, 'auth-token.json');

let cachedConnConfig: ConnectionConfig | null = null;
let cachedAuthToken: AuthTokenRecord | null = null;

function readConnectionConfig(): ConnectionConfig {
  if (cachedConnConfig) return cachedConnConfig;
  try {
    if (existsSync(CONNECTION_CONFIG_PATH)) {
      cachedConnConfig = JSON.parse(
        readFileSync(CONNECTION_CONFIG_PATH, 'utf-8'),
      ) as ConnectionConfig;
      return cachedConnConfig;
    }
  } catch {}
  cachedConnConfig = { mode: 'local', remoteUrl: '', apiKey: '' };
  return cachedConnConfig;
}

function writeConnectionConfig(config: ConnectionConfig) {
  mkdirSync(path.dirname(CONNECTION_CONFIG_PATH), { recursive: true });
  writeFileSync(CONNECTION_CONFIG_PATH, JSON.stringify(config, null, 2) + '\n');
  cachedConnConfig = config;
}

function readAuthToken(): AuthTokenRecord | null {
  if (cachedAuthToken !== null) return cachedAuthToken;
  try {
    if (existsSync(AUTH_TOKEN_PATH)) {
      const parsed = JSON.parse(readFileSync(AUTH_TOKEN_PATH, 'utf-8'));
      if (parsed && typeof parsed.token === 'string') {
        cachedAuthToken = parsed;
        return cachedAuthToken;
      }
    }
  } catch {}
  cachedAuthToken = null;
  return cachedAuthToken;
}

function writeAuthToken(record: AuthTokenRecord | null | undefined) {
  mkdirSync(path.dirname(AUTH_TOKEN_PATH), { recursive: true });
  if (record === null || record === undefined) {
    // Prefer unlinking so "missing file = unauthenticated" is unambiguous.
    // Fall back to overwriting with an empty file if unlink fails (e.g.
    // locked on Windows) — readAuthToken recovers either way.
    try {
      if (existsSync(AUTH_TOKEN_PATH)) unlinkSync(AUTH_TOKEN_PATH);
    } catch {
      try {
        writeFileSync(AUTH_TOKEN_PATH, '');
      } catch {}
    }
    cachedAuthToken = null;
    return;
  }
  // Atomic write: tmpfile + rename. An interrupted write can otherwise
  // leave a corrupt JSON that blocks login until the user deletes it.
  const tmpPath = `${AUTH_TOKEN_PATH}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmpPath, AUTH_TOKEN_PATH);
  cachedAuthToken = record;
}

// Inject auth headers on every request to the remote host so the initial
// page load (and all subsequent assets/fetches) is authenticated. The React
// client also reads credentials from localStorage/IPC, but it can't run
// until the HTML loads — and the HTML load itself needs the header.
//
// Precedence:
//   1. Authorization: Bearer <jwt>, only when the JWT was issued by this origin
//   2. X-API-Key: <apiKey>
function installRemoteApiKeyInjector() {
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    Object.assign(
      details.requestHeaders,
      remoteAuthHeaders({
        connection: readConnectionConfig(),
        authRecord: readAuthToken(),
        requestUrl: details.url,
      }),
    );
    callback({ requestHeaders: details.requestHeaders });
  });
}

/** Whether `url` is a page of the local UI, the configured remote Hub or a saved org server. */
function isHubPageUrl(url: string): boolean {
  const origin = urlOrigin(url);
  if (!origin) return false;
  const hubUrls = [...localUiOrigins()];
  const config = readConnectionConfig();
  if (config.mode === 'remote' && config.remoteUrl) hubUrls.push(config.remoteUrl);
  for (const org of serverConnections.readServers()) {
    if (org.remote_url) hubUrls.push(org.remote_url);
  }
  return hubUrls.some((u) => urlOrigin(u) === origin);
}

// A desktop-run session's preview pane frames http://localhost:<port> directly.
function installPreviewFrameHeaders() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    let topUrl: string | null = null;
    try {
      topUrl = details.frame?.top?.url ?? details.webContents?.getURL() ?? null;
    } catch {
      topUrl = null;
    }
    const headers = embeddablePreviewHeaders(
      {
        url: details.url,
        resourceType: details.resourceType,
        topUrl,
        responseHeaders: details.responseHeaders,
      },
      isHubPageUrl,
    );
    callback(headers ? { responseHeaders: headers } : {});
  });
}

function installMediaPermissionHandler() {
  session.defaultSession.setPermissionRequestHandler(
    (_webContents, permission, callback, details) => {
      resolvePermissionRequest(permission, details, {
        platform: process.platform,
        getMediaAccessStatus: (type) => systemPreferences.getMediaAccessStatus(type),
        askForMediaAccess: (type) => systemPreferences.askForMediaAccess(type),
      })
        .then(callback)
        .catch(() => callback(false));
    },
  );
}

const keyCipher = safeStorageCipher(safeStorage, process.platform);

// Hub sign-in through the Hub's own login page, in a window with its own
// in-memory session. The JWT it yields is only used to mint a personal key.
const hubLoginWindows = createHubLoginWindows({
  createWindow: ({ partition, title }) =>
    new BrowserWindow({
      width: 520,
      height: 720,
      title,
      parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
      autoHideMenuBar: true,
      webPreferences: {
        partition,
        preload: path.join(__dirname, 'hub-login-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    }),
  openExternal: (url) => void shell.openExternal(url),
  clearPartition: (partition) =>
    void session
      .fromPartition(partition)
      .clearStorageData()
      .catch(() => {}),
});

ipcMain.on(HUB_LOGIN_TOKEN_CHANNEL, (event, record) => {
  event.returnValue = true;
  hubLoginWindows.receiveToken(event, record);
});

// Personal keys the local server uses to call remote Hubs. The server asks
// for them over the fork IPC channel; it never reads these files.
const remoteHubService = createRemoteHubService({
  openLogin: (url) => hubLoginWindows.signIn(url),
  keystore: createRemoteHubKeystore(USER_DATA, keyCipher),
  reuseSources: () => ({
    connection: readConnectionConfig(),
    authRecord: readAuthToken(),
    savedServers: serverConnections.readServers(),
  }),
  hostname: () => os.hostname(),
});

// Desktop runner: cloud Hubs the user opted in for ("Allow local sessions")
// run session turns and terminals here, through the bundled local server.
// Main holds the Hub connections and keys; the server only sees the frames.
const DESKTOP_RUNNER_FOLDER_REFRESH_MS = 60_000;
const desktopRunnerSettings = createDesktopRunnerSettings(USER_DATA);
// Streams a desktop-run session's hidden preview window to the Hub's Agent
// browser pane while a pane is open there. `previewDriver` is defined below;
// these callbacks only run once frames arrive.
const previewScreencaster = createPreviewScreencaster({
  windowOf: (sessionId) => {
    const target = previewDriver.windowOf(sessionId);
    // The driver's windows are real BrowserWindows; it types only what it uses.
    return target
      ? {
          win: target.win as unknown as ScreencastWindow,
          origin: target.origin,
          hubUrl: target.hubUrl,
        }
      : null;
  },
  isBusy: (sessionId) => previewDriver.isBusy(sessionId),
});
// Created further down, once the Code view sessions and the editor bridge exist.
let automationIndicator: AutomationIndicator | null = null;
const desktopRunner = createDesktopRunner({
  settings: desktopRunnerSettings,
  screencast: previewScreencaster,
  onStatusChange: () => automationIndicator?.refresh(),
  onAutomatedTurnsChange: () => automationIndicator?.refresh(),
  onFirstAutomatedTurn: (hubUrl) => {
    const where = process.platform === 'darwin' ? 'menu bar' : 'tray';
    showNotification({
      title: 'Automated turns are running on this computer',
      body: `Automation you started on ${hubHost(hubUrl)} is running a turn here. Turn it off from the Agent Hub ${where} icon, the Automation menu, or Settings, Remote Hubs.`,
      mainWindow,
    });
  },
  hubs: () => remoteHubService.list(),
  getKey: (hubUrl) => remoteHubService.getKey({ url: hubUrl }).key,
  listFolders: async (hub) =>
    linkedFolders(
      await createLocalServerApi(localServerApiBase(), fetch, 10_000).listProjects(),
      hub,
    ),
  forwardToServer: (msg, onFailed) => sendToServerProcess(serverProcess, msg, onFailed),
  // Re-verifying marks the Hub signed out when the key is rejected, which also
  // keeps the next sync from reconnecting with it.
  checkKey: async (hub) => {
    try {
      const record = await remoteHubService.verify({ id: hub.id });
      if (record.status === 'signed_out') return 'rejected';
      return record.status === 'ok' ? 'ok' : 'unknown';
    } catch {
      return 'unknown';
    }
  },
  // Node's WHATWG WebSocket: the key rides in the subprotocol list, not a header.
  createSocket: (url, protocols) => new WebSocket(url, protocols) as unknown as RunnerSocket,
  machineName: () => os.hostname(),
  appVersion: () => app.getVersion(),
  // Read at call time: the Code view sessions are created further down.
  isCodeModeOpen: (sessionId) => codeModeSessions.sessions().includes(sessionId),
  onTurnFromOtherDevice: ({ sessionName }) =>
    showNotification(turnFromOtherDeviceNotice(sessionName, mainWindow)),
  pushBranch: (req) =>
    pushSessionBranch(
      {
        env: { ...process.env, PATH: mergeElectronServerPath(process.env.PATH) },
        getKey: (url) => remoteHubService.getKey({ url }).key,
        spawnGit: (args, opts) =>
          spawn('git', args, {
            cwd: opts.cwd,
            env: opts.env,
            stdio: ['ignore', 'ignore', 'pipe'],
            windowsHide: true,
          }),
      },
      req,
    ),
});
const remoteHubBridgeService = {
  ...withRunnerOps(remoteHubService, desktopRunner, {
    id: () => desktopRunnerSettings.machineId(),
    name: () => os.hostname(),
  }),
  confirmDevServerCommand: async (args: Record<string, unknown>) => {
    const opts = devServerCommandDialogOptions(parseDevServerCommandConfirm(args));
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    const result = parent
      ? await dialog.showMessageBox(parent, opts)
      : await dialog.showMessageBox(opts);
    return result.response === 0;
  },
};

// Code mode editor: one local code-server per open worktree folder,
// downloaded into userData on first use.
const bundledEditorExtension = readBundledExtension(
  path.join(__dirname, 'vscode-extension', 'dist'),
);
if (!bundledEditorExtension) {
  console.log(
    '[code-mode] Agent Hub editor extension not built; run npm run build:vscode-extension',
  );
}
const codeServerArchHere = codeServerArch(
  process.platform,
  process.arch,
  app.runningUnderARM64Translation,
);
// Where the editor cannot run, Code mode is hidden: the preload leaves out
// openCodeMode, the View menu leaves out its items, and an open is refused.
const codeModeHere = codeModeSupport(process.platform, codeServerArchHere);
if (!codeModeHere.supported) console.log(`[code-mode] ${codeModeHere.reason}`);
// Our editor build lives in the release bucket the app was built for, read
// from the packaged update feed like the updater does; never a guessed URL.
const editorDownloadBase = resolveEditorDownloadBase({
  isPackaged: app.isPackaged,
  packagedFeedUrl: app.isPackaged
    ? resolvePackagedFeedUrl(process.resourcesPath, UNCONFIGURED_FEED_URL)
    : null,
  env: process.env,
});
if (!editorDownloadBase.configured) console.log(`[code-mode] ${editorDownloadBase.reason}`);
const codeServerRuntime = createCodeServerRuntime({
  rootDir: path.join(USER_DATA, 'code-server'),
  downloadBase: editorDownloadBase,
  ...(bundledEditorExtension ? { extension: bundledEditorExtension } : {}),
  arch: codeServerArchHere,
  log: (message) => console.log(message),
  onProcessesChange: () => sendPreviewExclusions(),
});

/** Tell the local server which listeners are the editor's or the app's, never a preview. */
function sendPreviewExclusions(): void {
  if (!serverProcess?.connected) return;
  const port = localServerPort();
  serverProcess.send(
    buildPreviewExclusionsMessage({
      editors: codeServerRuntime.processes(),
      mainPid: process.pid,
      serverPort: Number.isInteger(port) && port ? port : null,
      editorRootDir: codeServerRuntime.rootDir,
    }),
  );
}

// File > Import Editor Settings…, also offered once when the first Code
// mode window opens on this machine.
const editorImportWindows = createEditorImportWindows({
  flow: createCodeModeEditorImport({ runtime: codeServerRuntime, userDataDir: USER_DATA }),
  html: path.join(__dirname, 'editor-import.html'),
  preload: path.join(__dirname, 'editor-import-preload.cjs'),
  log: (message) => console.log(message),
});

// Code view sessions. Main asks the bundled server for a session's worktree
// over the fork IPC channel; the path stays on this machine.
const codeModeFolders = createCodeModeFolderClient({
  send: (msg) => {
    if (!serverProcess?.connected) return false;
    serverProcess.send(msg);
    return true;
  },
});
// Which webContents are Code mode panels, and the Hub each one shows.
const codeModeBrowserSplit = createBrowserSplitStore(
  path.join(USER_DATA, 'code-mode-browser.json'),
);
// Debug browser sites whose credentials the agent may see; this machine only.
const debugBrowserMasking = createMaskingStore(
  path.join(USER_DATA, 'code-mode-browser-masking.json'),
  { log: (m) => console.warn(m) },
);
const debugBrowserMaskingUi = {
  menu(
    win: BrowserWindow,
    items: MaskingMenuItem[],
    pick: (action: Extract<MaskingMenuItem, { type: 'action' }>['action']) => void,
    anchor: { x: number; y: number } | null,
  ) {
    const template: Electron.MenuItemConstructorOptions[] = items.map((item) =>
      item.type === 'separator'
        ? { type: 'separator' }
        : item.type === 'label'
          ? { label: item.label, enabled: false }
          : { label: item.label, click: () => pick(item.action) },
    );
    Menu.buildFromTemplate(template).popup({ window: win, ...(anchor ?? {}) });
  },
  async confirm(win: BrowserWindow, site: string): Promise<boolean> {
    const { message, detail } = unmaskConfirmation(site);
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Show credentials', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message,
      detail,
    });
    return response === 0;
  },
};

/** The app's own loopback listeners, which the debug browser refuses to open. */
function appInternalPorts(): number[] {
  const ports = [
    ...codeServerRuntime.processes().map((p) => p.port),
    editorBridge.port(),
    localServerPort(),
  ];
  return ports.filter((p): p is number => Number.isInteger(p) && (p as number) > 0);
}

// The debug browser's partition is its own profile: not the default session
// (so the Hub credential injector never runs on it), not the editor's.
let debugBrowserBlocked: ((url: string) => Promise<boolean>) | null = null;
// Debug browser tabs whose location the agent emulates; only they may read geolocation.
const geolocationTabs = new Set<number>();
function ensureDebugBrowserSession(): (url: string) => Promise<boolean> {
  if (debugBrowserBlocked) return debugBrowserBlocked;
  debugBrowserBlocked = configureDebugBrowserSession(
    session.fromPartition(DEBUG_BROWSER_PARTITION),
    {
      internalPorts: appInternalPorts,
      downloadsDir: app.getPath('downloads'),
      appName: app.getName(),
      allowPermission: (webContentsId, permission) =>
        permission === 'geolocation' && geolocationTabs.has(webContentsId),
    },
  );
  return debugBrowserBlocked;
}
const codeModeWorkspaces = createCodeModeWorkspaces(path.join(USER_DATA, 'code-server', 'windows'));
// No window is open yet; files here are leftovers of a run that did not close them.
void codeModeWorkspaces.clear().catch(() => {});
// Seals recorded flows' secret fields to the site they were typed on.
const flowSiteSealer = lazyFlowSiteSealer(path.join(app.getPath('userData'), 'flow-seal.key'));
/** What a session's workbench needs from main, in its own window or in the main window. */
function workbenchOptions(sessionId: string, folder: string | undefined): WorkbenchOptions {
  return {
    sessionId,
    ...(folder ? { folder } : {}),
    // The Problems drawer's frame links: the same path as panel chat's file links.
    openFile: (req) => codeModeSessions.openFile(sessionId, req),
    copyText: (text) => clipboard.writeText(text),
    browserSplit: codeModeBrowserSplit,
    masking: debugBrowserMasking,
    maskingUi: debugBrowserMaskingUi,
    flowSealer: flowSiteSealer,
    internalPorts: appInternalPorts,
    setGeolocationAllowed: (webContentsId, allowed) => {
      if (allowed) geolocationTabs.add(webContentsId);
      else geolocationTabs.delete(webContentsId);
    },
    // Through the browser's own session: its request filter applies and the
    // Hub credential injector (default session only) never sees the request.
    loadFavicon: (url) =>
      fetchFaviconDataUrl(
        (u, init) =>
          session
            .fromPartition(DEBUG_BROWSER_PARTITION)
            .fetch(u, { credentials: 'omit', redirect: 'error', signal: init.signal }),
        url,
        ensureDebugBrowserSession(),
      ),
    // Read at call time: the bridge is created below.
    editorConnected: () => editorBridge.connected(sessionId),
    runCommand: (command) => void codeModeSessions.runCommand(sessionId, command),
    onAppShortcut: runAppShortcut,
    log: (message) => console.log(message),
  };
}

/** The main window while it is open. */
function liveMainWindow(): BrowserWindow | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
}

// The Code view: a session's workbench inside the main window, over a
// rectangle its page reserves (code-view-host.ts).
const codeFiles = createFilesController({
  state: () => codeViewHost.state(),
  folder: (id) => codeModeSessions.folderOf(id),
  shell: {
    trashItem: (p) => shell.trashItem(p),
    showItemInFolder: (p) => shell.showItemInFolder(p),
    copy: (text) => clipboard.writeText(text),
  },
  send: (channel, value) => liveMainWindow()?.webContents.send(channel, value),
  runCommand: (id, command) => codeModeSessions.runCommand(id, command),
  openDiff: (id, request) => codeModeSessions.openDiff(id, request),
});
const editorLayouts = createEditorLayouts(
  path.join(app.getPath('userData'), 'editor-layout.json'),
  (message) => console.log(message),
);
const codeViewHost = createCodeViewHost({
  createWorkbench: ({ sessionId, folder, hubUrl, projectId, events }) => {
    const win = liveMainWindow();
    if (!win) throw new Error('The Agent Hub window is closed.');
    ensureDebugBrowserSession();
    return createCodeViewWorkbench({
      ...workbenchOptions(sessionId, folder),
      mainWindow: win,
      editorLayouts,
      hubUrl,
      projectId,
      onTextFocus: (focused) => {
        codeFiles.editorFocus({ sessionId, hubUrl, projectId }, focused);
      },
      shellHtml: path.join(__dirname, 'code-mode-shell.html'),
      shellPreload: path.join(__dirname, 'code-mode-shell-preload.cjs'),
      events,
      onPaneFocus: () => {
        buildMenu();
      },
    });
  },
  open: (target) => codeModeSessions.open(target),
  page: {
    alive: () => !!liveMainWindow(),
    contentSize: () => {
      const bounds = liveMainWindow()?.getContentBounds();
      return { width: bounds?.width ?? 0, height: bounds?.height ?? 0 };
    },
    origin: () => {
      const url = liveMainWindow()?.webContents.getURL();
      return url ? urlOrigin(url) : null;
    },
    zoomFactor: () => liveMainWindow()?.webContents.getZoomFactor() ?? 1,
    isFocused: () => !!liveMainWindow()?.isFocused(),
    focus: () => {
      const win = liveMainWindow();
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    },
    send: (channel, payload) => {
      liveMainWindow()?.webContents.send(channel, payload);
      if (channel === 'code-view:state-changed') codeFiles.reconcile();
    },
  },
  confirmClose: (sessionIds) => confirmCodeModeClose(sessionIds, false),
  // The macOS menu's editor items and Close act on the session on screen.
  onActiveChange: () => {
    if (app.isReady()) buildMenu();
  },
  log: (message) => console.log(message),
});

const codeModeSessions = createCodeModeSessions({
  runtime: codeServerRuntime,
  resolveFolder: (target) =>
    codeModeFolders.request(
      target.hub === 'local'
        ? { local: true, sessionId: target.sessionId }
        : {
            hubUrl: target.hubUrl,
            hubId:
              remoteHubService.list().find((h) => urlOrigin(h.url) === urlOrigin(target.hubUrl))
                ?.id ?? null,
            sessionId: target.sessionId,
            remoteProjectId: target.projectId,
          },
    ),
  createHostedView: (opts) => codeViewHost.createHandle(opts),
  // Each window's workspace file carries its bridge settings; windows on one folder share a server.
  workspaces: codeModeWorkspaces,
  confirmClose: (sessionIds, quitting) => confirmCodeModeClose(sessionIds, quitting),
  // The macOS menu bar enables the editor items once the editor is up.
  onEditorReadyChange: () => {
    if (app.isReady()) buildMenu();
  },
  // Read at call time: the followers are created below.
  shipState: {
    start: (target) => shipStateFollowers.start(target),
    stop: (sessionId) => shipStateFollowers.stop(sessionId),
  },
  epicProgress: {
    start: (target) => epicProgressFollowers.start(target),
    stop: (sessionId) => epicProgressFollowers.stop(sessionId),
    refresh: (sessionId) => epicProgressFollowers.refresh(sessionId),
  },
  editorBridge: {
    // Read at call time: the bridge is created right below.
    register: (target) => editorBridge.register(target),
    push: (sessionId, event) => editorBridge.push(sessionId, event),
  },
  log: (message) => console.log(message),
});

// Bring-your-own-key AI providers. Keys stay in main: the model gateway adds
// them to requests it sends straight to the provider for the editor.
const aiProviderStore = createAiProviderStore(USER_DATA, keyCipher);
const aiProviderGateway = createAiProviderGateway({ store: aiProviderStore });
const aiUsageStore = createAiUsageStore(USER_DATA);
const aiModelGateway = createAiModelGateway({
  providers: aiProviderGateway,
  usage: aiUsageStore,
});

// The bundled editor extension reaches the window through this loopback bridge.
const editorBridge = createEditorBridge({
  ai: aiModelGateway,
  // Read at call time: the search is created right below.
  editorState: (target, state) => codeFiles.editorState(target, state),
  refAnswer: (sessionId, answer) => codeModeRefSearch.answer(sessionId, answer),
  unsavedAnswer: (sessionId, answer) => codeModeUnsavedFiles.answer(sessionId, answer),
  closeWindow: (sessionId) => codeModeSessions.closeWindow(sessionId),
  openAiProviders: async () => (await openSettingsView('settings:ai-providers')) !== 'none',
  aiProviders: () => aiProviderGateway.readiness(),
  focusPanelTab: (sessionId, tab, target) => codeModeSessions.focusPanelTab(sessionId, tab, target),
  sendSelection: (sessionId, selection) => codeModeSessions.sendSelection(sessionId, selection),
  askAgent: (sessionId, prompt) => codeModeSessions.askAgent(sessionId, prompt),
  review: createReviewActions({
    postReply: createHubFindingReplies({
      getKey: (hubUrl) =>
        isLocalUiHub(hubUrl) ? '' : remoteHubService.getKey({ url: hubUrl }).key,
    }),
    folderOf: (sessionId) => codeModeSessions.folderOf(sessionId),
    // Read at call time: the followers are created below.
    onReplied: (sessionId) => void shipStateFollowers.refresh(sessionId),
  }),
  turns: {
    list: (sessionId) => turnChanges.turns(sessionId),
    file: (sessionId, turnId, file, at) => turnChanges.turnFile(sessionId, turnId, file, at),
    discard: (sessionId, turnId, file) => turnChanges.discardFile(sessionId, turnId, file),
    initRepo: (sessionId) => turnChanges.initRepo(sessionId),
  },
  loadContext: createHubSessionContextLoader({
    // The bundled server takes loopback calls without a key.
    getKey: (hubUrl) => (isLocalUiHub(hubUrl) ? '' : remoteHubService.getKey({ url: hubUrl }).key),
  }),
  shipState: {
    current: (sessionId) => shipStateFollowers.current(sessionId),
    replay: (sessionId) => shipStateFollowers.replay(sessionId),
  },
  epicProgress: {
    current: (sessionId) => epicProgressFollowers.current(sessionId),
    refresh: (sessionId) => epicProgressFollowers.refresh(sessionId),
    replay: (sessionId) => epicProgressFollowers.replay(sessionId),
  },
  automatedTurn: {
    stop: (sessionId) => {
      const turn = desktopRunner.automatedTurnForSession(sessionId);
      return !!turn && desktopRunner.stopAutomatedTurn(turn.hubUrl, turn.turnId);
    },
    replay: (sessionId) => automationIndicator?.replay(sessionId),
  },
  // Read at call time: the followers are created below.
  finalize: {
    start: (target, level, engine) => editorFinalize.start(target, level, engine ?? null),
    cancel: (target) => editorFinalize.cancel(target),
  },
  onDemandReview: {
    start: (target, opts) => editorOnDemandReview.start(target, opts),
    cancel: (target) => editorOnDemandReview.cancel(target),
    branches: (target, query) => editorOnDemandReview.branches(target, query),
  },
  log: (message) => console.log(message),
});

// A key added or removed in Settings reaches open editors without a reload.
aiProviderStore.onChange(() => {
  try {
    editorBridge.broadcast({ type: 'aiProviders', state: aiProviderGateway.readiness() });
  } catch (err) {
    console.log(`Could not read AI provider settings: ${String(err)}`);
  }
});

// The panel composer's `@` picker searches the worktree through the editor.
const codeModeRefSearch = createRefSearch({
  hasWindow: (sessionId) => codeModeSessions.folderOf(sessionId) !== null,
  connected: (sessionId) => editorBridge.connected(sessionId),
  push: (sessionId, event) => editorBridge.push(sessionId, event),
});

// Asked before restarting to install an update, so unsaved editor files are not lost.
const codeModeUnsavedFiles = createUnsavedFilesQuery({
  connected: (sessionId) => editorBridge.connected(sessionId),
  push: (sessionId, event) => editorBridge.push(sessionId, event),
});

// Automated turns running here: a tray (menu bar) item while they run, the
// app's Automation menu, a banner on Linux, and the Code mode status bar.
const AUTOMATION_BANNER_CHANNEL = 'automation:banner';
const automationBannerWindows = createBannerSubscribers(AUTOMATION_BANNER_CHANNEL);
let automationMenuEntries: AutomationMenuEntry[] = [];

function automationTrayIcon() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
  if (img.isEmpty()) return img;
  const small = img.resize({ width: 16, height: 16 });
  if (process.platform === 'darwin') small.setTemplateImage(true);
  return small;
}

// Settings tabs from main (Remote Hubs for the Automation menu, AI providers for
// the Code mode editor): in place on the local UI,
// otherwise in a local UI window so a remote Hub page keeps its place.
const openSettingsView = createRemoteHubsSettingsOpener({
  mainWindow: () => {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow();
    const win = mainWindow;
    return win ? settingsWindowOf(win) : null;
  },
  isLocalUi: (url) => isLocalUiHub(url),
  localUiUrl: () => (isDev ? 'http://localhost:3050' : `http://localhost:${localServerPort()}`),
  createLocalWindow: () => {
    const win = new BrowserWindow({
      width: 1100,
      height: 800,
      title: 'Agent Hub',
      backgroundColor: colors.canvas,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    // Same as the main window: links open in the default browser.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('http')) void shell.openExternal(url);
      return { action: 'deny' };
    });
    return settingsWindowOf(win);
  },
});

function settingsWindowOf(win: BrowserWindow): SettingsWindowLike {
  return {
    isDestroyed: () => win.isDestroyed(),
    isMinimized: () => win.isMinimized(),
    restore: () => win.restore(),
    show: () => win.show(),
    focus: () => win.focus(),
    getURL: () => win.webContents.getURL(),
    executeJavaScript: (code) => win.webContents.executeJavaScript(code),
    loadURL: (url) => win.loadURL(url),
  };
}

function runAutomationAction(action: AutomationAction) {
  switch (action.kind) {
    case 'stop':
      desktopRunner.stopAutomatedTurn(action.hubUrl, action.turnId);
      return;
    case 'open': {
      const turn = desktopRunner.automatedTurn(action.hubUrl, action.turnId);
      if (!turn) return;
      if (
        routeOpenToCodeView({
          hubUrl: turn.hubUrl,
          projectId: turn.remoteProjectId,
          sessionId: turn.sessionId,
        })
      )
        return;
      dialog.showErrorBox('Code mode unavailable', CODE_VIEW_UPDATE_HUB_MESSAGE);
      return;
    }
    case 'set-automated':
      desktopRunner.setAutomatedTurnsAllowed(action.hubUrl, action.allowed);
      return;
    case 'open-settings':
      void openSettingsView().catch(() => {});
  }
}

function automationMenuTemplate(entries: AutomationMenuEntry[]): MenuItemConstructorOptions[] {
  return entries.map((e): MenuItemConstructorOptions => {
    if (e.type === 'separator') return { type: 'separator' };
    const action = e.action;
    return {
      label: e.label,
      enabled: e.enabled ?? true,
      ...(e.submenu ? { submenu: automationMenuTemplate(e.submenu) } : {}),
      ...(action ? { click: () => runAutomationAction(action) } : {}),
    };
  });
}

automationIndicator = createAutomationIndicator({
  turns: () => desktopRunner.automatedTurns(),
  hubs: () =>
    remoteHubService.list().map((h) => {
      const status = desktopRunner.status(h.url);
      return { url: h.url, localSessions: status.allowed, automatedTurns: status.automatedTurns };
    }),
  createTray: () => {
    try {
      return new Tray(automationTrayIcon());
    } catch (err) {
      console.warn('[automation] tray unavailable:', (err as Error)?.message ?? err);
      return null;
    }
  },
  buildMenu: (entries) => Menu.buildFromTemplate(automationMenuTemplate(entries)),
  setAppMenuEntries: (entries) => {
    if (JSON.stringify(entries) === JSON.stringify(automationMenuEntries)) return;
    automationMenuEntries = entries;
    if (app.isReady()) buildMenu();
  },
  // Some Linux desktops draw no tray icon at all.
  useBanner: process.platform === 'linux',
  showBanner: (text) => automationBannerWindows.broadcast(text),
  codeModeSessions: () => codeModeSessions.sessions(),
  pushToCodeMode: (sessionId, state) => {
    void editorBridge.push(sessionId, { type: 'automatedTurn', state }).catch(() => {});
  },
});
// A page that loads while turns run asks for the banner from its preload.
ipcMain.on(AUTOMATION_BANNER_CHANNEL, (event) => {
  automationBannerWindows.add(event.sender);
  event.returnValue = automationIndicator?.bannerText() ?? null;
});

// Each open Code view follows its session's Finalize state on the
// session's Hub; the editor extension gets it over the bridge.
const shipStateFollowers = createShipStateFollowers({
  fetchShipState: createHubShipStateFetcher({
    getKey: (hubUrl) => (isLocalUiHub(hubUrl) ? '' : remoteHubService.getKey({ url: hubUrl }).key),
  }),
  folderOf: (sessionId) => codeModeSessions.folderOf(sessionId),
  push: (sessionId, event) => editorBridge.push(sessionId, event),
  log: (message) => console.log(message),
});

// Agent Hub: Finalize in the editor starts and cancels runs on the session's
// Hub, sending what the panel's Finalize button sends.
const editorFinalize = createEditorFinalize({
  getKey: (hubUrl) => (isLocalUiHub(hubUrl) ? '' : remoteHubService.getKey({ url: hubUrl }).key),
  // A desktop-run session's hand-off checks the request came from its machine.
  machineId: (target) => (isLocalUiHub(target.hubUrl) ? null : desktopRunnerSettings.machineId()),
  refresh: (sessionId) => shipStateFollowers.refresh(sessionId),
  log: (message) => console.log(message),
});

// Agent Hub: Review changes in the editor starts and cancels an on-demand
// review of the session's current changes on its Hub.
const editorOnDemandReview = createEditorOnDemandReview({
  getKey: (hubUrl) => (isLocalUiHub(hubUrl) ? '' : remoteHubService.getKey({ url: hubUrl }).key),
  refresh: (sessionId) => shipStateFollowers.refresh(sessionId),
  log: (message) => console.log(message),
});

// Each open Code view follows its session's epic (or the owner's open
// cards) on the session's Hub for the editor extension's Epic view.
const epicProgressFollowers = createEpicProgressFollowers({
  fetchProgress: createHubBoardProgressFetcher({
    getKey: (hubUrl) => (isLocalUiHub(hubUrl) ? '' : remoteHubService.getKey({ url: hubUrl }).key),
  }),
  isFocused: (sessionId) => codeModeSessions.isFocused(sessionId),
  push: (sessionId, event) => editorBridge.push(sessionId, event),
  log: (message) => console.log(message),
});

// Each desktop-run turn and each local chat turn is snapshotted at start and
// end (the bundled server asks before the CLI starts); the editor extension
// shows what changed.
const turnChanges = createTurnChanges({
  folderOf: (sessionId) => codeModeSessions.folderOf(sessionId),
  push: (sessionId, event) => editorBridge.push(sessionId, event),
  log: (message) => console.log(message),
});

// Local preview for desktop-run sessions: the agent's preview tool drives a
// hidden window per session, pinned to the app's localhost origin. Not
// off-screen rendering: the pinned Electron has advisories in that path (see
// dependency-security-guards.test.ts); a hidden window still paints, so
// capturePage works.
// The agent's devtools tool: each session reads only its own window's browser.
// Traces and heap snapshots stream to files here; the bundled server uploads
// them as session artifacts and removes them.
const debugBrowserInspector = createDebugBrowserInspector({
  resolve: (sessionId, hubUrl) => codeModeSessions.debugBrowserFor(sessionId, hubUrl),
  perf: createDebugBrowserPerf({
    files: nodePerfFiles(path.join(app.getPath('userData'), 'devtools-captures')),
    log: (message) => console.log(message),
  }),
});
// Reads go to the inspector; control, evaluate and interception ops to the window's controller.
const devtoolsRouter = createDevtoolsRouter({
  inspector: debugBrowserInspector,
  resolve: (sessionId, hubUrl) => codeModeSessions.debugBrowserFor(sessionId, hubUrl),
});
const previewDriver = createPreviewDriver({
  onChange: (sessionId) => previewScreencaster.windowChanged(sessionId),
  createWindow: (sessionId) =>
    new BrowserWindow({
      show: false,
      paintWhenInitiallyHidden: true,
      width: 1280,
      height: 800,
      webPreferences: {
        // In-memory partition per session: no cookies shared with the Hub UI.
        partition: `preview-driver:${sessionId}`,
        // Keep rendering while hidden so screenshots and timers are current.
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    }),
});

function isRemoteMode() {
  const config = readConnectionConfig();
  return config.mode === 'remote' && !!config.remoteUrl;
}

// Server boot

const DEFAULT_SERVER_PORT = Number(process.env.AGENT_HUB_PORT) || 3051;
let serverLog: WriteStream | null = null;

function writeServerLog(text: string) {
  if (!serverLog) {
    mkdirSync(USER_DATA, { recursive: true });
    const logPath = path.join(USER_DATA, 'server.log');
    serverLog = createWriteStream(logPath, { flags: 'a' });
    console.log('[server] Logging to', logPath);
  }
  serverLog.write(text);
}

const LOCAL_SERVER_STATUS_CHANNEL = 'local-server:status';

const serverSupervisor = createServerSupervisor({
  defaultPort: DEFAULT_SERVER_PORT,
  start: () => launchServerProcess(),
  onStateChange: (state) => broadcastLocalServerStatus(state),
});

function localServerStatus(state: ServerState) {
  return { state, message: localServerBannerText(state) };
}

/** Every window shows or clears its local-server banner from this. */
function broadcastLocalServerStatus(state: ServerState) {
  const status = localServerStatus(state);
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(LOCAL_SERVER_STATUS_CHANNEL, status);
  }
}

// A page loading during downtime asks for the current status from its preload.
ipcMain.on(LOCAL_SERVER_STATUS_CHANNEL, (event) => {
  event.returnValue = localServerStatus(serverSupervisor.state());
});

/** Port the bundled server is listening on. */
function localServerPort(): number {
  return serverSupervisor.port();
}

function localServerApiBase(): string {
  return `http://127.0.0.1:${localServerPort()}/api`;
}

let firstBoot: { resolve: () => void; reject: (err: Error) => void } | null = null;

function startServer(): Promise<void> {
  return new Promise((resolve, reject) => {
    firstBoot = { resolve, reject };
    // Fallback: if we don't see "listening" within 10s, try anyway
    setTimeout(() => {
      firstBoot?.resolve();
      firstBoot = null;
    }, 10_000);
    serverSupervisor.launch();
  });
}

function launchServerProcess() {
  // Server is TypeScript; run via tsx (same as npm run dev:server). Unpacked from
  // app.asar so native modules in server/ resolve correctly.
  const serverDir = path.join(ROOT, 'server').replace('app.asar', 'app.asar.unpacked');
  const tsxCli = path.join(serverDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');

  // Tee server output to a log file so users can `tail -f` it
  writeServerLog(`\n----- ${new Date().toISOString()} server starting -----\n`);

  // When launched from Finder / the Windows shell, Electron's PATH is minimal.
  // Prepend common install locations for node-based CLIs, git, and gh — and use
  // the platform path delimiter (Windows needs `;`, not `:`). See merge-server-path.js.
  const mergedPath = mergeElectronServerPath(process.env.PATH);

  // Set env so the server knows to serve the built client.
  //
  // AGENT_HUB_MODE='local' is the trust signal that lets the server's
  // auth middleware short-circuit JWT/apiKey checks for this single-user
  // desktop install. It MUST only be set by deployment contexts that are
  // genuinely single-tenant (Electron, hypothetical CLI dev mode) — a
  // deployed web server must never set it. Source-of-truth lives in the
  // process env (not the orgs DB) so a Settings UI toggle can never
  // accidentally disable auth on a remote deployment.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: mergedPath,
    ELECTRON: '1',
    AGENT_HUB_MODE: 'local',
    AGENT_HUB_DATA_DIR: USER_DATA,
    // Loopback unless the owner turned on network access in Settings.
    AGENT_HUB_HOST: desktopServerHost(USER_DATA, process.env.AGENT_HUB_HOST),
    AGENT_HUB_SERVE_CLIENT: isDev ? '' : path.join(ROOT, 'client', 'dist'),
  };

  let proc: ChildProcess;
  try {
    if (isDev) {
      // In dev, use the system Node binary to avoid native module ABI mismatches
      // between Electron's embedded Node and the system Node that compiled them.
      // 'ipc' matches the production fork so the remote Hub bridge works in dev.
      proc = spawn('node', [tsxCli, 'index.ts'], {
        cwd: serverDir,
        env,
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      });
    } else {
      // In production, use Electron's fork (ELECTRON_RUN_AS_NODE) so native
      // modules rebuilt by electron-builder match the runtime.
      env.ELECTRON_RUN_AS_NODE = '1';
      proc = fork(tsxCli, ['index.ts'], {
        cwd: serverDir,
        env,
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      });
    }
  } catch (err) {
    serverGone(null, `failed to start: ${(err as Error)?.message || String(err)}`);
    return;
  }
  serverProcess = proc;

  attachRemoteHubBridge(proc, remoteHubBridgeService);
  proc.on('message', (msg) => {
    if (codeModeFolders.handleServerMessage(msg)) return;
    // The agent's interaction with a session is over: its debugger cleans up.
    const started = agentActiveOf(msg);
    if (started) {
      codeModeSessions.agentTurnStarted(started);
      return;
    }
    const idle = agentIdleOf(msg);
    if (idle) {
      codeModeSessions.agentTurnEnded(idle);
      return;
    }
    if (
      turnChanges.handleServerMessage(msg, (reply) => {
        if (proc.connected) proc.send(reply);
      })
    ) {
      return;
    }
    if (
      handlePreviewOpMessage(
        msg,
        previewDriver,
        (reply) => {
          if (proc.connected) proc.send(reply);
        },
        { op: DESKTOP_RUNNER_IPC_PREVIEW_OP, result: DESKTOP_RUNNER_IPC_PREVIEW_RESULT },
      )
    ) {
      return;
    }
    if (
      handleDevtoolsOpMessage(
        msg,
        devtoolsRouter,
        (reply) => {
          if (proc.connected) proc.send(reply);
        },
        { op: DESKTOP_RUNNER_IPC_DEVTOOLS_OP, result: DESKTOP_RUNNER_IPC_DEVTOOLS_RESULT },
      )
    ) {
      return;
    }
    desktopRunner.handleServerMessage(msg);
  });

  proc.stdout?.on('data', (data) => {
    const text = data.toString();
    console.log('[server]', text.trimEnd());
    writeServerLog(text);
  });

  proc.stderr?.on('data', (data) => {
    const text = data.toString();
    console.error('[server:err]', text.trimEnd());
    writeServerLog(text);
  });

  watchServerProcess(proc, {
    onReady: (port) => {
      const wasRestart = serverSupervisor.state() === 'restarting';
      serverSupervisor.markReady(port);
      sendPreviewExclusions();
      firstBoot?.resolve();
      firstBoot = null;
      if (wasRestart) onServerRestarted();
    },
    onError: (err) => {
      console.error('[server] Process error:', err);
      writeServerLog(
        `----- ${new Date().toISOString()} server process error: ${err.message} -----\n`,
      );
    },
    onGone: (how) => serverGone(proc, how),
  });
}

/** Shared path for an exited server and a spawn that never produced one. */
function serverGone(proc: ChildProcess | null, how: string) {
  console.log('[server]', how);
  writeServerLog(`----- ${new Date().toISOString()} server ${how} -----\n`);
  if (proc && serverProcess === proc) serverProcess = null;
  if (firstBoot) {
    firstBoot.reject(new Error(`Server ${how}`));
    firstBoot = null;
  }
  const decision = serverSupervisor.handleExit();
  if (decision.action === 'restart') {
    writeServerLog(
      `----- restarting in ${decision.delayMs / 1000}s (attempt ${decision.attempt}) -----\n`,
    );
    if (decision.attempt === 1) {
      showNotification({
        title: 'Agent Hub local server stopped',
        body: `It ${how}. Restarting it now.`,
        type: 'warning',
        mainWindow,
      });
    }
  } else if (decision.action === 'give-up') {
    writeServerLog(`----- giving up after ${decision.attempts} quick restarts -----\n`);
    showNotification({
      title: 'Agent Hub local server keeps stopping',
      body: 'Local sessions are unavailable. Quit and reopen Agent Hub; server.log has the details.',
      type: 'error',
      mainWindow,
    });
  }
}

/** A restarted server needs the runner state again, and a local-mode window needs a reload. */
function onServerRestarted() {
  desktopRunner.sync();
  void desktopRunner.refreshFolders();
  if (mainWindow && !mainWindow.isDestroyed() && !isDev && !isRemoteMode()) {
    mainWindow.loadURL(`http://localhost:${localServerPort()}`);
  }
}

/** Message for local-server callers while the server is down, or null when it is up. */
function localServerUnavailable(): string | null {
  switch (serverSupervisor.state()) {
    case 'restarting':
    case 'starting':
      return 'The local Agent Hub server is restarting. Try again in a few seconds.';
    case 'failed':
      return 'The local Agent Hub server keeps stopping. Quit and reopen Agent Hub.';
    default:
      return null;
  }
}

// Window

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    title: 'Agent Hub',
    backgroundColor: colors.canvas,
    ...mainWindowFrame(process.platform),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const port = localServerPort();
  const connConfig = readConnectionConfig();

  // Clear the renderer's HTTP cache before the first load so a packaged
  // rebuild-and-relaunch actually fetches the new index.html / asset bundle
  // instead of serving a stale cached copy from a previous install. We only
  // clear the HTTP cache — cookies and localStorage are preserved so the
  // user's connection/org settings survive the restart.
  const loadAppUrl = () => {
    if (!mainWindow) return;
    if (isDev) {
      // In dev, always load the Vite dev server — it proxies /api to the
      // local server, and the React app handles remote org connections itself.
      mainWindow.loadURL('http://localhost:3050');
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    } else if (connConfig.mode === 'remote' && connConfig.remoteUrl) {
      // Remote mode — load the remote server's UI directly
      mainWindow.loadURL(connConfig.remoteUrl.replace(/\/+$/, ''));
      console.log('[electron] Loading remote URL:', connConfig.remoteUrl);
    } else {
      // In production, the Express server serves the built client
      mainWindow.loadURL(`http://localhost:${port}`);
    }
  };

  session.defaultSession
    .clearCache()
    .catch((err) => console.warn('[electron] clearCache failed:', err?.message || err))
    .finally(loadAppUrl);

  // Open external links in the default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) shell.openExternal(url);
    return { action: 'deny' };
  });

  // Intercept navigation — markdown links use <a href> which triggers
  // will-navigate rather than window.open. Allow localhost and any
  // configured remote server origin; open everything else externally.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowedOrigins = [
      `http://localhost:${port}`,
      isDev ? 'http://localhost:3050' : null,
    ].filter((origin): origin is string => Boolean(origin));

    // Allow the currently configured remote server
    const config = readConnectionConfig();
    if (config.mode === 'remote' && config.remoteUrl) {
      allowedOrigins.push(config.remoteUrl.replace(/\/+$/, ''));
    }

    // Also allow any known remote org servers
    for (const org of serverConnections.readServers()) {
      if (org.remote_url) {
        allowedOrigins.push(org.remote_url.replace(/\/+$/, ''));
      }
    }

    const isAllowed = allowedOrigins.some((origin) => url.startsWith(origin));
    if (!isAllowed) {
      event.preventDefault();
      shell.openExternal(url);
      // Safety net: navigate back to the app root if the window is stuck
      // on a non-app page (e.g. the GitHub App register page's form POST
      // to github.com). Only reload when necessary to avoid disrupting
      // the user's current state (scroll position, in-flight work, etc.).
      const appUrl = isDev ? 'http://localhost:3050' : `http://localhost:${port}`;
      if (mainWindow && !mainWindow.webContents.getURL().startsWith(appUrl)) {
        mainWindow.loadURL(appUrl);
      }
    }
  });

  // The Code view lives in this window: it follows the window's size, the
  // page's zoom and the page itself, and closing asks about unsaved files.
  const win = mainWindow;
  const refreshCodeView = () => codeViewHost.refreshBounds();
  win.on('resize', refreshCodeView);
  // The zoom applies after the event; place the workbench once it has.
  win.webContents.on('zoom-changed', () => setImmediate(refreshCodeView));
  win.webContents.on('did-navigate', () => {
    codeViewOpenReady = false;
    codeFiles.dispose();
    codeViewHost.pageNavigated();
  });
  win.webContents.on('before-input-event', (event, input) => {
    const hosted = codeViewHost.activeSession();
    // A popup owns its keystrokes, even though its workbench remains loaded.
    // Ignore menu accelerators only during popups; Quit and other app keys
    // keep working in chat. Routed keys prevent their own menu accelerator.
    win.webContents.setIgnoreMenuShortcuts(codeViewHost.shortcutsBlocked());
    if (codeViewHost.shortcutsBlocked()) return;
    const view = matchSessionView(input, process.platform);
    if (view) {
      event.preventDefault();
      showSessionView(view);
    } else if (hosted) {
      if (
        !codeModeSessions.readySessions().includes(hosted) &&
        routeCodeViewKey(input, {
          platform: process.platform,
          pane: 'panel',
          active: true,
          blocked: false,
          editorConnected: false,
        }).action === 'consume'
      )
        event.preventDefault();
      else codeViewHost.pageKey(event, input);
    }
  });
  win.on('focus', () => codeViewHost.pageFocused());
  win.on(
    'close',
    createMainWindowCloseGuard({
      needed: () => codeViewHost.closeNeeded(),
      confirm: () => codeViewHost.confirmMainClose(),
      close: () => {
        if (!win.isDestroyed()) win.close();
      },
    }),
  );

  mainWindow.on('closed', () => {
    mainWindow = null;
    codeFiles.dispose();
    codeViewHost.mainWindowClosed();
  });
}

// Display scale changes move the workbench's views in window coordinates.
app.whenReady().then(() => {
  screen.on('display-metrics-changed', () => codeViewHost.refreshBounds());
});

// IPC handlers

// Connection config IPC — file-backed persistence for remote mode
ipcMain.on('get-connection-config', (event) => {
  event.returnValue = readConnectionConfig();
});

ipcMain.on('save-connection-config', (event, config) => {
  writeConnectionConfig(config);
  event.returnValue = true;
});

// JWT auth token — mirrored from the React app so the webRequest
// interceptor can inject `Authorization: Bearer` on the very first HTML
// load. Passing `null` clears the token (logout).
ipcMain.on('save-auth-token', (event, record) => {
  writeAuthToken(authRecordFromIpc(event, record));
  event.returnValue = true;
});

ipcMain.on('get-auth-token', (event) => {
  event.returnValue = readAuthToken();
});

// Navigate the window to the correct URL based on current connection config.
// Called after an org switch so Electron loads the right server.
// Clears HTTP cache first to avoid serving stale JS bundles from the previous server.
ipcMain.on('navigate-to-org', async () => {
  if (!mainWindow) return;

  // Clear HTTP cache so the new server's assets are fetched fresh
  try {
    await session.defaultSession.clearCache();
  } catch {}

  const config = readConnectionConfig();
  const port = localServerPort();
  if (isDev) {
    mainWindow.loadURL('http://localhost:3050');
  } else if (config.mode === 'remote' && config.remoteUrl) {
    mainWindow.loadURL(config.remoteUrl.replace(/\/+$/, ''));
  } else {
    mainWindow.loadURL(`http://localhost:${port}`);
  }
});

// Remote orgs — file-backed storage that survives origin changes.
// localStorage is origin-scoped, so when Electron navigates from Server A to
// Server B, the remote org bookmarks stored in Server A's localStorage vanish.
// File-backed storage solves this.
ipcMain.on('get-remote-orgs', (event) => {
  event.returnValue = serverConnections.readServers();
});

ipcMain.on('save-remote-orgs', (event, orgs) => {
  serverConnections.saveServers(orgs);
  event.returnValue = true;
});

// Keep the legacy IPC channel names for existing renderer clients.
ipcMain.on('get-active-org-id', (event) => {
  event.returnValue = serverConnections.readActiveId();
});

ipcMain.on('save-active-org-id', (event, orgId) => {
  serverConnections.saveActiveId(orgId);
  event.returnValue = true;
});

// File > Open Recent: folders the local UI opened with Open Folder.
const recentFolders = createRecentFolders({
  filePath: path.join(USER_DATA, 'recent-folders.json'),
  log: (message) => console.log(message),
});

// First-run setup (local UI only): the import row asks once, sharing the
// shown-once flag with the first Code view's offer.
ipcMain.handle(DESKTOP_SETUP_CHANNELS.importOffer, async (event): Promise<boolean> => {
  if (!senderIsLocalUi(event)) return false;
  return editorImportWindows.claimForSetup();
});
ipcMain.handle(DESKTOP_SETUP_CHANNELS.openImport, (event): boolean => {
  if (!senderIsLocalUi(event)) return false;
  editorImportWindows.open('first-launch', BrowserWindow.fromWebContents(event.sender));
  return true;
});

ipcMain.handle(RECENT_FOLDERS_ADD_CHANNEL, (event, folder): boolean => {
  try {
    if (!senderIsLocalUi(event)) return false;
    const added = recentFolders.add(folder);
    if (added) buildMenu();
    return added;
  } catch {
    return false;
  }
});

/** Hand a File > Open Recent pick to the main page, which reopens the folder's last session. */
function openRecentFolder(folder: string): void {
  let present = false;
  try {
    present = statSync(folder).isDirectory();
  } catch {
    present = false;
  }
  if (!present) {
    recentFolders.remove(folder);
    buildMenu();
    void dialog.showMessageBox({
      type: 'warning',
      message: 'Folder not found',
      detail: `${folder} is no longer on this computer, so it was removed from Open Recent.`,
    });
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    mainWindow?.webContents.once('did-finish-load', () => {
      mainWindow?.webContents.send(OPEN_RECENT_FOLDER_CHANNEL, folder);
    });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send(OPEN_RECENT_FOLDER_CHANNEL, folder);
}

// Import existing project on a Hub page, "This Computer": the folder is a
// project of the local server, so the window switches to it and the local
// UI reopens the import wizard with the folder filled in.
const localFolderOpener = createLocalFolderOpener({
  localUiUrl: () => (isDev ? 'http://localhost:3050' : `http://localhost:${localServerPort()}`),
  switchToLocal: async () => {
    const config = readConnectionConfig();
    if (config.mode === 'remote' && config.remoteUrl) {
      serverConnections.saveServers(
        keepHubListed(
          serverConnections.readServers() as SavedServer[],
          { remoteUrl: config.remoteUrl, apiKey: config.apiKey },
          () => randomUUID().slice(0, 8),
        ),
      );
    }
    // The active server is the Hub; with none set the UI picks a local one.
    const activeId = serverConnections.readActiveId();
    if (activeId && serverConnections.readServers().some((s) => s.id === activeId)) {
      serverConnections.saveActiveId('');
    }
    writeConnectionConfig({ mode: 'local', remoteUrl: '', apiKey: '' });
    try {
      await session.defaultSession.clearCache();
    } catch {}
  },
  pickFolder: async () => {
    const parent = BrowserWindow.getFocusedWindow() ?? mainWindow;
    const opts = {
      properties: ['openDirectory' as const],
      title: 'Select Project Folder',
    };
    const result = parent
      ? await dialog.showOpenDialog(parent, opts)
      : await dialog.showOpenDialog(opts);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  },
  localServerUnavailable: () => localServerUnavailable(),
});

ipcMain.handle(OPEN_LOCAL_FOLDER_CHANNEL, (event) => {
  const allowed = isAllowedBridgeOrigin(event.senderFrame?.origin, {
    remoteBases: configuredRemoteBases(),
    localOrigins: localUiOrigins(),
  });
  if (!allowed) return { ok: false, error: 'Not allowed from this page.' };
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return { ok: false, error: 'The Agent Hub window is closed.' };
  return localFolderOpener.pickAndOpen({
    id: event.sender.id,
    isDestroyed: () => win.isDestroyed(),
    loadURL: (url) => win.loadURL(url),
  });
});

ipcMain.handle(TAKE_PENDING_LOCAL_FOLDER_CHANNEL, (event): string | null =>
  senderIsLocalUi(event) ? localFolderOpener.takePending(event.sender.id) : null,
);

// Native directory picker — called from the OpenProjectWizard
ipcMain.handle('select-directory', async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: 'Select Project Folder',
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// Bug report screenshot — captures the current window via Electron's
// native webContents.capturePage(), which is higher fidelity than
// html2canvas (handles cross-origin iframes, CSS filters, etc.).
// Returns a PNG data URL, or null on failure / no window.
ipcMain.handle('bug-report:capture-page', async () => {
  try {
    const win = BrowserWindow.getFocusedWindow() || mainWindow || BrowserWindow.getAllWindows()[0];
    if (!win) return null;
    const image = await win.webContents.capturePage();
    return image.toDataURL();
  } catch (err) {
    console.error('[bug-report:capture-page] Failed:', err);
    return null;
  }
});

// Design PDF export — save via native dialog (renderer renders with jsPDF).
// Content-agnostic: receives PDF bytes + a filename, so it serves both the
// standalone Design Studio and in-session Design-mode exports.
ipcMain.handle('design-pdf:save', async (event, { defaultFilename, data }) => {
  const win =
    BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow() || mainWindow;
  if (!win) return { error: 'No browser window' };
  return saveDesignPdfWithDialog({
    showSaveDialog: (w, opts) => dialog.showSaveDialog(w as BrowserWindow, opts),
    mainWindow: win,
    defaultFilename: typeof defaultFilename === 'string' ? defaultFilename : 'design.pdf',
    data,
  });
});

// Preview Pane — Detached Window
//
// Renderer can ask the main process to open the session preview URL in
// a dedicated, sandboxed BrowserWindow so the running app can sit on a
// second monitor while the user keeps chatting in the main window.
//
// Lifecycle:
//   - Validate that `url` parses to http/https. Reject anything else
//     (file://, javascript:, etc.) so a compromised renderer can't use
//     this channel to read local files.
//   - One window per sessionId. Re-invocation focuses the existing
//     window and navigates it to the new URL — handy when the preview
//     port rotates after a rebuild.
//   - When the window closes (manually or programmatically), the entry
//     is removed from the registry. The renderer's poll-loop notices
//     and reattaches the inline iframe.
//
// Security:
//   - `sandbox: true` + `contextIsolation: true` + `nodeIntegration:
//     false` is the strictest preset Electron offers; the popped-out
//     view runs with no Node integration whatsoever.
//   - No preload is attached, so `window.electronAPI` is undefined in
//     the popped window — the preview should never need IPC.
//   - `setWindowOpenHandler` on the pop-out window's `webContents` (see
//     below) routes any child window.open / target=_blank to
//     `shell.openExternal`, preventing the preview from spawning further
//     Electron windows. The main window has the same handler (~line 315).

/** sessionId → BrowserWindow */
const previewPopOutWindows = new Map();

ipcMain.handle('preview:pop-out', async (event, payload) => {
  const sessionId =
    payload && typeof payload === 'object' && typeof payload.sessionId === 'string'
      ? payload.sessionId.trim()
      : '';
  const rawUrl =
    payload && typeof payload === 'object' && typeof payload.url === 'string'
      ? payload.url.trim()
      : '';
  if (!sessionId || !rawUrl) {
    return { ok: false, error: 'sessionId and url are required' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'invalid url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'unsupported protocol' };
  }

  // Reuse existing window for this session.
  const existing = previewPopOutWindows.get(sessionId);
  if (existing && !existing.isDestroyed()) {
    try {
      existing.loadURL(parsed.href);
      existing.focus();
      return { ok: true };
    } catch (err) {
      console.warn(
        '[preview:pop-out] failed to reuse window, recreating:',
        err instanceof Error ? err.message : err,
      );
      previewPopOutWindows.delete(sessionId);
    }
  }

  const parent = BrowserWindow.fromWebContents(event.sender) || mainWindow || null;
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    parent: parent || undefined,
    title: `Preview — ${sessionId.slice(0, 8)}`,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      // No preload — the popped view is a plain web page, no IPC bridge.
    },
  });
  // Block any window.open / target=_blank inside the previewed app from
  // spawning further child windows (open externally in the OS browser
  // instead, which is the standard Electron pattern).
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        shell.openExternal(u.href).catch(() => {});
      }
    } catch {
      /* ignore */
    }
    return { action: 'deny' };
  });
  win.on('closed', () => {
    previewPopOutWindows.delete(sessionId);
  });

  previewPopOutWindows.set(sessionId, win);
  try {
    await win.loadURL(parsed.href);
    return { ok: true };
  } catch (err) {
    previewPopOutWindows.delete(sessionId);
    try {
      win.close();
    } catch {
      /* ignore */
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'load failed',
    };
  }
});

// Local sessions started from the remote Hub UI
//
// The remote Hub page asks this machine to run a session of one of its
// projects: main makes sure a folder is linked and answers with the runner's
// machine id. Only pages served by a configured remote Hub may ask; the local
// UI itself may not. See local-session-bridge.ts for the flow.

function localUiOrigins(): string[] {
  const port = localServerPort();
  return [
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    'http://localhost:3050',
    'http://127.0.0.1:3050',
  ];
}

function isLocalUiHub(hubUrl: string): boolean {
  const origin = urlOrigin(hubUrl);
  return !!origin && localUiOrigins().some((o) => urlOrigin(o) === origin);
}

/** The app's own local UI (not a Code mode panel): it opens Code mode for local-server sessions. */
function senderIsLocalUi(event: {
  sender: { id: number };
  senderFrame?: { origin?: string } | null;
}): boolean {
  return isCodeModeLocalUiSender({
    senderOrigin: event.senderFrame?.origin,
    isPanel: false,
    localOrigins: localUiOrigins(),
  });
}

function configuredRemoteBases(): string[] {
  const bases: string[] = [];
  const config = readConnectionConfig();
  if (config.mode === 'remote' && config.remoteUrl) bases.push(config.remoteUrl);
  for (const org of serverConnections.readServers()) {
    if (typeof org.remote_url === 'string' && org.remote_url) bases.push(org.remote_url);
  }
  for (const hub of remoteHubService.list()) bases.push(hub.url);
  return bases;
}

let localSessionInFlight = false;
let codeViewOpenReady = false;
const chatLayoutMigration = createChatLayoutMigration(USER_DATA);
ipcMain.on('code-view:legacy-chat-width', (event) => {
  event.returnValue = senderMayUseCodeView(event) ? chatLayoutMigration.width() : null;
});
ipcMain.on('code-view:chat-layout-migrated', (event) => {
  if (!senderMayUseCodeView(event)) return;
  try {
    chatLayoutMigration.complete();
  } catch (err) {
    console.warn('[code-view] Legacy layout cleanup failed:', err);
  }
});
ipcMain.on(CODE_VIEW_OPEN_READY, (event, ready: unknown) => {
  if (senderMayUseCodeView(event)) codeViewOpenReady = ready === true;
});

/** Select first; the page owns show, progress, failure-to-Chat and Retry. */
function routeOpenToCodeView(target: {
  hubUrl: string;
  projectId: string;
  sessionId: string;
}): boolean {
  const win = liveMainWindow();
  return routeCodeViewOpen(
    target,
    codeViewOpenReady,
    win
      ? {
          url: win.webContents.getURL(),
          focus: () => {
            if (win.isMinimized()) win.restore();
            win.show();
            win.focus();
          },
          send: (channel, payload) => win.webContents.send(channel, payload),
        }
      : null,
  );
}

// Code mode: a Hub page asks to open the editor for one of its desktop-run
// sessions (same origin gate as starting a local session; the local server
// refuses sessions this machine does not run), or the local UI asks for a
// session of the bundled server (refused without a worktree on disk).
ipcMain.handle(CODE_MODE_OPEN_CHANNEL, async (event, payload): Promise<CodeModeOpenResult> => {
  if (!codeModeHere.supported) return { ok: false, error: codeModeHere.reason };
  try {
    const parsed = authorizeCodeModeOpen(event.senderFrame?.origin, payload, {
      remoteBases: configuredRemoteBases(),
      localOrigins: localUiOrigins(),
    });
    if (!parsed.ok) return { ok: false, error: parsed.error };
    return codeViewOpenResult(routeOpenToCodeView(parsed.value));
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

/** The Code view gate: the main window's own page, where it may open Code mode. */
function senderMayUseCodeView(event: {
  sender: { id: number };
  senderFrame?: { origin?: string } | null;
}): boolean {
  const win = liveMainWindow();
  return codeViewSenderAllowed({
    supported: codeModeHere.supported,
    isMainWindowPage: !!win && event.sender.id === win.webContents.id,
    isPanel: false,
    mayOpenCodeMode: senderMayUseBridge(event) || senderIsLocalUi(event),
  });
}

ipcMain.on(CODE_VIEW_ALLOWED_CHANNEL, (event) => {
  try {
    event.returnValue = senderMayUseCodeView(event);
  } catch {
    event.returnValue = false;
  }
});

// The page names a session by ids, as for openCodeMode: a configured remote
// Hub its own desktop-run session, the local UI a session of the bundled server.
function authorizeCodeView(event: { senderFrame?: { origin?: string } | null }, payload: unknown) {
  return authorizeCodeModeOpen(event.senderFrame?.origin, payload, {
    remoteBases: configuredRemoteBases(),
    localOrigins: localUiOrigins(),
  });
}

ipcMain.handle(CODE_VIEW_SHOW_CHANNEL, async (event, payload): Promise<CodeModeOpenResult> => {
  try {
    if (!senderMayUseCodeView(event))
      return { ok: false, error: 'The Code view is not available here.' };
    const parsed = authorizeCodeView(event, payload);
    if (!parsed.ok) return parsed;
    const { hubUrl, projectId, sessionId, hub } = parsed.value;
    const result = await codeViewHost.show({ hubUrl, projectId, sessionId, hub });
    const win = liveMainWindow();
    if (result.ok && win) void editorImportWindows.offerOnce(win);
    return result;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.on(CODE_VIEW_RECT_CHANNEL, (event, raw: unknown) => {
  if (!senderMayUseCodeView(event)) return;
  const parsed = parseCodeViewRect(raw);
  if (parsed.ok) codeViewHost.setRect(parsed.rect);
});

ipcMain.on('code-view:shortcuts-blocked', (event, blocked) => {
  if (senderMayUseCodeView(event) && typeof blocked === 'boolean')
    codeViewHost.setShortcutsBlocked(blocked);
});

ipcMain.on(CODE_VIEW_PAGE_FOCUS_CHANNEL, (event) => {
  if (senderMayUseCodeView(event)) codeViewHost.confirmPageFocus();
});

ipcMain.handle(CODE_VIEW_OVERLAY_CHANNEL, (event, hidden: unknown) => {
  if (!senderMayUseCodeView(event) || typeof hidden !== 'boolean') return;
  codeViewHost.setOverlayHidden(hidden);
});

ipcMain.handle(CODE_VIEW_CLOSE_CHANNEL, async (event, payload): Promise<CodeModeOpenResult> => {
  try {
    if (!senderMayUseCodeView(event))
      return { ok: false, error: 'The Code view is not available here.' };
    const parsed = authorizeCodeView(event, payload);
    if (!parsed.ok) return parsed;
    return (await codeViewHost.close(parsed.value))
      ? { ok: true }
      : { ok: false, error: 'The session has unsaved files and was kept open.' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

// The page's chat to the editor beside it. Only a session loaded in this
// window's Code view; main resolves the path inside its worktree.
ipcMain.handle(CODE_VIEW_OPEN_FILE_CHANNEL, async (event, payload): Promise<CodeModeOpenResult> => {
  try {
    if (!senderMayUseCodeView(event))
      return { ok: false, error: 'The Code view is not available here.' };
    const parsed = authorizeCodeView(event, payload);
    if (!parsed.ok) return parsed;
    const file = parseFileOpenRequest(payload);
    if (!file.ok) return file;
    const { sessionId } = parsed.value;
    if (!isLoadedCodeViewSession(codeViewHost.state().loaded, parsed.value)) {
      return { ok: false, error: 'The editor for this session is not open.' };
    }
    return await codeModeSessions.openFile(sessionId, file.value);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

/** A session this page may ask the editor about: its own Hub's, loaded in the Code view. */
function loadedCodeViewSessionId(
  event: { sender: { id: number }; senderFrame?: { origin?: string } | null },
  payload: unknown,
): { ok: true; sessionId: string } | { ok: false; error: string } {
  if (!senderMayUseCodeView(event))
    return { ok: false, error: 'The Code view is not available here.' };
  const parsed = authorizeCodeView(event, payload);
  if (!parsed.ok) return parsed;
  if (!isLoadedCodeViewSession(codeViewHost.state().loaded, parsed.value)) {
    return { ok: false, error: 'The editor for this session is not open.' };
  }
  return { ok: true, sessionId: parsed.value.sessionId };
}

ipcMain.handle('code-view:automation', (event, payload) => {
  if (!senderMayUseCodeView(event)) return { ok: false, error: 'Not available here.' };
  const parsed = authorizeCodeView(event, payload);
  if (!parsed.ok) return parsed;
  return codeViewAutomation(
    parsed.value,
    payload.stop === true,
    desktopRunner.automatedTurns(),
    (hubUrl, turnId) => desktopRunner.stopAutomatedTurn(hubUrl, turnId),
  );
});

ipcMain.handle('code-view:files', async (event, payload) => {
  try {
    const allowed = loadedCodeViewSessionId(event, payload);
    if (!allowed.ok) return allowed;
    const parsed = authorizeCodeView(event, payload);
    if (!parsed.ok) return parsed;
    return await codeFiles.request(parsed.value, payload);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

// The composer's `@` picker for a session loaded in the Code view, answered by
// the same editor search as the panel. Paths stay worktree-relative.
ipcMain.handle(
  CODE_VIEW_SEARCH_REFS_CHANNEL,
  async (event, payload): Promise<RefSearchResult | { error: string }> => {
    try {
      const session = loadedCodeViewSessionId(event, payload);
      if (!session.ok) return { error: session.error };
      const request = parseRefSearchRequest(payload);
      if (!request.ok) return { error: request.error };
      return await codeModeRefSearch.search(session.sessionId, request.value);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
);

ipcMain.handle(
  CODE_VIEW_ACTIVE_REF_CHANNEL,
  async (event, payload): Promise<RefSearchResult | { error: string }> => {
    try {
      const session = loadedCodeViewSessionId(event, payload);
      if (!session.ok) return { error: session.error };
      return await codeModeRefSearch.active(session.sessionId);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  },
);

ipcMain.handle(CODE_VIEW_STATE_CHANNEL, (event): CodeViewState | null =>
  senderMayUseCodeView(event) ? codeViewHost.state() : null,
);

ipcMain.handle(
  CODE_VIEW_SNAPSHOT_CHANNEL,
  async (event): Promise<CodeViewSnapshotPart[]> =>
    senderMayUseCodeView(event) ? codeViewHost.snapshot() : [],
);

/**
 * The bridge gate for one IPC sender. A Code mode panel shares the main
 * window's preload, but passes only on its own session's Hub origin.
 */
function senderMayUseBridge(event: {
  sender: { id: number };
  senderFrame?: { origin?: string } | null;
}): boolean {
  return isAllowedBridgeOrigin(event.senderFrame?.origin, {
    remoteBases: configuredRemoteBases(),
    localOrigins: localUiOrigins(),
  });
}

ipcMain.handle(CODE_MODE_FOCUS_LAST_CHANNEL, (event): boolean => {
  return senderMayUseBridge(event) || senderIsLocalUi(event) ? codeModeSessions.focusLast() : false;
});

// False when the editor cannot run on this platform; the preload then leaves
// Code mode out of every page.
ipcMain.on(CODE_MODE_SUPPORTED_CHANNEL, (event) => {
  event.returnValue = codeModeHere.supported;
});

// The preload exposes Code mode for local-server sessions only when this
// answers true. The open handler checks every call again.
ipcMain.on(CODE_MODE_LOCAL_UI_CHANNEL, (event) => {
  try {
    event.returnValue = senderIsLocalUi(event);
  } catch {
    event.returnValue = false;
  }
});

// Settings > AI providers: bring-your-own-key for the editor's AI features.
// Keys stay in main; only the local UI may manage them.
registerAiProviderIpc({
  ipcMain,
  isAllowedSender: senderIsLocalUi,
  store: aiProviderStore,
  gateway: aiProviderGateway,
  usage: aiUsageStore,
});

// The preload exposes prepareLocalSession only when this answers true for the
// page it runs in. The handler below still checks every call.
ipcMain.on(LOCAL_SESSION_ALLOWED_CHANNEL, (event) => {
  try {
    event.returnValue = senderMayUseBridge(event);
  } catch {
    event.returnValue = false;
  }
});

// Configured Hub pages and the trusted local UI can identify this machine's
// sessions. The local UI also uses it for a linked project's Local section.
ipcMain.on(LOCAL_MACHINE_ID_CHANNEL, (event) => {
  try {
    event.returnValue =
      senderMayUseBridge(event) || senderIsLocalUi(event)
        ? desktopRunnerSettings.machineId()
        : null;
  } catch {
    event.returnValue = null;
  }
});

/** Clone a remote Hub project's repo into `<parent>/<project id>`, with the dock progress bar. */
async function cloneRemoteProjectRepo(
  win: BrowserWindow | null | undefined,
  args: {
    hubUrl: string;
    projectId: string;
    projectName: string;
    repo: RepoSource;
    parent: string;
    onProgress?: (line: string) => void;
  },
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const gitEnv = { ...process.env, PATH: mergeElectronServerPath(process.env.PATH) };
  win?.setProgressBar(2);
  try {
    return await cloneProjectRepo(
      {
        env: gitEnv,
        getKey: (url) => remoteHubService.getKey({ url }).key,
        preferredTransport: () =>
          new Promise((resolve) => {
            execFile(
              'gh',
              ['config', 'get', 'git_protocol', '-h', 'github.com'],
              { env: gitEnv, timeout: 5_000, windowsHide: true },
              (err, stdout) => resolve(err ? null : parseGhGitProtocol(String(stdout))),
            );
          }),
        spawnGit: (gitArgs, opts) =>
          spawn('git', gitArgs, {
            cwd: opts.cwd,
            env: opts.env,
            stdio: ['ignore', 'ignore', 'pipe'],
            windowsHide: true,
          }),
      },
      args,
    );
  } finally {
    if (win && !win.isDestroyed()) win.setProgressBar(-1);
  }
}

let addProjectCloneInFlight = false;

// Add project, From a Hub, "Clone into a folder": only the app's own local UI.
ipcMain.handle(
  CLONE_HUB_PROJECT_CHANNEL,
  async (event, payload): Promise<CloneHubProjectResult> => {
    if (!senderIsLocalUi(event)) return { ok: false, error: 'Not allowed from this page.' };
    const unavailable = localServerUnavailable();
    if (unavailable) return { ok: false, error: unavailable };
    if (addProjectCloneInFlight) return { ok: false, error: 'A clone is already running.' };
    addProjectCloneInFlight = true;
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    try {
      return await cloneHubProject(
        {
          hubs: () => remoteHubService.list(),
          repoSource: (hubId, remoteProjectId) =>
            createLocalServerApi(localServerApiBase()).repoSource(hubId, remoteProjectId),
          pickFolder: async (title) => {
            const opts = {
              properties: ['openDirectory' as const, 'createDirectory' as const],
              title,
              message: title,
            };
            const result = win
              ? await dialog.showOpenDialog(win, opts)
              : await dialog.showOpenDialog(opts);
            return result.canceled ? null : (result.filePaths[0] ?? null);
          },
          cloneRepo: (args) => cloneRemoteProjectRepo(win, args),
        },
        payload,
      );
    } catch (err) {
      return { ok: false, error: (err as Error)?.message || 'Clone failed.' };
    } finally {
      addProjectCloneInFlight = false;
    }
  },
);

ipcMain.handle(
  PREPARE_LOCAL_SESSION_CHANNEL,
  async (event, payload): Promise<StartLocalSessionResult> => {
    try {
      const parsed = authorizeStartLocalSession(event.senderFrame?.origin, payload, {
        remoteBases: configuredRemoteBases(),
        localOrigins: localUiOrigins(),
      });
      if (!parsed.ok) return { ok: false, error: parsed.error };
      const unavailable = localServerUnavailable();
      if (unavailable) return { ok: false, error: unavailable };
      if (localSessionInFlight) {
        return { ok: false, error: 'A local session is already being started.' };
      }
      localSessionInFlight = true;
      const parent = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
      const projectId = parsed.value.projectId;
      const progress = (message: string) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send(LOCAL_SESSION_PROGRESS_CHANNEL, { projectId, message });
        }
      };
      try {
        return await prepareLocalSession(
          {
            api: createLocalServerApi(localServerApiBase()),
            hubs: remoteHubService,
            progress,
            runner: {
              machineId: () => desktopRunnerSettings.machineId(),
              machineName: () => os.hostname(),
              isAllowed: (hubUrl) => desktopRunner.status(hubUrl).allowed,
              allow: (hubUrl) => desktopRunner.setAllowed(hubUrl, true),
              refreshFolders: () => desktopRunner.refreshFolders(),
            },
            cloneRepo: (args) => cloneRemoteProjectRepo(parent, args),
            dialogs: {
              chooseFolderSource: async ({ projectName }) => {
                const opts = {
                  type: 'question' as const,
                  buttons: ['Pick existing folder', 'Clone it', 'Cancel'],
                  defaultId: 0,
                  cancelId: 2,
                  message: `Where is ${projectName} on this computer?`,
                  detail:
                    'Local sessions run in a checkout of the project. Pick a folder that ' +
                    'already has it, or clone it into a folder you choose.',
                };
                const result = parent
                  ? await dialog.showMessageBox(parent, opts)
                  : await dialog.showMessageBox(opts);
                return result.response === 0 ? 'pick' : result.response === 1 ? 'clone' : null;
              },
              pickFolder: async (title) => {
                const opts = {
                  properties: ['openDirectory' as const, 'createDirectory' as const],
                  title,
                  message: title,
                };
                const result = parent
                  ? await dialog.showOpenDialog(parent, opts)
                  : await dialog.showOpenDialog(opts);
                return result.canceled ? null : (result.filePaths[0] ?? null);
              },
              confirmAddRemote: async ({ projectName, remoteName, url, folder }) => {
                const opts = {
                  type: 'question' as const,
                  buttons: ['Add remote', 'Cancel'],
                  defaultId: 0,
                  cancelId: 1,
                  message: `Add a git remote for ${projectName}?`,
                  detail:
                    `No git remote in ${folder} points at ${projectName} on the Hub. ` +
                    `Agent Hub will add a remote named "${remoteName}" for ${url}, so ` +
                    'Finalize can push this folder there. No other git settings change, ' +
                    'and your API key is never written to the git config.',
                };
                const result = parent
                  ? await dialog.showMessageBox(parent, opts)
                  : await dialog.showMessageBox(opts);
                return result.response === 0;
              },
              confirmAllowLocalSessions: async ({ hubHost }) => {
                const opts = {
                  type: 'question' as const,
                  buttons: ['Allow', 'Cancel'],
                  defaultId: 0,
                  cancelId: 1,
                  message: `Allow ${hubHost} to run sessions on this computer?`,
                  detail:
                    'Agent turns and terminals from this Hub will run in the project folders ' +
                    'you link, with your own CLI logins. You can turn this off under ' +
                    'Settings, Remote Hubs.',
                };
                const result = parent
                  ? await dialog.showMessageBox(parent, opts)
                  : await dialog.showMessageBox(opts);
                return result.response === 0;
              },
            },
          },
          parsed.value,
        );
      } finally {
        localSessionInFlight = false;
      }
    } catch (err) {
      return {
        ok: false,
        error: (err as Error)?.message || 'Could not start the local session.',
      };
    }
  },
);

ipcMain.handle(
  LOCAL_SESSION_STATUS_CHANNEL,
  async (event, payload): Promise<LocalSessionStatus> => {
    try {
      const parsed = authorizeLocalSessionStatus(event.senderFrame?.origin, payload, {
        remoteBases: configuredRemoteBases(),
        localOrigins: localUiOrigins(),
      });
      if (!parsed.ok) return { linked: false };
      return await localSessionStatus(
        {
          api: createLocalServerApi(localServerApiBase(), fetch, 5_000),
          hubs: remoteHubService,
        },
        parsed.value,
      );
    } catch {
      return { linked: false };
    }
  },
);

/** Packaged app / electron-builder version (normalized DMG semver). */
ipcMain.handle('get-app-version', () => app.getVersion());

// Architecture the renderer should pick a DMG for. An Intel build running on
// Apple Silicon reports process.arch === 'x64', which would keep the update
// prompt pointing at the Intel DMG (and the user stuck under Rosetta); report
// arm64 in that case. Sync because the preload reads it at bridge-creation time.
ipcMain.on('get-effective-arch', (event) => {
  event.returnValue = resolveEffectiveArch(process.arch, app.runningUnderARM64Translation);
});

ipcMain.on('get-running-under-arm64-translation', (event) => {
  event.returnValue = Boolean(app.runningUnderARM64Translation);
});

/**
 * GET JSON health in the main process so local Electron can compare against a
 * canonical hub (publicUrl) without browser CORS blocking the renderer.
 */
ipcMain.handle('agenthub-fetch-health', async (_event, rawUrl) => {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(url.href, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data.version !== 'string' || !data.version.trim()) return null;
    return {
      version: data.version.trim(),
      gitHash: typeof data.gitHash === 'string' ? data.gitHash : '',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
});

ipcMain.handle('agenthub-probe-installer', (_event, rawUrl) => probeInstallerUrl(rawUrl));

// Test Connection to a remote hub without renderer CORS (see remote-connection-probe.ts).
ipcMain.handle('agenthub-probe-remote', (_event, rawUrl, rawApiKey) =>
  probeRemoteConnection(rawUrl, rawApiKey),
);

// Closing a Code view, or quitting with some open, asks about unsaved
// files first through the same editor check the update restart uses.
function confirmCodeModeClose(sessionIds: () => string[], quitting: boolean): Promise<boolean> {
  return createCodeModeCloseGuard({
    unsavedFiles: async (sessionId, save) => {
      if (!save) return codeModeUnsavedFiles.query(sessionId, false);
      // New files get their Save As dialog in the editor, so show it: a
      // session in the main window comes forward even when the Code view is
      // hidden, one save at a time, until its save is done.
      const saveAll = () => codeModeUnsavedFiles.query(sessionId, true, { untitled: true });
      const hosted = codeViewHost.saveInView(sessionId, saveAll);
      if (hosted) return hosted;
      codeModeSessions.focusEditor(sessionId);
      return saveAll();
    },
    ask: {
      unsaved: async (editors) => {
        const choice = await showUpdateDialog(closeUnsavedDialog(editors, quitting));
        return choice === 0 ? 'save' : choice === 1 ? 'discard' : 'cancel';
      },
      unreachable: async (count) =>
        (await showUpdateDialog(closeUnreachableDialog(count, quitting))) === 0
          ? 'continue'
          : 'cancel',
      saveFailed: async (editors) => {
        await showUpdateDialog(closeSaveFailedDialog(editors));
      },
    },
  })(sessionIds);
}

function showSessionView(view: SessionView): void {
  if (codeViewHost.shortcutsBlocked()) return;
  liveMainWindow()?.webContents.send(SESSION_VIEW_CHANNEL, view);
}

/** Bring back the Hub window (View > Cloud mode). */
function showCloudMode(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** View > Code mode: the Hub page opens its current session, or the last Code view comes forward. */
function showCodeMode(): void {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  routeCodeModeMenu({
    mainPageUrl: win ? win.webContents.getURL() : null,
    isBridgePage: (origin) =>
      isAllowedBridgeOrigin(origin, {
        remoteBases: configuredRemoteBases(),
        localOrigins: localUiOrigins(),
      }) ||
      (!!origin && isLocalUiHub(origin)),
    sendToMainPage: () => win?.webContents.send(CODE_MODE_MENU_CHANNEL),
    focusLast: () => codeModeSessions.focusLast(),
  });
}

/** Keys a Code view passes on because they act on the app (no menu bar carries them there). */
function runAppShortcut(action: CodeModeShellAction): void {
  if (action === 'cloudMode') showCloudMode();
  else if (action === 'codeMode') showCodeMode();
  else if (action === 'quit') app.quit();
}

// Notification IPC handlers

const notifHandlers = createNotificationHandlers(() => mainWindow);

ipcMain.on('show-notification', notifHandlers.handleShowNotification);
ipcMain.on('get-notification-support', notifHandlers.handleGetSupport);

// Auto-update

const APP_UPDATES_CHANGED_CHANNEL = 'app-updates:changed';
// Set once the update restart has stopped code-server; before-quit then lets
// electron-updater's quit through without holding it again.
let installingUpdate = false;

async function showUpdateDialog(d: UpdateDialog): Promise<number> {
  const parent = BrowserWindow.getFocusedWindow() ?? mainWindow;
  const options = { ...d, noLink: true };
  const { response } =
    parent && !parent.isDestroyed()
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
  return response;
}

/** Turns running in the bundled server: the owner's and automated ones. */
async function listRunningTurns(): Promise<RunningTurn[]> {
  if (!serverProcess) return [];
  const res = await fetch(`${localServerApiBase()}/local/running-turns`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { turns?: RunningTurn[] };
  return Array.isArray(body.turns) ? body.turns : [];
}

function macSignature(): Promise<MacSignature> {
  const bundle = macAppBundlePath(app.getPath('exe'));
  if (!bundle) return Promise.resolve('other');
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/codesign',
      ['-dv', '--verbose=2', bundle],
      { timeout: 10_000 },
      (err, stdout, stderr) => resolve(parseCodesignDetails(`${stderr}\n${stdout}`, !err)),
    );
  });
}

const updateRestart = createUpdateRestart({
  prepareLayouts: () => codeViewHost.prepareQuit(),
  editorSessions: () => codeModeSessions.sessions(),
  unsavedFiles: (sessionId, save) => codeModeUnsavedFiles.query(sessionId, save),
  runningTurns: listRunningTurns,
  ask: {
    unsaved: async (editors) =>
      (await showUpdateDialog(unsavedDialog(editors))) === 0 ? 'save' : 'cancel',
    unreachable: async (count) =>
      (await showUpdateDialog(unreachableEditorsDialog(count))) === 0 ? 'restart' : 'cancel',
    saveFailed: async (editors) => {
      await showUpdateDialog(saveFailedDialog(editors));
    },
    turns: async (turns) => {
      const choice = await showUpdateDialog(runningTurnsDialog(turns));
      return choice === 0 ? 'wait' : choice === 1 ? 'now' : 'cancel';
    },
  },
  // On macOS Squirrel stages the update after electron-updater reports the
  // download; the guard waits for that before its checks, so nothing is
  // stopped for an update that cannot install.
  installable: () => appUpdater.waitUntilInstallable(),
  notInstallable: async (message) => {
    await showUpdateDialog(installFailedDialog(message));
  },
  install: async () => {
    // From here on the app is shutting down. Disconnect from Hubs first so no
    // new turn lands on this machine while code-server stops; the Hub holds
    // them and delivers after the app reconnects on relaunch.
    desktopRunner.stopAll();
    // The editors were checked above and are about to stop; the windows the
    // install closes must not ask them again.
    codeModeSessions.skipCloseChecks();
    // The same clean stop the quit path does, done first so the quit that
    // installs is not held back by a before-quit handler.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      codeServerRuntime.stopAll().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 12_000);
      }),
    ]);
    clearTimeout(timer);
    installingUpdate = true;
    console.log('[updater] restarting to install the update');
    appUpdater.install();
  },
  onWaiting: (waiting) => appUpdater.setWaitingForTurns(waiting),
  log: (line) => console.log(line),
});

// The bucket the release was built for, not whatever this launch's environment says.
const packagedFeedUrl = resolvePackagedFeedUrl(process.resourcesPath, UNCONFIGURED_FEED_URL);

const appUpdater = createAppUpdater({
  currentVersion: app.getVersion(),
  feedUrl: packagedFeedUrl ?? '',
  skip: () =>
    resolveUpdateSkip({
      isPackaged: app.isPackaged,
      platform: process.platform,
      env: process.env,
      feedPlatforms: UPDATE_FEED_PLATFORMS,
      feedUrl: packagedFeedUrl,
      macSignature,
      inApplicationsFolder: () => app.isInApplicationsFolder(),
      windowsPublishers: () => readPackagedPublishers(process.resourcesPath),
      linuxPackage: () =>
        resolveLinuxPackage(process.env, () =>
          readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8'),
        ),
    }),
  loadUpdater: async () => {
    const mod = await import('electron-updater');
    const updater = (mod.default ?? mod).autoUpdater;
    // Our own log lines cover checks and failures, one line each.
    updater.logger = null;
    return updater as unknown as UpdaterLike;
  },
  settings: createUpdateSettings(path.join(USER_DATA, 'app-updates.json')),
  prompt: async ({ version, note }) =>
    (await showUpdateDialog(readyDialog(version, note))) === 0 ? 'restart' : 'later',
  restart: async () => {
    await updateRestart.restart();
  },
  native:
    process.platform === 'darwin'
      ? {
          on: (event, listener) =>
            event === 'error'
              ? nativeAutoUpdater.on('error', listener as (error: Error) => void)
              : nativeAutoUpdater.on('update-downloaded', listener as () => void),
        }
      : undefined,
  onState: (state) => {
    // An install that failed after the restart began leaves the app running:
    // let later quits go through the normal guards again.
    if (installingUpdate && state.status === 'error') {
      installingUpdate = false;
      console.log('[updater] install failed; the app keeps running');
    }
    broadcastAppUpdates();
  },
  log: (line) => console.log(line),
});

function appUpdatesSnapshot(): { version: string; automatic: boolean; state: UpdateState } {
  return {
    version: app.getVersion(),
    automatic: appUpdater.automatic(),
    state: appUpdater.state(),
  };
}

function broadcastAppUpdates(): void {
  const snapshot = appUpdatesSnapshot();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(APP_UPDATES_CHANGED_CHANNEL, snapshot);
  }
}

async function checkForUpdatesFromMenu(): Promise<void> {
  const state = await appUpdater.checkNow();
  const d = manualCheckDialog(state, app.getVersion());
  if (d) await showUpdateDialog(d);
}

ipcMain.handle('app-updates:get', () => appUpdatesSnapshot());
ipcMain.handle('app-updates:check', async () => {
  await appUpdater.checkNow();
  return appUpdatesSnapshot();
});
// Changing the setting or restarting the app is for the app's own settings page only.
ipcMain.handle('app-updates:set-automatic', (event, on) => {
  if (!senderIsLocalUi(event) || typeof on !== 'boolean') return appUpdatesSnapshot();
  appUpdater.setAutomatic(on);
  // Every open settings page shows the setting; tell them all.
  broadcastAppUpdates();
  return appUpdatesSnapshot();
});
ipcMain.handle('app-updates:restart', async (event) => {
  if (!senderIsLocalUi(event)) return false;
  return appUpdater.restartNow();
});
ipcMain.handle('app-updates:cancel-wait', (event) => {
  if (!senderIsLocalUi(event)) return false;
  updateRestart.cancelWait();
  return true;
});

const holdQuitForStagedUpdate = createUpdateQuitGuard({
  staged: () => appUpdater.staged(),
  runningTurns: listRunningTurns,
  confirmQuit: async (turns) => (await showUpdateDialog(quitWithTurnsDialog(turns))) === 0,
  quit: () => app.quit(),
});

// App menu

/**
 * macOS menu bar while a Code view has focus: the editor's File, Edit,
 * Selection and View entries (see code-mode-shortcuts.ts), with the app's own
 * items around them.
 */
function codeModeAppMenu(sessionId: string): MenuItemConstructorOptions[] {
  const hosted = codeViewHost.activeSession() === sessionId;
  const editorMenus = codeModeMenuTemplate(
    {
      hosted,
      blocked: () => hosted && codeViewHost.shortcutsBlocked(),
      focusedPane: () => codeModeSessions.focused()?.pane ?? null,
      editorReady: () => codeModeSessions.readySessions().includes(sessionId),
      runCommand: (command) => {
        if (hosted) codeModeSessions.focusEditor(sessionId);
        void codeModeSessions.runCommand(sessionId, command);
      },
      shell: (action) => {
        if (action === 'closeWindow') {
          if (hosted) liveMainWindow()?.close();
          else codeModeSessions.closeWindow(sessionId);
        } else if (action === 'togglePanel') codeModeSessions.togglePanel();
        else if (action === 'toggleBrowser') codeModeSessions.toggleBrowser();
        else if (action === 'switchFocus') codeModeSessions.switchFocus(sessionId);
        else runAppShortcut(action);
      },
      panelEdit: (action) => {
        const wc = webContents.getFocusedWebContents();
        if (!wc) return;
        if (action === 'undo') wc.undo();
        else if (action === 'redo') wc.redo();
        else wc.selectAll();
      },
    },
    {
      File: [
        {
          label: 'Open Folder…',
          click: () => mainWindow?.webContents.send(OPEN_FOLDER_CHANNEL),
        },
        {
          label: 'Open Recent',
          submenu: openRecentItems({
            folders: recentFolders.list(),
            onOpen: openRecentFolder,
            onClear: () => {
              void recentFolders.clear();
              buildMenu();
            },
          }),
        },
        {
          label: 'Import Editor Settings…',
          click: () => editorImportWindows.open('menu', BrowserWindow.getFocusedWindow()),
        },
      ],
      View: hosted
        ? sessionViewMenuItems(showSessionView)
        : [
            { label: 'Cloud mode', accelerator: 'CmdOrCtrl+Shift+1', click: showCloudMode },
            { label: 'Code mode', accelerator: 'CmdOrCtrl+Shift+2', click: showCodeMode },
          ],
    },
  );
  const view = editorMenus.find((m) => m.label === 'View');
  if (view && Array.isArray(view.submenu)) {
    view.submenu.push(
      { type: 'separator' },
      { role: 'toggleDevTools' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      // Cmd+0 stays with the editor (focus the side bar).
      { role: 'resetZoom', accelerator: 'CmdOrCtrl+num0' },
      { role: 'togglefullscreen' },
    );
  }
  return [
    {
      label: 'Agent Hub',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    ...editorMenus,
    { label: 'Automation', submenu: automationMenuTemplate(automationMenuEntries) },
    // No Close here: Cmd+W belongs to the editor (File > Close Editor).
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'front' }] },
    helpMenuTemplate({
      onSetUp: () => void openSettingsView('desktop-setup').catch(() => {}),
      onCheckForUpdates: () => void checkForUpdatesFromMenu(),
    }),
  ];
}

function buildMenu() {
  const hosted = liveMainWindow()?.isFocused() ? codeViewHost.activeSession() : null;
  const focusedCodeMode =
    process.platform === 'darwin'
      ? hosted
        ? { sessionId: hosted }
        : codeModeSessions.focused()
      : null;
  if (focusedCodeMode) {
    Menu.setApplicationMenu(Menu.buildFromTemplate(codeModeAppMenu(focusedCodeMode.sessionId)));
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Agent Hub',
      submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'quit' }],
    },
    fileMenuTemplate(
      () => mainWindow?.webContents.send(OPEN_FOLDER_CHANNEL),
      () => editorImportWindows.open('menu', BrowserWindow.getFocusedWindow()),
      {
        folders: recentFolders.list(),
        onOpen: openRecentFolder,
        onClear: () => {
          void recentFolders.clear();
          buildMenu();
        },
      },
    ),
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        ...mainWindowViewMenuItems({
          showView: showSessionView,
          codeActive: !!codeViewHost.activeSession(),
          platform: process.platform,
          toggleEditorMenu: () => {
            if (codeViewHost.shortcutsBlocked()) return;
            const sessionId = codeViewHost.activeSession();
            if (!sessionId) return;
            codeModeSessions.focusEditor(sessionId);
            void codeModeSessions.runCommand(sessionId, 'workbench.action.toggleMenuBar');
          },
          shell: (action) => {
            if (codeViewHost.shortcutsBlocked()) return;
            const sessionId = codeViewHost.activeSession();
            if (!sessionId) return;
            if (action === 'switchFocus') codeModeSessions.switchFocus(sessionId);
            else if (action === 'togglePanel') codeModeSessions.togglePanel();
            else if (action === 'toggleBrowser') codeModeSessions.toggleBrowser();
          },
        }),

        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Automation',
      submenu: automationMenuTemplate(automationMenuEntries),
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'close' }],
    },
    helpMenuTemplate({
      onSetUp: () => void openSettingsView('desktop-setup').catch(() => {}),
      onCheckForUpdates: () => void checkForUpdatesFromMenu(),
    }),
  ];

  Menu.setApplicationMenu(
    Menu.buildFromTemplate(adaptMenuForPlatform(template, process.platform, 'Agent Hub')),
  );
}

// Lifecycle

app.whenReady().then(async () => {
  buildMenu();
  installRemoteApiKeyInjector();
  installPreviewFrameHeaders();
  installMediaPermissionHandler();

  // Always start the local server — it's lightweight and ensures switching
  // from a remote org to a local org works without an app restart.
  try {
    await startServer();
  } catch (err) {
    console.error(
      'Failed to start server, opening window anyway:',
      err instanceof Error ? err.message : err,
    );
  }

  desktopRunner.sync();
  automationIndicator?.refresh();
  setInterval(() => {
    desktopRunner.sync();
    void desktopRunner.refreshFolders();
  }, DESKTOP_RUNNER_FOLDER_REFRESH_MS).unref();

  createWindow();
  void appUpdater.start();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('second-instance', () => {
  if (!app.isReady()) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

// Every user-facing window: when the last one closes, drop the hidden preview
// windows too, so window-all-closed still fires.
app.on('browser-window-created', (_event, win) => {
  win.on('closed', () => {
    closePreviewWindowsWhenUiGone(
      BrowserWindow.getAllWindows().filter((w) => w !== win && !w.isDestroyed()),
      previewDriver,
    );
  });
});

// macOS: the menu bar follows the focused window (Code mode or the Hub).
app.on('browser-window-focus', () => {
  buildMenu();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Unsaved files in Code mode editors are asked about before anything stops.
const holdQuitForUnsavedEditors = createUnsavedQuitGuard({
  needed: () => codeModeSessions.readySessions().length > 0,
  confirm: () => codeModeSessions.confirmQuit(),
  quit: () => app.quit(),
});

const holdQuitForCodeServers = createCodeServerQuitGuard({
  prepareLayouts: () => codeViewHost.prepareQuit(),
  stopAll: () => codeServerRuntime.stopAll(),
  quit: () => app.quit(),
});

app.on('before-quit', (event) => {
  // Counters are written a moment after each request; keep the last ones.
  aiUsageStore.flush();
  if (!installingUpdate) {
    // A staged update installs on this quit; ask first when turns are running.
    if (!holdQuitForStagedUpdate(event)) return;
    if (!holdQuitForUnsavedEditors(event)) return;
    if (!holdQuitForCodeServers(event)) return;
  }
  appUpdater.dispose();
  desktopRunner.stopAll();
  automationIndicator?.dispose();
  previewScreencaster.stopAll();
  previewDriver.closeAll();
  hubLoginWindows.closeAll();
  serverSupervisor.stop();
  if (serverProcess) {
    serverProcess.kill();
    serverProcess = null;
  }
});
