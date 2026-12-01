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
}

export interface UseOpenFolderDeps {
  /** Reload projects and agents so the sidebar shows the folder's project. */
  refreshAgents: () => void;
  /** Start a fresh session on the agent and navigate to it. */
  startSession: (agentId: string) => Promise<unknown> | unknown;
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
 * picker, wizard, start screen, Electron File > Open Folder). Created or
 * reopened, the folder's project always lands on a new dev agent session.
 * Resolves true when a session was started.
 */
export function useOpenFolder(deps: UseOpenFolderDeps) {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const inFlightRef = useRef(false);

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
        engine: options.engine,
      });
      d.refreshAgents();
      const agentId = openFolderDevAgentId(project);
      if (!agentId) return false;
      d.beforeNavigate?.();
      await d.startSession(agentId);
      return true;
    } catch (err: any) {
      d.showToast(err?.message || 'Could not open the folder', 'error');
      return false;
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  // Electron's File > Open Folder... (CmdOrCtrl+O) menu item.
  useEffect(() => {
    const api =
      depsRef.current.electronAPI ??
      (typeof window === 'undefined' ? undefined : window.electronAPI);
    const subscribe = api?.onOpenFolderRequest;
    if (typeof subscribe !== 'function') return;
    const unsubscribe = subscribe(() => {
      void openFolder();
    });
    return typeof unsubscribe === 'function' ? unsubscribe : undefined;
  }, [openFolder]);

  return openFolder;
}
