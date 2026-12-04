import { useCallback, useEffect, useRef } from 'react';
import {
  isOpenFolderAvailable,
  openFolderAsProject,
  openFolderDevAgentId,
  pickFolder,
} from '../utils/openFolderProject';

export interface OpenFolderOptions {
  /** A folder the caller already has (typed into a form); skips the picker. */
  path?: string;
  name?: string;
  engine?: string | null;
  /**
   * File > Open Recent: reopen the project's last session instead of starting
   * one; a new session starts only when the project has none.
   */
  reopenLast?: boolean;
}

export interface UseOpenFolderDeps {
  /** Reload projects and agents so the sidebar shows the folder's project. */
  refreshAgents: () => void;
  /**
   * Start a fresh session on the agent. With `openSession` the hook opens the
   * returned session itself; without it, this also navigates to the session.
   */
  startSession: (agentId: string) => Promise<unknown> | unknown;
  /**
   * Open a session of the folder's project: Code mode, or the chat view as a
   * fallback. `created` is false for an existing session (Open Recent).
   */
  openSession?: (
    session: any,
    project: any,
    info: { created: boolean },
  ) => Promise<unknown> | unknown;
  /** The project's most recent session, for File > Open Recent. */
  lastSession?: (project: any) => Promise<any | null>;
  /** The engine for a new folder's agent when the caller names none (picked in setup). */
  defaultEngine?: () => string | null;
  /** Called right before navigating, e.g. to close the mobile sidebar. */
  beforeNavigate?: () => void;
  showToast: (message: string, kind: 'error') => void;
  /** Overrides for tests. */
  isAvailable?: () => boolean;
  pick?: () => Promise<string | null>;
  open?: typeof openFolderAsProject;
  electronAPI?: Window['electronAPI'];
}

/**
 * The one Open Folder flow behind every entry point (sidebar, new project
 * picker, wizard, start screen, Electron File > Open Folder and Open Recent).
 * Created or reopened, the folder's project lands on a session: a new dev
 * agent session, or for Open Recent the last one. The folder is recorded for
 * File > Open Recent. Resolves true when a session was opened.
 */
export function useOpenFolder(deps: UseOpenFolderDeps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const inFlightRef = useRef(false);

  const electronApi = () =>
    depsRef.current.electronAPI ?? (typeof window === 'undefined' ? undefined : window.electronAPI);

  const openFolder = useCallback(async (options: OpenFolderOptions = {}): Promise<boolean> => {
    const d = depsRef.current;
    const typedPath = options.path?.trim();
    // Electron local mode only, even for a typed path: a local server opened
    // in a plain browser has no desktop shell to work in place from.
    if (!(d.isAvailable ?? isOpenFolderAvailable)() || inFlightRef.current) return false;
    inFlightRef.current = true;
    try {
      const dir = typedPath || (await (d.pick ?? pickFolder)());
      if (!dir) return false;
      const { project } = await (d.open ?? openFolderAsProject)({
        path: dir,
        name: options.name,
        engine: options.engine ?? d.defaultEngine?.() ?? null,
      });
      d.refreshAgents();
      void Promise.resolve(electronApi()?.addRecentFolder?.(dir)).catch(() => {});
      if (options.reopenLast && d.lastSession && d.openSession) {
        const last = await d.lastSession(project);
        if (last?.id) {
          d.beforeNavigate?.();
          await d.openSession(last, project, { created: false });
          return true;
        }
      }
      const agentId = openFolderDevAgentId(project);
      if (!agentId) return false;
      d.beforeNavigate?.();
      const session: any = await d.startSession(agentId);
      if (d.openSession && session?.id) await d.openSession(session, project, { created: true });
      return true;
    } catch (err: any) {
      d.showToast(err?.message || 'Could not open the folder', 'error');
      return false;
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  // Electron's File > Open Folder... (CmdOrCtrl+O) and File > Open Recent.
  useEffect(() => {
    const api =
      depsRef.current.electronAPI ??
      (typeof window === 'undefined' ? undefined : window.electronAPI);
    const unsubscribers: Array<() => void> = [];
    if (typeof api?.onOpenFolderRequest === 'function') {
      const off = api.onOpenFolderRequest(() => {
        void openFolder();
      });
      if (typeof off === 'function') unsubscribers.push(off);
    }
    if (typeof api?.onOpenRecentFolderRequest === 'function') {
      const off = api.onOpenRecentFolderRequest((folder: string) => {
        void openFolder({ path: folder, reopenLast: true });
      });
      if (typeof off === 'function') unsubscribers.push(off);
    }
    return () => {
      for (const off of unsubscribers) off();
    };
  }, [openFolder]);

  return openFolder;
}
