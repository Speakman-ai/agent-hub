let taken: Promise<string | null> | null = null;

/**
 * The folder This Computer picked on a Hub page before the window switched
 * to the local server. Main hands it out once, so the request is made once
 * per page load and every caller (including a StrictMode effect replay)
 * shares its answer.
 */
export function takePendingLocalFolder(
  electronAPI: Window['electronAPI'] = typeof window === 'undefined'
    ? undefined
    : window.electronAPI,
): Promise<string | null> {
  if (!taken) {
    const take = electronAPI?.takePendingLocalFolder;
    taken =
      typeof take === 'function'
        ? Promise.resolve(take())
            .then((folder) => (typeof folder === 'string' && folder ? folder : null))
            .catch(() => null)
        : Promise.resolve(null);
  }
  return taken;
}

export function resetPendingLocalFolderForTests(): void {
  taken = null;
}

export type StartupView = 'import-folder' | 'desktop-setup' | 'adaptive-wizard' | null;

/**
 * Where the app lands after setup status loads. A folder waiting to be
 * imported wins: the person just asked for it, even on an empty local
 * server that would otherwise show desktop setup or the first-run wizard.
 */
export function startupView(args: {
  pendingFolder: string | null;
  desktopSetupFirst: boolean;
  firstRun: boolean;
  hasAnyAiCredentials: boolean | undefined;
}): StartupView {
  if (args.pendingFolder) return 'import-folder';
  if (args.desktopSetupFirst) return 'desktop-setup';
  if (args.firstRun && args.hasAnyAiCredentials !== false) return 'adaptive-wizard';
  return null;
}
