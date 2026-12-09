/** A Hub page's import wizard asks to import a folder on this computer. */
export const OPEN_LOCAL_FOLDER_CHANNEL = 'local-folder:open';
/** The local UI asks, once loaded, for a folder waiting to be imported. */
export const TAKE_PENDING_LOCAL_FOLDER_CHANNEL = 'local-folder:take-pending';

export interface LocalFolderWindow {
  /** The window's webContents id, known before it loads. */
  id: number;
  isDestroyed(): boolean;
  loadURL(url: string): Promise<unknown>;
}

export interface LocalFolderOpenerDeps {
  localUiUrl(): string;
  /**
   * Point the app at its local server, keeping the Hub it was connected to
   * as a saved server the person can switch back to.
   */
  switchToLocal(): Promise<void>;
  pickFolder(): Promise<string | null>;
  /** Why the local server cannot take a folder right now, or null. */
  localServerUnavailable(): string | null;
}

export type OpenLocalFolderResult =
  | { ok: true; path: string }
  | { ok: false; cancelled?: boolean; error: string };

/**
 * Import existing project on a Hub page, "This Computer". A Hub cannot reach
 * folders on this computer; they are projects of the app's own server. So
 * main picks the folder, switches the window that asked to the local server
 * (the same switch Settings > Servers makes) and loads the local UI, which
 * takes the folder with `takePending` and reopens the import wizard with it
 * filled in. Nothing else (sessions, Code view, menus) is involved.
 */
export function createLocalFolderOpener(deps: LocalFolderOpenerDeps) {
  const pending = new Map<number, string>();

  async function pickAndOpen(win: LocalFolderWindow): Promise<OpenLocalFolderResult> {
    const unavailable = deps.localServerUnavailable();
    if (unavailable) return { ok: false, error: unavailable };
    const folder = await deps.pickFolder();
    if (!folder) return { ok: false, cancelled: true, error: 'No folder was picked.' };
    if (win.isDestroyed()) return { ok: false, error: 'The Agent Hub window is closed.' };
    await deps.switchToLocal();
    pending.set(win.id, folder);
    try {
      await win.loadURL(deps.localUiUrl());
    } catch {
      pending.delete(win.id);
      return { ok: false, error: 'The local Agent Hub server could not be opened.' };
    }
    return { ok: true, path: folder };
  }

  /** The folder waiting for this page, handed out once. */
  function takePending(webContentsId: number): string | null {
    const folder = pending.get(webContentsId) ?? null;
    pending.delete(webContentsId);
    return folder;
  }

  return { pickAndOpen, takePending };
}

export interface SavedServer {
  id: string;
  name?: string;
  mode?: string;
  remote_url?: string;
  remoteUrl?: string;
  [key: string]: unknown;
}

const trimUrl = (url: string) => url.trim().replace(/\/+$/, '');

/**
 * The saved servers after switching away from `remoteUrl`: the Hub stays
 * listed (added when only the connection config knew it) so the person can
 * switch back to it.
 */
export function keepHubListed(
  servers: SavedServer[],
  hub: { remoteUrl: string; apiKey?: string },
  newId: () => string,
  now: () => string = () => new Date().toISOString(),
): SavedServer[] {
  const url = trimUrl(hub.remoteUrl || '');
  if (!url) return servers;
  const listed = servers.some((s) => trimUrl(String(s.remote_url ?? s.remoteUrl ?? '')) === url);
  if (listed) return servers;
  let name = url;
  try {
    name = new URL(url).host || url;
  } catch {
    // keep the raw URL as the name
  }
  return [
    ...servers,
    {
      id: newId(),
      name,
      mode: 'remote',
      color: '#6366f1',
      remote_url: url,
      api_key: hub.apiKey ?? '',
      created_at: now(),
    },
  ];
}
