/**
 * Session lifecycle for hosted Code views. A single registry owns code-server
 * reuse by folder, per-session workspaces, editor bridge tokens, ship/epic
 * followers and unsaved-file guards. Electron views live behind the handle;
 * only code-view-host creates them in the main window.
 */
import type { FlowRunSecrets } from './debug-browser-flows.js';
import { promises as fsp } from 'fs';
import path from 'path';
import {
  CodeServerError,
  type CodeServerInstance,
  type CodeServerProgress,
  type CodeServerRuntime,
} from './code-server-runtime.js';
import type { CodeModeFolderResult, CodeModeHub } from './code-mode-bridge.js';
import { urlOrigin } from './remote-auth-scope.js';
import type {
  EditorBridgeRegistration,
  EditorBridgeTarget,
  EditorPushResult,
} from './code-mode-editor-bridge.js';
import type {
  AgentPrompt,
  ComposerInsert,
  EditorBridgeEventBody,
  EditorPanelTarget,
} from './code-mode-editor-protocol.js';
import { codeModeWorkspaceUrl, type CodeModeWorkspaces } from './code-mode-workspace.js';
import { editorSidebarWorkspaceSettings } from './code-mode-editor-sidebar.js';
import type { CodeModeMedia, MediaOpenRequest } from './code-mode-media.js';
import {
  resolveWorktreePath,
  resolveWorktreeTarget,
  type FileDiffRequest,
  type FileOpenRequest,
  type WorktreePathResult,
} from './code-mode-worktree-path.js';
import type { PanelTab } from '../shared/utils/editorNavigation.js';
import { isEditorCommand, type EditorCommandId } from './code-mode-editor-protocol.js';
import type { CodeModePane } from './code-mode-shortcuts.js';
import type { DebugBrowser } from './debug-browser.js';
import type { CaptureRecorder } from './debug-browser-capture.js';
import type { BrowserControl } from './debug-browser-control.js';
import type { BrowserDebugger } from './debug-browser-debugger.js';
import type { FrameMapper } from './debug-browser-frames.js';

/** What the workbench's status area shows while the editor is not up. */
export type CodeModeStatus =
  | { state: 'resolving' }
  | { state: 'download'; receivedBytes: number; totalBytes: number }
  | { state: 'verify' }
  | { state: 'extract' }
  | { state: 'starting' }
  | { state: 'ready' }
  | { state: 'error'; message: string };

export interface CodeModeSessionHandle {
  focus(): void;
  isDestroyed(): boolean;
  isFocused(): boolean;
  onClosed(listener: () => void): void;
  onFocused(listener: () => void): void;
  /** The user pressed Retry, or the editor's renderer went away. */
  onRetry(listener: () => void): void;
  showStatus(status: CodeModeStatus): void;
  /** Install the code-server session cookie for `origin` in the editor view's session. */
  setCookie(origin: string, cookie: CodeServerInstance['cookie']): Promise<void>;
  /** Load `url` in the editor view and show it; rejects when the load fails. */
  loadEditor(url: string): Promise<void>;
  /** Collapse the Agent Hub panel (the editor takes the full width), or reopen it. */
  togglePanel(): void;
  /** Move keyboard focus to the next of editor, browser and panel. */
  switchFocus(): void;
  /** Show the debug browser (with a new tab when it has none), or hide it. */
  toggleBrowser(show?: boolean): void;
  /** Show the live Agent browser in the Browser tab; `auto` at most once an agent turn. */
  showAgentBrowser?(auto: boolean): { ok: true } | { ok: false; message: string };
  /** The agent acts on a debug browser page: bring the Browser tab forward on it, once a turn. */
  revealForAgent?(tabId: number | null): void;
  /** The agent's interaction with the session started. */
  agentTurnStarted?(): void;
  /** Reveal the editor's Agent changes view. */
  showChanges?(): void;
  /** Show the debug browser and open `url` in its active tab, or a new one; `focus: false` leaves the keyboard where it is. */
  openInBrowser(
    url: string,
    opts?: { newTab?: boolean; focus?: boolean },
  ): { ok: true } | { ok: false; message: string };
  /** The window's debug browser, for tools that inspect its tabs; null once closed. */
  debugBrowser(): DebugBrowser | null;
  /** What the debug browser's tabs did (console, errors, network), by tab id; null once closed. */
  browserCapture(): CaptureRecorder | null;
  /** The agent's control ops on the debug browser; null once closed. */
  browserControl(): BrowserControl | null;
  /** The agent's JavaScript debugger on the debug browser; null once closed. */
  browserDebugger(): BrowserDebugger | null;
  /** Placeholder values of flow runs in the debug browser; null once closed. */
  flowSecrets?(): FlowRunSecrets | null;
  /** Maps the debug browser's recorded stack frames to worktree files; null once closed. */
  browserFrames?(): FrameMapper | null;
  /** The pane with keyboard focus while the window is focused; null otherwise. */
  focusedPane(): CodeModePane | null;
  /**
   * Checked when the window is asked to close. `needed` answers at once (no
   * check when false); `confirm` asks and resolves true when it may close.
   */
  setCloseGuard(guard: { needed(): boolean; confirm(): Promise<boolean> }): void;
  /** Show the panel, switched to `tab` (opened on `target` when given), and focus it. */
  focusPanelTab(tab: PanelTab, target?: EditorPanelTarget): void;
  /** Bring the editor view to the front and give it keyboard focus. */
  focusEditor(): void;
  /**
   * Show the panel and hand its composer an editor selection or a prompt.
   * Held until a loading panel finishes; refused while the panel is offline.
   */
  insertIntoComposer(insert: ComposerInsert): { ok: true } | { ok: false; message: string };
  close(): void;
}

export interface CodeModeOpenTarget {
  sessionId: string;
  hubUrl: string;
  projectId: string;
  /** Defaults to `remote`. */
  hub?: CodeModeHub;
  tab?: PanelTab;
  /** See `CodeModeOpenRequest.waitForEditor`. */
  waitForEditor?: boolean;
}

type OpenResult = { ok: true } | { ok: false; error: string };

/** Folder lookups for a desktop-run session created a moment ago, before its worktree exists. */
async function pathPresent(absolute: string): Promise<boolean> {
  try {
    await fsp.lstat(absolute);
    return true;
  } catch {
    return false;
  }
}

export const CODE_MODE_FOLDER_ATTEMPTS = 5;
export const CODE_MODE_FOLDER_RETRY_MS = 1_000;

export interface CodeModeSessionsDeps {
  runtime: Pick<CodeServerRuntime, 'startCodeServer' | 'stopCodeServer'>;
  /** The session's local folder; refuses sessions this machine does not run. */
  resolveFolder(target: CodeModeOpenTarget): Promise<CodeModeFolderResult>;
  /** Create a hosted session handle in the main window (code-view-host.ts). */
  createHostedView(opts: {
    sessionId: string;
    hubUrl: string;
    projectId: string;
    hub: CodeModeHub;
    folder?: string;
  }): CodeModeSessionHandle;
  /** Gives each session a token for the editor extension to reach main with. */
  editorBridge?: {
    register(target: EditorBridgeTarget): EditorBridgeRegistration;
    push?(sessionId: string, event: EditorBridgeEventBody): Promise<EditorPushResult>;
  };
  /** Follows each loaded session's Finalize state for the editor extension. */
  shipState?: {
    start(target: EditorBridgeTarget): void;
    stop(sessionId: string): void;
  };
  /** Follows each loaded session's epic for the editor extension's Epic view. */
  epicProgress?: {
    start(target: EditorBridgeTarget): void;
    stop(sessionId: string): void;
    /** The window gained focus: read the Hub now. */
    refresh(sessionId: string): unknown;
  };
  /**
   * Per-session workspace files carrying the bridge settings. Without it the
   * editor opens the bare folder and the extension stays disconnected.
   */
  workspaces?: Pick<CodeModeWorkspaces, 'write' | 'remove'>;
  /** Where images opened from chat and artifacts are written; without it they do not open. */
  media?: Pick<CodeModeMedia, 'write' | 'remove'>;
  /** Defaults to the realpath check in code-mode-worktree-path.ts. */
  resolvePath?: (worktree: string, requested: string) => Promise<WorktreePathResult>;
  /** Whether anything (a file, folder or link, even a dangling one) is at an absolute path. */
  pathPresent?: (absolute: string) => Promise<boolean>;
  /** Defaults to resolveWorktreeTarget: a diff side may no longer exist on disk. */
  resolveTarget?: (worktree: string, relative: string) => Promise<WorktreePathResult>;
  /**
   * Asks about unsaved files before windows close or the app quits; resolves
   * true when they may. Without it windows close without asking.
   */
  confirmClose?(sessionIds: () => string[], quitting: boolean): Promise<boolean>;
  /** A window's editor became ready or stopped being ready (the macOS menu follows it). */
  onEditorReadyChange?(): void;
  log?: (message: string) => void;
  wait?: (ms: number) => Promise<void>;
}

export function codeModeProgressStatus(progress: CodeServerProgress): CodeModeStatus {
  switch (progress.phase) {
    case 'download':
      return {
        state: 'download',
        receivedBytes: progress.receivedBytes,
        totalBytes: progress.totalBytes,
      };
    case 'verify':
      return { state: 'verify' };
    case 'extract':
      return { state: 'extract' };
    default:
      return { state: 'starting' };
  }
}

export function codeModeErrorMessage(err: unknown): string {
  if (err instanceof CodeServerError) return err.message;
  const detail = err instanceof Error ? err.message : String(err ?? '');
  return detail ? `The code editor did not open: ${detail}` : 'The code editor did not open.';
}

/** The window map key: one window per session of each Hub. */
export function codeModeSessionKey(hubUrl: string, sessionId: string): string {
  return `${urlOrigin(hubUrl) ?? hubUrl}\n${sessionId}`;
}

interface Entry {
  key: string;
  sessionId: string;
  hub: CodeModeHub;
  folder: string;
  /** This window's workspace file, once written. */
  workspaceFile: string | null;
  win: CodeModeSessionHandle;
  /** Revoked when the window closes. */
  bridge: EditorBridgeRegistration | null;
  /** The start in progress, if any. */
  run: Promise<OpenResult | null> | null;
  /** How the last finished start went; null before one finishes. */
  outcome: OpenResult | null;
  closed: boolean;
}

/** `created`: this open, or the lookup it joined, made the window. */
type EntryResult = { ok: true; entry: Entry; created: boolean } | { ok: false; error: string };

export function createCodeModeSessions(deps: CodeModeSessionsDeps) {
  const log = deps.log ?? (() => {});
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const windows = new Map<string, Entry>();
  // Opens still resolving their folder, so a double click makes one window.
  const opening = new Map<string, { promise: Promise<EntryResult>; retry: boolean }>();
  let lastFocused: Entry | null = null;
  // Set once a quit was confirmed, so the windows it closes do not ask again.
  let quitConfirmed = false;

  /** Start the editor, or join the start already running; null when the window closed. */
  function start(entry: Entry): Promise<OpenResult | null> {
    if (entry.closed) return Promise.resolve(null);
    if (entry.run) return entry.run;
    const wasReady = entry.outcome?.ok === true;
    entry.outcome = null;
    if (wasReady) deps.onEditorReadyChange?.();
    const run = runStart(entry).then((outcome) => {
      entry.run = null;
      entry.outcome = outcome;
      if (outcome?.ok) deps.onEditorReadyChange?.();
      return outcome;
    });
    entry.run = run;
    return run;
  }

  async function runStart(entry: Entry): Promise<OpenResult | null> {
    const show = (status: CodeModeStatus) => {
      if (!entry.closed && !entry.win.isDestroyed()) entry.win.showStatus(status);
    };
    show({ state: 'starting' });
    try {
      // Without the bridge the editor still opens; only the extension's commands go quiet.
      const settings = await entry.bridge?.settings.catch((err: unknown) => {
        log(
          `[code-mode] editor bridge unavailable: ${err instanceof Error ? err.message : String(err)}`,
        );
        return undefined;
      });
      if (entry.closed) return null;
      // One server per folder, shared by every window on it.
      const instance = await deps.runtime.startCodeServer({
        folder: entry.folder,
        onProgress: (p) => show(codeModeProgressStatus(p)),
      });
      if (entry.closed) return null;
      let url = instance.url;
      // Always through a workspace file, bridge or not: it carries the
      // enforced editor settings, and it keeps a folder's own
      // .vscode/settings.json from turning chat back on (see
      // code-server-defaults.ts).
      if (deps.workspaces) {
        entry.workspaceFile = await deps.workspaces.write({
          key: entry.key,
          folder: entry.folder,
          // A local session shows the editor's own sidebar; a Hub session keeps the Agent Hub panel.
          settings: { ...(settings ?? {}), ...editorSidebarWorkspaceSettings(entry.hub) },
        });
        if (entry.closed) {
          void removeWorkspace(entry);
          return null;
        }
        url = codeModeWorkspaceUrl(instance.origin, entry.workspaceFile);
      }
      await entry.win.setCookie(instance.origin, instance.cookie);
      if (entry.closed) return null;
      await entry.win.loadEditor(url);
      show({ state: 'ready' });
      return { ok: true };
    } catch (err) {
      if (entry.closed) return null;
      log(`[code-mode] ${entry.sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      const message = codeModeErrorMessage(err);
      show({ state: 'error', message });
      return { ok: false, error: message };
    }
  }

  /**
   * For `waitForEditor` callers: wait for the start in progress, start again a
   * window that had already failed before this open, and on failure close the
   * window so the caller's fallback leaves nothing broken behind. A window this
   * open created is never restarted: its first failure is the answer.
   */
  async function awaitEditor(
    entry: Entry,
    tab: PanelTab | undefined,
    created: boolean,
  ): Promise<OpenResult> {
    const outcome = entry.run
      ? await entry.run
      : entry.outcome?.ok === false && !created
        ? await start(entry)
        : entry.outcome;
    if (outcome && !outcome.ok) {
      if (!entry.win.isDestroyed()) entry.win.close();
      return outcome;
    }
    if (!outcome || entry.closed || entry.win.isDestroyed()) {
      return { ok: false, error: 'The Code view was closed.' };
    }
    // Loading the editor focuses it; hand focus back to the panel tab asked for.
    if (tab) entry.win.focusPanelTab(tab);
    return { ok: true };
  }

  async function removeWorkspace(entry: Entry): Promise<void> {
    const file = entry.workspaceFile;
    entry.workspaceFile = null;
    if (!file || !deps.workspaces) return;
    await deps.workspaces.remove(file).catch((err: unknown) => {
      log(
        `[code-mode] removing ${file} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /** Whether another open window shows `folder`, and so still uses its server. */
  function folderInUse(folder: string): boolean {
    const wanted = path.resolve(folder);
    return [...windows.values()].some((e) => isLive(e) && path.resolve(e.folder) === wanted);
  }

  function onClosed(entry: Entry): void {
    entry.closed = true;
    entry.bridge?.revoke();
    deps.shipState?.stop(entry.sessionId);
    deps.epicProgress?.stop(entry.sessionId);
    if (windows.get(entry.key) === entry) windows.delete(entry.key);
    if (lastFocused === entry) lastFocused = null;
    void removeWorkspace(entry);
    if (deps.media && !liveEntry(entry.sessionId)) {
      deps.media.remove(entry.sessionId).catch((err: unknown) => {
        log(`[code-mode] removing images failed: ${codeModeErrorMessage(err)}`);
      });
    }
    if (folderInUse(entry.folder)) {
      log(`[code-mode] ${entry.sessionId}: closed; another window still uses ${entry.folder}`);
      return;
    }
    deps.runtime.stopCodeServer(entry.folder).catch((err: unknown) => {
      log(`[code-mode] stop failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  async function resolveFolder(
    target: CodeModeOpenTarget,
    retry: boolean,
  ): Promise<CodeModeFolderResult> {
    // The local server makes a local session's worktree within one lookup, so
    // a refusal is final; retrying would hide its reason (a failed creation
    // leaves the session working in place).
    const attempts = retry && target.hub !== 'local' ? CODE_MODE_FOLDER_ATTEMPTS : 1;
    for (let attempt = 1; ; attempt++) {
      const resolved = await deps.resolveFolder(target);
      if (resolved.ok || attempt >= attempts) return resolved;
      log(`[code-mode] ${target.sessionId}: folder not ready (${resolved.error}), retrying`);
      await wait(CODE_MODE_FOLDER_RETRY_MS);
    }
  }

  async function createEntry(target: CodeModeOpenTarget, retry: boolean): Promise<EntryResult> {
    const resolved = await resolveFolder(target, retry);
    if (!resolved.ok) return resolved;
    const key = codeModeSessionKey(target.hubUrl, target.sessionId);
    const existing = liveEntryByKey(key);
    if (existing) return { ok: true, entry: existing, created: false };
    const viewOpts = {
      sessionId: target.sessionId,
      hubUrl: target.hubUrl,
      projectId: target.projectId,
      hub: target.hub ?? 'remote',
      folder: resolved.folder,
    };
    const win = deps.createHostedView(viewOpts);
    const entry: Entry = {
      key,
      sessionId: target.sessionId,
      hub: target.hub ?? 'remote',
      folder: resolved.folder,
      workspaceFile: null,
      win,
      bridge:
        deps.editorBridge?.register({
          sessionId: target.sessionId,
          hubUrl: target.hubUrl,
          projectId: target.projectId,
        }) ?? null,
      run: null,
      outcome: null,
      closed: false,
    };
    windows.set(key, entry);
    lastFocused = entry;
    win.onClosed(() => onClosed(entry));
    win.onFocused(() => {
      lastFocused = entry;
      void deps.epicProgress?.refresh(entry.sessionId);
    });
    win.onRetry(() => void start(entry));
    win.setCloseGuard({
      // An editor that never came up has nothing unsaved to ask about.
      needed: () =>
        !quitConfirmed && !!deps.confirmClose && entry.outcome?.ok === true && !entry.closed,
      confirm: () => deps.confirmClose!(() => (isLive(entry) ? [entry.sessionId] : []), false),
    });
    const followed = {
      sessionId: target.sessionId,
      hubUrl: target.hubUrl,
      projectId: target.projectId,
    };
    deps.shipState?.start(followed);
    deps.epicProgress?.start(followed);
    void start(entry);
    return { ok: true, entry, created: true };
  }

  function isLive(entry: Entry | undefined): entry is Entry {
    return !!entry && !entry.closed && !entry.win.isDestroyed();
  }

  function liveEntryByKey(key: string): Entry | null {
    const entry = windows.get(key);
    return isLive(entry) ? entry : null;
  }

  /**
   * The open window of a session named by id alone (editor bridge, turn
   * snapshots, panel API). Every such id comes from the bundled server's own
   * session table, where remote desktop-run sessions and local sessions share
   * one primary key, so at most one open window matches.
   */
  function liveEntry(sessionId: string): Entry | null {
    for (const entry of windows.values()) {
      if (entry.sessionId === sessionId && isLive(entry)) return entry;
    }
    return null;
  }

  /**
   * The session's window, created once however many opens arrive while its
   * folder resolves. Options that differ per caller (tab, waiting for the
   * editor) are applied by `open`, never here, so a joining caller keeps its own.
   */
  async function ensureEntry(target: CodeModeOpenTarget): Promise<EntryResult> {
    const key = codeModeSessionKey(target.hubUrl, target.sessionId);
    const existing = liveEntryByKey(key);
    if (existing) return { ok: true, entry: existing, created: false };
    const retry = !!target.waitForEditor;
    const inFlight = opening.get(key);
    if (inFlight) {
      const joined = await inFlight.promise;
      // The lookup joined did not retry; one that waits for the editor gets its retries.
      if (joined.ok || !retry || inFlight.retry) return joined;
      return ensureEntry(target);
    }
    const promise = createEntry(target, retry)
      .catch((err: unknown) => ({ ok: false as const, error: codeModeErrorMessage(err) }))
      .finally(() => {
        if (opening.get(key)?.promise === promise) opening.delete(key);
      });
    opening.set(key, { promise, retry });
    return promise;
  }

  /** Open the session's window, or focus it when it is already open. */
  async function open(target: CodeModeOpenTarget): Promise<OpenResult> {
    const got = await ensureEntry(target);
    if (!got.ok) return got;
    const { entry, created } = got;
    entry.win.focus();

    if (target.tab) entry.win.focusPanelTab(target.tab);
    if (target.waitForEditor) return awaitEditor(entry, target.tab, created);
    const tab = target.tab;
    if (tab && entry.run) {
      // Loading the editor focuses it; hand focus back to the panel tab asked for.
      void entry.run.then((outcome) => {
        if (outcome?.ok && !entry.closed && !entry.win.isDestroyed()) entry.win.focusPanelTab(tab);
      });
    }
    return { ok: true };
  }

  /** Focus the most recently used Code view; false when none is open. */
  function focusLast(): boolean {
    const entry =
      lastFocused && !lastFocused.closed && !lastFocused.win.isDestroyed()
        ? lastFocused
        : [...windows.values()].reverse().find((e) => !e.win.isDestroyed());
    if (!entry) return false;
    entry.win.focus();
    return true;
  }

  /** View > Toggle Agent Hub Panel: acts on the focused Code view only. */
  function togglePanel(): boolean {
    const entry = [...windows.values()].find((e) => !e.win.isDestroyed() && e.win.isFocused());
    if (!entry) return false;
    entry.win.togglePanel();
    return true;
  }

  /** View > Toggle Browser: acts on the focused Code view only. */
  function toggleBrowser(): boolean {
    const entry = [...windows.values()].find((e) => isLive(e) && e.win.isFocused());
    if (!entry) return false;
    entry.win.toggleBrowser();
    return true;
  }

  /** Show the session's Browser tab (an empty tab when it has none), e.g. from the page's Open browser button. */
  function showBrowser(sessionId: string): { ok: true } | { ok: false; error: string } {
    const entry = liveEntry(sessionId);
    if (!entry) return { ok: false, error: 'The Code view for this session is closed.' };
    if (entry.outcome?.ok !== true) return { ok: false, error: 'The editor is not ready yet.' };
    entry.win.toggleBrowser(true);
    return { ok: true };
  }

  /** Show the live Agent browser in the session's Browser tab (see agent-live-view.ts). */
  function showAgentBrowser(
    sessionId: string,
    opts: { auto: boolean },
  ): { ok: true } | { ok: false; error: string } {
    const entry = liveEntry(sessionId);
    if (!entry) return { ok: false, error: 'The Code view for this session is closed.' };
    if (entry.outcome?.ok !== true) return { ok: false, error: 'The editor is not ready yet.' };
    if (!entry.win.showAgentBrowser) {
      return { ok: false, error: 'This editor cannot show the Agent browser.' };
    }
    const shown = entry.win.showAgentBrowser(opts.auto);
    return shown.ok ? shown : { ok: false, error: shown.message };
  }

  /** Reveal the editor's Agent changes view, e.g. from the chat's Actions > Changes. */
  function showChanges(sessionId: string): { ok: true } | { ok: false; error: string } {
    const entry = liveEntry(sessionId);
    if (!entry) return { ok: false, error: 'The Code view for this session is closed.' };
    if (entry.outcome?.ok !== true) return { ok: false, error: 'The editor is not ready yet.' };
    if (!entry.win.showChanges) return { ok: false, error: 'This editor cannot show changes.' };
    entry.win.showChanges();
    return { ok: true };
  }

  /**
   * Open `url` in the debug browser of the session's window, e.g. a dev
   * server main detected. Refused when the window is closed or the address is not allowed.
   */
  function openInBrowser(
    sessionId: string,
    url: string,
    opts?: { newTab?: boolean; focus?: boolean },
  ): { ok: true } | { ok: false; error: string } {
    const entry = liveEntry(sessionId);
    if (!entry) return { ok: false, error: 'The Code view for this session is closed.' };
    // The Browser tab is shown through the editor, so nothing can open before it is up.
    if (entry.outcome?.ok !== true) return { ok: false, error: 'The editor is not ready yet.' };
    const opened = entry.win.openInBrowser(url, opts);
    return opened.ok ? opened : { ok: false, error: opened.message };
  }

  /** The debug browser of the session's window; null when it has none. */
  function browserOf(sessionId: string): DebugBrowser | null {
    return liveEntry(sessionId)?.win.debugBrowser() ?? null;
  }

  /** The recorder of the session's debug browser; null when it has no window. */
  function captureOf(sessionId: string): CaptureRecorder | null {
    return liveEntry(sessionId)?.win.browserCapture() ?? null;
  }

  /**
   * The debug browser and recorder of one session's window, for agent tools.
   * `hubUrl` names the Hub the session belongs to; null means a session of
   * this app's own local server. A tool only ever reaches the window of the
   * session that asked, on the Hub it asked from.
   */
  function debugBrowserFor(
    sessionId: string,
    hubUrl: string | null,
  ): {
    browser: DebugBrowser;
    capture: CaptureRecorder | null;
    control: BrowserControl | null;
    debugger: BrowserDebugger | null;
    frames: FrameMapper | null;
    folder: string | null;
    flowSecrets: FlowRunSecrets | null;
    revealForAgent(tabId: number | null): void;
  } | null {
    const key = hubUrl ? codeModeSessionKey(hubUrl, sessionId) : null;
    for (const entry of windows.values()) {
      if (entry.sessionId !== sessionId || !isLive(entry)) continue;
      // A window opened from a Hub page answers only for that Hub. A window
      // the local UI opened answers for its session whatever Hub the local
      // server names: session ids are the Hub's own and a local session never
      // shares one with a desktop-run session, so the window is that session's,
      // including a Hub session the local UI opened before its first turn.
      if (entry.hub === 'remote' && (!key || entry.key !== key)) continue;
      const browser = entry.win.debugBrowser();
      return browser
        ? {
            browser,
            capture: entry.win.browserCapture(),
            control: entry.win.browserControl(),
            debugger: entry.win.browserDebugger(),
            frames: entry.win.browserFrames?.() ?? null,
            folder: entry.folder || null,
            flowSecrets: entry.win.flowSecrets?.() ?? null,
            revealForAgent: (tabId) => entry.win.revealForAgent?.(tabId),
          }
        : null;
    }
    return null;
  }

  /** The agent's interaction with a session started: its debugger owns the pauses again. */
  function agentTurnStarted(sessionId: string): void {
    for (const entry of windows.values()) {
      if (entry.sessionId !== sessionId || !isLive(entry)) continue;
      entry.win.agentTurnStarted?.();
      entry.win.browserDebugger()?.turnStarted();
    }
  }

  /**
   * A turn of the agent ended in a session: its debug browser resumes a
   * paused page and drops breakpoints not kept past the turn.
   */
  function agentTurnEnded(sessionId: string): void {
    for (const entry of windows.values()) {
      if (entry.sessionId !== sessionId || !isLive(entry)) continue;
      void entry.win
        .browserDebugger()
        ?.turnEnded()
        .catch(() => {});
    }
  }

  /** Move focus to the next pane of the session's window; false when it has no window. */
  function switchFocus(sessionId: string): boolean {
    const entry = liveEntry(sessionId);
    if (!entry) return false;
    entry.win.switchFocus();
    return true;
  }

  /** Focus a session's window with its panel on `tab` (and `target`); false when it has no window. */
  function focusPanelTab(sessionId: string, tab: PanelTab, target?: EditorPanelTarget): boolean {
    const entry = liveEntry(sessionId);
    if (!entry) return false;
    entry.win.focus();
    entry.win.focusPanelTab(tab, target);
    return true;
  }

  /** Whether the session's window has focus. */
  function isFocused(sessionId: string): boolean {
    const entry = liveEntry(sessionId);
    return !!entry && entry.win.isFocused();
  }

  /** Panel to editor: open a worktree file at a line. Paths outside the worktree are refused. */
  async function openFile(
    sessionId: string,
    request: FileOpenRequest,
    opts: { preserveFocus?: boolean } = {},
  ): Promise<OpenResult> {
    const entry = liveEntry(sessionId);
    if (!entry) return { ok: false, error: 'The Code view for this session is closed.' };
    const push = deps.editorBridge?.push;
    if (!push) return { ok: false, error: 'The editor is not connected to Agent Hub.' };
    const resolved = await (deps.resolvePath ?? resolveWorktreePath)(entry.folder, request.path);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const result = await push(sessionId, {
      type: 'openFile',
      path: resolved.path,
      ...(typeof request.preview === 'boolean' ? { preview: request.preview } : {}),
      line: request.line ?? 1,
      column: request.column ?? 1,
      ...(opts.preserveFocus ? { preserveFocus: true } : {}),
    });
    if (!result.ok) return result;
    if (!opts.preserveFocus && !entry.win.isDestroyed()) entry.win.focusEditor();
    return { ok: true };
  }

  /** Page to editor: an image from chat or an artifact, written outside the worktree. */
  async function openImage(sessionId: string, request: MediaOpenRequest): Promise<OpenResult> {
    const entry = liveEntry(sessionId);
    if (!entry) return { ok: false, error: 'The Code view for this session is closed.' };
    const push = deps.editorBridge?.push;
    if (!push || !deps.media)
      return { ok: false, error: 'The editor is not connected to Agent Hub.' };
    const file = await deps.media.write(sessionId, request);
    // The window closed (or was replaced) during the write; its removal, queued
    // after this write, deletes the file, so there is nothing left to open.
    if (liveEntry(sessionId) !== entry) {
      return { ok: false, error: 'The Code view for this session is closed.' };
    }
    // A `preview` flag makes the extension use vscode.open, which shows the image viewer.
    const result = await push(sessionId, {
      type: 'openFile',
      path: file,
      preview: false,
      line: 1,
      column: 1,
    });
    if (!result.ok) return result;
    if (!entry.win.isDestroyed()) entry.win.focusEditor();
    return { ok: true };
  }

  /** Page to editor: show a file's diff between commits, or a commit and the disk. */
  async function openDiff(sessionId: string, request: FileDiffRequest): Promise<OpenResult> {
    const entry = liveEntry(sessionId);
    if (!entry) return { ok: false, error: 'The Code view for this session is closed.' };
    const push = deps.editorBridge?.push;
    if (!push) return { ok: false, error: 'The editor is not connected to Agent Hub.' };
    const resolve = deps.resolveTarget ?? resolveWorktreeTarget;
    const target = await resolve(entry.folder, request.path);
    if (!target.ok) return { ok: false, error: target.error };
    const old = request.oldPath ? await resolve(entry.folder, request.oldPath) : null;
    if (old && !old.ok) return { ok: false, error: old.error };
    // `relative` is `path` below the worktree's realpath, so cutting it off leaves that root.
    const root = target.path.slice(0, target.path.length - target.relative.length - 1);
    if (!root) return { ok: false, error: `${request.path} is not a file in this worktree.` };
    // The disk side is opened as a file, which follows links, so it gets the same realpath
    // containment as openFile. A missing path (a deleted file) has no disk side at all.
    let disk: string | null = null;
    if (!request.head && (await (deps.pathPresent ?? pathPresent)(target.path))) {
      const real = await (deps.resolvePath ?? resolveWorktreePath)(entry.folder, target.relative);
      if (!real.ok) return { ok: false, error: real.error };
      disk = real.path;
    }
    const result = await push(sessionId, {
      type: 'openDiff',
      root,
      path: target.relative,
      ...(old?.ok ? { oldPath: old.relative } : {}),
      base: request.base,
      ...(request.head ? { head: request.head } : {}),
      ...(disk ? { disk } : {}),
    });
    if (!result.ok) return result;
    if (!entry.win.isDestroyed()) entry.win.focusEditor();
    return { ok: true };
  }

  /** Editor to panel: put a selection, or a prompt for the agent, into the session's composer. */
  function sendSelection(
    sessionId: string,
    selection: ComposerInsert,
  ): { ok: true } | { ok: false; error: 'no-window' | 'no-panel'; message: string } {
    const entry = liveEntry(sessionId);
    if (!entry) {
      return {
        ok: false,
        error: 'no-window',
        message: 'The Code view for this session is closed.',
      };
    }
    const sent = entry.win.insertIntoComposer(selection);
    return sent.ok ? sent : { ok: false, error: 'no-panel', message: sent.message };
  }

  /**
   * Before the app quits: ask about unsaved files in every window whose
   * editor is up. True when the quit may go ahead; the windows it then closes
   * do not ask again.
   */
  async function confirmQuit(): Promise<boolean> {
    if (quitConfirmed) return true;
    // Read again after each dialog: windows that open or get edits meanwhile are checked too.
    if (deps.confirmClose && !(await deps.confirmClose(readySessions, true))) return false;
    quitConfirmed = true;
    return true;
  }

  /** Sessions whose window shows a running editor, and so may hold unsaved files. */
  function readySessions(): string[] {
    return [...windows.values()]
      .filter((e) => isLive(e) && e.outcome?.ok === true)
      .map((e) => e.sessionId);
  }

  /**
   * The update restart already checked the editors and is stopping them: the
   * windows it closes must not ask again (their editors can no longer answer).
   */
  function skipCloseChecks(): void {
    quitConfirmed = true;
  }

  /** Bring the session's window forward with its editor focused, e.g. for a Save As dialog. */
  function focusEditor(sessionId: string): boolean {
    const entry = liveEntry(sessionId);
    if (!entry) return false;
    entry.win.focusEditor();
    return true;
  }

  /** Close the session's window through its unsaved files check; false when it has none. */
  function closeWindow(sessionId: string): boolean {
    const entry = liveEntry(sessionId);
    if (!entry) return false;
    entry.win.close();
    return true;
  }

  /**
   * Ask the session's editor to run an allowlisted command. The window's
   * editor gets focus unless `focus` is false (an automatic browser open).
   */
  async function runCommand(
    sessionId: string,
    command: EditorCommandId,
    opts: { focus?: boolean } = {},
  ): Promise<OpenResult> {
    if (!isEditorCommand(command))
      return { ok: false, error: 'That editor command is not allowed.' };
    const entry = liveEntry(sessionId);
    if (!entry) return { ok: false, error: 'The Code view for this session is closed.' };
    const push = deps.editorBridge?.push;
    if (!push) return { ok: false, error: 'The editor is not connected to Agent Hub.' };
    if (entry.outcome?.ok !== true) return { ok: false, error: 'The editor is not ready yet.' };
    if (opts.focus !== false) entry.win.focusEditor();
    const result = await push(sessionId, { type: 'runCommand', command });
    return result.ok ? { ok: true } : result;
  }

  /** The focused Code view, for the macOS menu bar; null when none has focus. */
  function focused(): { sessionId: string; pane: CodeModePane | null; ready: boolean } | null {
    const entry = [...windows.values()].find((e) => isLive(e) && e.win.isFocused());
    if (!entry) return null;
    return {
      sessionId: entry.sessionId,
      pane: entry.win.focusedPane(),
      ready: entry.outcome?.ok === true,
    };
  }

  /** The worktree of the session's open window; null when it has none. */
  function folderOf(sessionId: string): string | null {
    return liveEntry(sessionId)?.folder ?? null;
  }

  return {
    open,
    folderOf,
    focusLast,
    togglePanel,
    toggleBrowser,
    showBrowser,
    showAgentBrowser,
    showChanges,
    openInBrowser,
    browserOf,
    captureOf,
    debugBrowserFor,
    agentTurnEnded,
    agentTurnStarted,
    focusPanelTab,
    isFocused,
    openFile,
    openImage,
    openDiff,
    sendSelection,
    askAgent: (sessionId: string, prompt: AgentPrompt) => sendSelection(sessionId, prompt),
    confirmQuit,
    skipCloseChecks,
    focusEditor,
    readySessions,
    switchFocus,
    closeWindow,
    runCommand,
    focused,
    /** Session ids with an open window; a worktree removal waits while one is open. */
    sessions: () => [...windows.values()].filter(isLive).map((e) => e.sessionId),
  };
}
