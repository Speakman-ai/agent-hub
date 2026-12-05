import { useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { getApiBase, getConnectionConfig, saveConnectionConfig } from '../utils/connection';
import { pairWithDesktop } from '../utils/localPairing';

/**
 * Shown when this browser reaches a desktop app over the network without
 * having paired. The token comes from the desktop's Settings > Network access.
 */
export default function PairingScreen({ onPaired }: { onPaired: () => void }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!token.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await pairWithDesktop(getApiBase(), token, {
        pageOrigin: window.location.origin,
        currentApiKey: getConnectionConfig().apiKey,
        saveApiKey: (key) => saveConnectionConfig({ ...getConnectionConfig(), apiKey: key }),
      });
      onPaired();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-950 p-6">
      <form
        onSubmit={submit}
        className="w-full max-w-md space-y-4 rounded-xl border border-gray-800 bg-gray-900 p-6"
      >
        <h1 className="text-lg font-semibold text-gray-100">Pair this device</h1>
        <p className="text-sm text-gray-400">
          This Agent Hub runs on someone&apos;s desktop. On that computer, open Settings, then
          Network access, and copy the pairing token.
        </p>
        <label className="block text-xs text-gray-400">
          Pairing token
          <input
            type="password"
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            className="mt-1 w-full rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 font-mono text-sm text-gray-200"
          />
        </label>
        {error && (
          <p role="alert" className="text-sm text-red-300">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={busy || !token.trim()}
          className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-3 py-1.5 text-sm text-white hover:bg-blue-500 disabled:opacity-50"
        >
          {busy && <Loader2 size={14} className="animate-spin" />}
          Pair
        </button>
      </form>
    </div>
  );
}
