/** Electron preload bridge (see electron/preload). */
interface ElectronAPI {
  isElectron?: boolean;
  getConnectionConfig?: (...args: any[]) => any;
  saveConnectionConfig?: (...args: any[]) => any;
  saveAuthToken?: (...args: any[]) => any;
  navigateToOrg?: (...args: any[]) => any;
  selectDirectory?: (...args: any[]) => any;
  onDesktopUpdateAvailable?: (...args: any[]) => any;
  checkForDesktopUpdate?: (...args: any[]) => any;
  getDesktopUpdateHealth?: (...args: any[]) => any;
  showNotification?: (...args: any[]) => any;
  probeRemoteConnection?: (
    url: string,
    apiKey: string,
  ) => Promise<import('./utils/connection').RemoteProbeResult>;
  /**
   * Desktop only: make sure a project of the remote Hub this page is served by
   * has a linked folder here, and return this machine's runner id.
   */
  /** This machine's desktop runner id (Hub pages and the local UI only). */
  desktopRunnerMachineId?: string | null;
  prepareLocalSession?: (payload: {
    hubUrl: string;
    projectId: string;
    agentId?: string;
    projectName?: string;
  }) => Promise<
    | { ok: true; machineId: string; machineName: string; folderName: string }
    | { ok: false; error: string; cancelled?: boolean }
  >;
  /** Older desktop apps: open a local session in a window of its own. */
  startLocalSession?: (payload: {
    hubUrl: string;
    projectId: string;
    agentId?: string;
    projectName?: string;
  }) => Promise<
    | { ok: true; sessionId: string; windowReused: boolean }
    | { ok: false; error: string; cancelled?: boolean }
  >;
  /** Desktop only: whether a remote Hub project has a linked folder on this machine. */
  localSessionStatus?: (payload: {
    hubUrl: string;
    projectId: string;
  }) => Promise<{ linked: boolean; folderName?: string }>;
  /** Desktop only: this page is the app's local UI; Code mode opens its local-server sessions. */
  codeModeLocalUi?: boolean;
  /** Desktop only: open (or focus) the Code mode window for a session this machine runs. */
  openCodeMode?: (payload: {
    hubUrl: string;
    projectId: string;
    sessionId: string;
    /** Show the Hub panel on this tab. */
    tab?: 'chat' | 'board' | 'epic' | 'wiki';
    /** Resolve once the editor is up; a start failure closes the window and returns the error. */
    waitForEditor?: boolean;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Desktop Code mode panel only: open files in the editor, take selections from it. */
  codeMode?: import('./utils/fileRef').CodeModePanelApi;
  /** Desktop only: focus the most recent Code mode window; false when none is open. */
  focusCodeMode?: () => Promise<boolean>;
  /** Desktop only: auto-update state and an on-demand check. */
  appUpdates?: import('./utils/appUpdatesBridge').AppUpdatesBridge;
  /** Desktop local UI only: the automatic updates setting and restart to install. */
  appUpdateControls?: import('./utils/appUpdatesBridge').AppUpdateControls;
  /** Desktop local UI only: bring-your-own-key AI provider settings (keys stay in main). */
  aiProviders?: import('./utils/aiProvidersBridge').AiProvidersBridge;
  /** Desktop local UI only: first-run setup's import row. */
  desktopSetup?: {
    /** True once across setup and the first Code mode window: the import may be offered. */
    claimImportOffer(): Promise<boolean>;
    openImport(): Promise<boolean>;
  };
  /** Desktop local UI only: record a folder for File > Open Recent; false when refused. */
  addRecentFolder?: (folder: string) => Promise<boolean>;
  /** Desktop only: a folder was picked under File > Open Recent. Returns an unsubscribe. */
  onOpenRecentFolderRequest?: (callback: (folder: string) => void) => () => void;
  /** Desktop only: View > Code mode was picked. Returns an unsubscribe. */
  onCodeModeRequest?: (callback: () => void) => () => void;
  /** Desktop only: progress while a local session starts (clone output). Returns an unsubscribe. */
  onLocalSessionProgress?: (
    callback: (data: { projectId: string; message: string }) => void,
  ) => () => void;
  [key: string]: any;
}

/** Vitest mock surface on spied/mocked functions. */
interface MockCallRecord {
  calls: unknown[][];
  results: { type: string; value: unknown }[];
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }

  var __TEST__: Record<string, unknown> | undefined;

  interface GlobalThis {
    [key: string]: any;
  }
}

export {};
