/**
 * Code mode windows: one per desktop-run session, each showing a local
 * code-server on the session's worktree.
 *
 * Order matters on every start: startCodeServer resolves only after its
 * health check, then the auth cookie goes into the editor view's session,
 * and only then does the editor load, so the code-server login page never
 * shows. Until then the window shows progress; a failure shows the error and
 * a Retry, never a blank editor. Closing the window stops its server.
 *
 * Electron specifics live behind `CodeModeWindowHandle` (see
 * code-mode-window.ts), so this module runs under plain Node in tests.
 */
import path from 'path';
import {
  CodeServerError,
  type CodeServerInstance,
  type CodeServerProgress,
  type CodeServerRuntime,
} from './code-server-runtime.js';
import type { CodeModeFolderResult } from './code-mode-bridge.js';
import type { PanelTab } from '../shared/utils/panelRoute.js';

/** What the window's status area shows while the editor is not up. */
export type CodeModeStatus =
  | { state: 'resolving' }
  | { state: 'download'; receivedBytes: number; totalBytes: number }
  | { state: 'verify' }
  | { state: 'extract' }
  | { state: 'starting' }
  | { state: 'ready' }
  | { state: 'error'; message: string };

export interface CodeModeWindowHandle {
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
  /** Show the panel, switched to `tab`, and focus it. */
  focusPanelTab(tab: PanelTab): void;
}

export interface CodeModeOpenTarget {
  sessionId: string;
  hubUrl: string;
  projectId: string;
}

export interface CodeModeWindowsDeps {
  runtime: Pick<CodeServerRuntime, 'startCodeServer' | 'stopCodeServer'>;
  /** The session's local folder; refuses sessions this machine does not run. */
  resolveFolder(target: CodeModeOpenTarget): Promise<CodeModeFolderResult>;
  createWindow(opts: {
    sessionId: string;
    title: string;
    hubUrl: string;
    projectId: string;
  }): CodeModeWindowHandle;
  log?: (message: string) => void;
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

interface Entry {
  sessionId: string;
  folder: string;
  win: CodeModeWindowHandle;
  starting: boolean;
  closed: boolean;
}

export function createCodeModeWindows(deps: CodeModeWindowsDeps) {
  const log = deps.log ?? (() => {});
  const windows = new Map<string, Entry>();
  // Opens still resolving their folder, so a double click makes one window.
  const opening = new Map<string, Promise<{ ok: true } | { ok: false; error: string }>>();
  let lastFocused: Entry | null = null;

  async function start(entry: Entry): Promise<void> {
    if (entry.starting || entry.closed) return;
    entry.starting = true;
    const show = (status: CodeModeStatus) => {
      if (!entry.closed && !entry.win.isDestroyed()) entry.win.showStatus(status);
    };
    show({ state: 'starting' });
    try {
      const instance = await deps.runtime.startCodeServer({
        folder: entry.folder,
        onProgress: (p) => show(codeModeProgressStatus(p)),
      });
      if (entry.closed) return;
      await entry.win.setCookie(instance.origin, instance.cookie);
      if (entry.closed) return;
      await entry.win.loadEditor(instance.url);
      show({ state: 'ready' });
    } catch (err) {
      if (entry.closed) return;
      log(`[code-mode] ${entry.sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      show({ state: 'error', message: codeModeErrorMessage(err) });
    } finally {
      entry.starting = false;
    }
  }

  function onClosed(entry: Entry): void {
    entry.closed = true;
    if (windows.get(entry.sessionId) === entry) windows.delete(entry.sessionId);
    if (lastFocused === entry) lastFocused = null;
    // Another window on the same folder keeps the server.
    if ([...windows.values()].some((e) => e.folder === entry.folder)) return;
    deps.runtime.stopCodeServer(entry.folder).catch((err: unknown) => {
      log(`[code-mode] stop failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  async function openNew(
    target: CodeModeOpenTarget,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const resolved = await deps.resolveFolder(target);
    if (!resolved.ok) return resolved;
    const existing = windows.get(target.sessionId);
    if (existing && !existing.win.isDestroyed()) {
      existing.win.focus();
      return { ok: true };
    }
    const win = deps.createWindow({
      sessionId: target.sessionId,
      title: `${path.basename(resolved.folder)} (Code mode)`,
      hubUrl: target.hubUrl,
      projectId: target.projectId,
    });
    const entry: Entry = {
      sessionId: target.sessionId,
      folder: resolved.folder,
      win,
      starting: false,
      closed: false,
    };
    windows.set(target.sessionId, entry);
    lastFocused = entry;
    win.onClosed(() => onClosed(entry));
    win.onFocused(() => {
      lastFocused = entry;
    });
    win.onRetry(() => void start(entry));
    win.focus();
    void start(entry);
    return { ok: true };
  }

  /** Open the session's window, or focus it when it is already open. */
  function open(target: CodeModeOpenTarget): Promise<{ ok: true } | { ok: false; error: string }> {
    const existing = windows.get(target.sessionId);
    if (existing && !existing.win.isDestroyed()) {
      existing.win.focus();
      return Promise.resolve({ ok: true });
    }
    const inFlight = opening.get(target.sessionId);
    if (inFlight) return inFlight;
    const promise = openNew(target)
      .catch((err: unknown) => ({ ok: false as const, error: codeModeErrorMessage(err) }))
      .finally(() => opening.delete(target.sessionId));
    opening.set(target.sessionId, promise);
    return promise;
  }

  /** Focus the most recently used Code mode window; false when none is open. */
  function focusLast(): boolean {
    const entry =
      lastFocused && !lastFocused.closed && !lastFocused.win.isDestroyed()
        ? lastFocused
        : [...windows.values()].reverse().find((e) => !e.win.isDestroyed());
    if (!entry) return false;
    entry.win.focus();
    return true;
  }

  /** View > Toggle Agent Hub Panel: acts on the focused Code mode window only. */
  function togglePanel(): boolean {
    const entry = [...windows.values()].find((e) => !e.win.isDestroyed() && e.win.isFocused());
    if (!entry) return false;
    entry.win.togglePanel();
    return true;
  }

  /** Focus a session's window with its panel on `tab`; false when it has no window. */
  function focusPanelTab(sessionId: string, tab: PanelTab): boolean {
    const entry = windows.get(sessionId);
    if (!entry || entry.win.isDestroyed()) return false;
    entry.win.focus();
    entry.win.focusPanelTab(tab);
    return true;
  }

  return {
    open,
    focusLast,
    togglePanel,
    focusPanelTab,
    /** Session ids with an open window; a worktree removal waits while one is open. */
    sessions: () => [...windows.keys()],
  };
}

export type CodeModeWindows = ReturnType<typeof createCodeModeWindows>;
