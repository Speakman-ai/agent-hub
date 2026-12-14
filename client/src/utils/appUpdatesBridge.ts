/**
 * The desktop app's auto-update state as the preload exposes it
 * (`window.electronAPI.appUpdates`), mirrored from electron/app-updater.ts.
 */

export type AppUpdateState =
  | { status: 'disabled'; reason: string; message: string }
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'up-to-date'; checkedAt: number }
  | { status: 'downloading'; version: string; percent: number | null }
  | { status: 'ready'; version: string; note: string | null; waitingForTurns?: boolean }
  | {
      status: 'error';
      message: string;
      at: number;
      during?: 'download';
      retryAt?: number;
    };

export interface AppUpdatesSnapshot {
  version: string;
  automatic: boolean;
  state: AppUpdateState;
}

export interface AppUpdatesBridge {
  get(): Promise<AppUpdatesSnapshot>;
  check(): Promise<AppUpdatesSnapshot>;
  onChange(callback: (snapshot: AppUpdatesSnapshot) => void): () => void;
}

/** Only on the app's own pages. */
export interface AppUpdateControls {
  setAutomatic(on: boolean): Promise<AppUpdatesSnapshot>;
  restart(): Promise<boolean>;
  cancelWait(): Promise<boolean>;
}

/** True when this install updates itself, so the manual DMG download prompt is not needed. */
export function selfUpdating(snapshot: AppUpdatesSnapshot | null): boolean {
  return !!snapshot && snapshot.state.status !== 'disabled';
}

function errorLine(state: Extract<AppUpdateState, { status: 'error' }>): string {
  const lead = state.during === 'download' ? 'The download failed' : 'The last check failed';
  const message = state.message.replace(/[.\s]+$/, '');
  if (state.retryAt === undefined) return `${lead}: ${message}`;
  const at = new Date(state.retryAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${lead}: ${message}. Trying again at ${at}.`;
}

/** One line for the settings card. */
export function describeAppUpdateState(state: AppUpdateState): string {
  switch (state.status) {
    case 'disabled':
      return state.message;
    case 'idle':
      return 'Not checked yet.';
    case 'checking':
      return 'Checking for updates...';
    case 'up-to-date':
      return 'Up to date.';
    case 'downloading':
      return state.percent === null
        ? `Downloading ${state.version}...`
        : `Downloading ${state.version} (${Math.round(state.percent)}%)...`;
    case 'ready':
      return state.waitingForTurns
        ? `${state.version} is ready. Agent Hub restarts when the running turns finish.`
        : `${state.version} is ready. Restart to install it, or it installs the next time you quit.`;
    case 'error':
      return errorLine(state);
  }
}
