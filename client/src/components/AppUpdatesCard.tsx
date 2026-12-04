import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useAppUpdates } from '../hooks/useAppUpdates';
import { describeAppUpdateState } from '../utils/appUpdatesBridge';

/**
 * Settings > General in the desktop app: the running version, the update
 * state, Check now, and the automatic updates switch. The switch and Restart
 * are offered on the app's own pages only (the preload decides).
 */
export default function AppUpdatesCard() {
  // Main's snapshot is the only source of the setting; it broadcasts every
  // change, so all open settings pages agree.
  const { snapshot, checking, check, apply } = useAppUpdates();
  const controls =
    typeof window !== 'undefined' ? window.electronAPI?.appUpdateControls : undefined;
  const [saving, setSaving] = useState(false);
  if (!snapshot) return null;

  const { state } = snapshot;
  const disabled = state.status === 'disabled';
  const on = snapshot.automatic;
  const busy = checking || state.status === 'checking';

  const toggle = async () => {
    if (!controls) return;
    setSaving(true);
    try {
      apply(await controls.setAutomatic(!on));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-gray-800 rounded-xl p-4 space-y-3" data-testid="app-updates-card">
      <div className="flex items-center gap-2">
        <RefreshCw size={16} className="text-sky-400 shrink-0" />
        <h4 className="text-sm font-medium text-gray-300">App updates</h4>
      </div>
      <p className="text-xs text-gray-400">
        Version <span className="font-mono text-gray-200">{snapshot.version}</span>.{' '}
        <span data-testid="app-updates-state">{describeAppUpdateState(state)}</span>
      </p>
      {!disabled && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void check()}
            disabled={busy || state.status === 'downloading'}
            data-testid="app-updates-check"
            className="text-sm rounded-md bg-gray-700 hover:bg-gray-600 text-gray-100 px-3 py-1.5 disabled:opacity-50"
          >
            {busy ? 'Checking...' : 'Check now'}
          </button>
          {state.status === 'ready' && controls && !state.waitingForTurns && (
            <button
              type="button"
              onClick={() => void controls.restart()}
              data-testid="app-updates-restart"
              className="text-sm font-medium rounded-md bg-emerald-600 hover:bg-emerald-500 text-white px-3 py-1.5"
            >
              Restart to update
            </button>
          )}
          {state.status === 'ready' && controls && state.waitingForTurns && (
            <button
              type="button"
              onClick={() => void controls.cancelWait()}
              data-testid="app-updates-cancel-wait"
              className="text-sm rounded-md bg-gray-700 hover:bg-gray-600 text-gray-100 px-3 py-1.5"
            >
              Don&apos;t restart
            </button>
          )}
        </div>
      )}
      {!disabled && controls && (
        <div className="flex items-center justify-between gap-3">
          <div className="flex-1 min-w-0">
            <span className="text-sm text-gray-200">Automatic updates</span>
            <p className="text-xs text-gray-500">
              Check on launch and every few hours, download in the background, and ask before
              restarting. When off, use Check now or Help, Check for Updates.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void toggle()}
            disabled={saving}
            data-testid="app-updates-automatic"
            aria-pressed={on}
            aria-label="Automatic updates"
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors flex-shrink-0 disabled:opacity-50 ${
              on ? 'bg-blue-600' : 'bg-gray-600'
            }`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                on ? 'translate-x-4' : 'translate-x-0.5'
              }`}
            />
          </button>
        </div>
      )}
    </div>
  );
}
