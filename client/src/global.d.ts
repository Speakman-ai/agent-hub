/** Electron preload bridge (see electron/preload). */
interface ElectronAPI {
  /** Explicit open routed by main to this capable page's session controller. */
  onOpenCodeViewRequest?: (callback: (target: CodeViewSessionRef) => void) => () => void;
  onSessionViewRequest?: (
    callback: (view: 'chat' | 'code' | 'board' | 'epics' | 'wiki') => void,
  ) => () => void;
  isElectron?: boolean;
  /** Windows native controls share the client title bar in this desktop build. */
  titleBarOverlay?: boolean;
  getConnectionConfig?: (...args: any[]) => any;
  saveConnectionConfig?: (...args: any[]) => any;
  saveAuthToken?: (...args: any[]) => any;
  navigateToOrg?: (...args: any[]) => any;
  selectDirectory?: (...args: any[]) => any;
  /** Desktop only: pick a folder on this computer and import it on the local server. */
  openLocalFolder?: () => Promise<
    { ok: true; path: string } | { ok: false; cancelled?: boolean; error: string }
  >;
  /** Desktop local UI: a folder picked on a Hub page, waiting for the import wizard. */
  takePendingLocalFolder?: () => Promise<string | null>;
  cloneHubProject?: (request: {
    hubId: string;
    remoteProjectId: string;
    projectName: string;
  }) => Promise<{ ok: true; path: string } | { ok: false; cancelled?: boolean; error: string }>;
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
  /** Desktop only: select Code in the main window; older pages use a separate window. */
  openCodeMode?: (payload: {
    hubUrl: string;
    projectId: string;
    sessionId: string;
    /** Show the Hub panel on this tab. */
    tab?: 'chat' | 'board' | 'epic' | 'wiki';
    /** Resolve once the editor is up; a start failure closes the window and returns the error. */
    waitForEditor?: boolean;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * Desktop main window only, where Code mode may open: a session's editor and
   * browser shown inside this window over a rectangle the page reserves.
   * Present means supported.
   */
  codeView?: CodeViewApi;
  /** Compatibility only: older desktops expose this in their session-bound panel page. */
  codeMode?: import('./utils/fileRef').CodeModePanelApi;
  /** Desktop only: focus the most recent Code view; false when none is open. */
  focusCodeMode?: () => Promise<boolean>;
  /** Desktop only: auto-update state and an on-demand check. */
  appUpdates?: import('./utils/appUpdatesBridge').AppUpdatesBridge;
  /** Desktop local UI only: the automatic updates setting and restart to install. */
  appUpdateControls?: import('./utils/appUpdatesBridge').AppUpdateControls;
  /** Desktop local UI only: bring-your-own-key AI provider settings (keys stay in main). */
  aiProviders?: import('./utils/aiProvidersBridge').AiProvidersBridge;
  /** Desktop local UI only: first-run setup's import row. */
  desktopSetup?: {
    /** True once across setup and the first Code view: the import may be offered. */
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

interface CodeViewSessionRef {
  hubUrl: string;
  projectId: string;
  sessionId: string;
}

/** Where a session's editor is: opening, downloading the editor, starting, ready or failed. */
type CodeViewStatus =
  | { state: 'resolving' }
  | { state: 'download'; receivedBytes: number; totalBytes: number }
  | { state: 'verify' }
  | { state: 'extract' }
  | { state: 'starting' }
  | { state: 'ready' }
  | { state: 'error'; message: string };

type CodeViewSessionState = CodeViewSessionRef & { status: CodeViewStatus };

interface CodeViewState {
  /** The session shown (or opening); null when none. */
  shown: CodeViewSessionState | null;
  /** A session is shown and the page set a rectangle, so its workbench is on screen. */
  visible: boolean;
  /** Loaded sessions of this page's Hub, most recently shown first (at most four). */
  loaded: CodeViewSessionState[];
}

interface CodeViewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CodeViewApi {
  /** One-time native panel width migration; older desktop apps omit it. */
  legacyChatWidth?: number | null;
  chatLayoutMigrated?(): void;
  automation?(
    payload: CodeViewSessionRef & { stop?: boolean },
  ): Promise<
    { ok: true; state: { source: string; stopping: boolean } | null } | { ok: false; error: string }
  >;
  files?(
    payload: CodeViewSessionRef & import('../../shared/codeViewFiles').CodeFilesRequest,
  ): Promise<import('../../shared/codeViewFiles').CodeFilesResult>;
  onFilesChanged?(callback: (event: CodeViewSessionRef) => void): () => void;
  onEditorState?(
    callback: (
      event: CodeViewSessionRef & { state: import('../../shared/codeViewFiles').CodeEditorState },
    ) => void,
  ): () => void;
  setShortcutsBlocked?: (blocked: boolean) => void;
  onPaneFocus?: (
    callback: (event: {
      sessionId: string;
      hubUrl?: string;
      projectId?: string;
      pane: 'editor' | 'browser' | 'panel' | null;
    }) => void,
  ) => () => void;
  /** Show a session's workbench, starting its editor or reusing the running one. */
  show(payload: CodeViewSessionRef): Promise<{ ok: true } | { ok: false; error: string }>;
  /** The workbench's rectangle in CSS pixels of the viewport; null hides it and stops nothing. Send on every resize and zoom change. */
  setRect(rect: CodeViewRect | null): void;
  /** Close a session's workbench after the unsaved files check; ok false when the person kept it. */
  close(payload: CodeViewSessionRef): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Open a worktree file in a loaded session's editor. Absent in older desktop apps. */
  openFile?(
    payload: CodeViewSessionRef & import('./utils/fileRef').FileRef & { preview?: boolean },
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Search a loaded session's worktree files and symbols for the composer's `@` picker. Absent in older desktop apps. */
  searchRefs?(
    payload: CodeViewSessionRef & {
      query: string;
      kind?: import('./utils/codeRefs').RefSearchKind;
      limit?: number;
    },
  ): Promise<import('./utils/codeRefs').RefSearchResult | { error: string }>;
  /** A loaded session's active editor file and selection. Absent in older desktop apps. */
  activeEditorRef?(
    payload: CodeViewSessionRef,
  ): Promise<import('./utils/codeRefs').RefSearchResult | { error: string }>;
  getState(): Promise<CodeViewState | null>;
  onState(callback: (state: CodeViewState) => void): () => void;
  /** Still images of the shown workbench in CSS pixels, to draw under a menu while it is hidden. */
  snapshot(): Promise<Array<CodeViewRect & { dataUrl: string; frame?: CodeViewRect }>>;
  /** Swap only after images are painted; resolves after native visibility/focus is restored. */
  setOverlayHidden?(hidden: boolean): Promise<void>;
  /** A page interaction settled without opening an overlay; keep subsequent focus in chat. */
  confirmPageFocus?(): void;
  /** A selection or a prompt from the session's editor for the composer. */
  onInsertIntoComposer(
    callback: (
      event: CodeViewSessionRef & {
        type: 'insertIntoComposer';
        insert: import('./utils/fileRef').ComposerInsertFromEditor;
      },
    ) => void,
  ): () => void;
  /** The editor asked for a tab of the session (opened on a card, epic or log when `target` is set). */
  onFocusPanelTab(
    callback: (
      event: CodeViewSessionRef & {
        type: 'focusPanelTab';
        tab: 'chat' | 'board' | 'epic' | 'wiki';
        target?:
          | { cardId: string }
          | { epicId: string }
          | { log: { runId: string; stepIndex: number; name: string | null } };
      },
    ) => void,
  ): () => void;
  /** The editor's toggle-panel key: show or hide the chat beside the workbench. */
  onToggleChat(callback: (event: CodeViewSessionRef & { type: 'toggleChat' }) => void): () => void;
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
