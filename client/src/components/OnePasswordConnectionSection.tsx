import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, ExternalLink, KeyRound, Loader2 } from 'lucide-react';
import { api } from '../utils/api';
import { formatDate } from '../utils/time';

export const ONEPASSWORD_SETUP_URL = 'https://www.1password.dev/service-accounts/get-started';

export const INVALID_TOKEN_MESSAGE =
  "That doesn't look like a 1Password service account token. It starts with ops_.";

export interface OnePasswordStatus {
  connected: boolean;
  token: string | null;
  signInAddress: string | null;
  email: string | null;
  updatedAt: string | null;
}

export function onePasswordErrorMessage(err: any): string {
  if (err?.code === 'invalid_onepassword_token') return INVALID_TOKEN_MESSAGE;
  return err?.message || 'Something went wrong. Try again.';
}

/**
 * Settings → Account → Connections → 1Password. The user pastes a service account token;
 * the server stores it encrypted and hands it to sessions they own. Only the
 * masked token from the server is ever rendered.
 */
export default function OnePasswordConnectionSection() {
  const [status, setStatus] = useState<OnePasswordStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [tokenInput, setTokenInput] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set synchronously so a second submit in the same frame (Enter twice) is
  // refused before React re-renders with busy=true.
  const inFlight = useRef(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const s = await api.getMyOnePassword();
        if (!cancelled) setStatus(s);
      } catch (err: any) {
        if (!cancelled) setError(onePasswordErrorMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const save = async () => {
    const token = tokenInput.trim();
    if (!token || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const s = await api.putMyOnePassword(token);
      setTokenInput('');
      setReplacing(false);
      setStatus(s);
    } catch (err: any) {
      setError(onePasswordErrorMessage(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (inFlight.current) return;
    if (!window.confirm('Disconnect 1Password? Agents in your sessions lose access to it.')) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const s = await api.deleteMyOnePassword();
      setStatus(s);
      setReplacing(false);
      setTokenInput('');
    } catch (err: any) {
      setError(onePasswordErrorMessage(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const connected = !!status?.connected;
  const showInput = !connected || replacing;

  return (
    <div>
      <h4 className="text-sm font-medium text-gray-300 flex items-center gap-2">
        <KeyRound size={14} /> 1Password
      </h4>

      {loading ? (
        <div className="mt-3 flex items-center gap-2 text-sm text-gray-400">
          <Loader2 size={14} className="animate-spin" />
          Loading 1Password status…
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          {connected ? (
            <div className="flex items-start gap-3">
              <CheckCircle2 size={16} className="text-emerald-400 mt-0.5 flex-shrink-0" />
              <div className="space-y-0.5 text-xs">
                <div className="text-sm text-white">Connected</div>
                {status?.signInAddress && (
                  <div className="text-gray-400">
                    Sign-in address: <span className="text-gray-200">{status.signInAddress}</span>
                  </div>
                )}
                {status?.email && (
                  <div className="text-gray-400">
                    Service account: <span className="text-gray-200">{status.email}</span>
                  </div>
                )}
                {status?.token && (
                  <div className="text-gray-400">
                    Token: <span className="font-mono text-gray-200">{status.token}</span>
                  </div>
                )}
                {status?.updatedAt && (
                  <div className="text-[11px] text-gray-500">
                    Updated {formatDate(status.updatedAt)}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <p className="text-xs text-gray-400 leading-relaxed">
              Agents in sessions you own can read secrets with the <code>op</code> CLI from the
              vaults this service account can access. You choose those vaults in 1Password.{' '}
              <a
                href={ONEPASSWORD_SETUP_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 underline hover:text-gray-300"
              >
                Create a service account
                <ExternalLink size={10} />
              </a>
            </p>
          )}

          {showInput && (
            <div className="space-y-2">
              <label
                htmlFor="onepassword-token"
                className="block text-xs font-medium text-gray-400"
              >
                {replacing ? 'New service account token' : 'Service account token'}
              </label>
              <input
                id="onepassword-token"
                type="password"
                autoComplete="off"
                disabled={busy}
                spellCheck={false}
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') save();
                }}
                placeholder="ops_…"
                className="w-full bg-gray-900 border border-gray-600 rounded-lg px-3 py-2 text-xs text-white placeholder-gray-500 focus:outline-none focus:border-emerald-500 transition-colors font-mono"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={save}
                  disabled={busy || !tokenInput.trim()}
                  className="flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs px-3 py-1.5 rounded-lg transition-colors"
                >
                  {busy && <Loader2 size={12} className="animate-spin" />}
                  Save
                </button>
                {replacing && (
                  <button
                    type="button"
                    onClick={() => {
                      setReplacing(false);
                      setTokenInput('');
                      setError(null);
                    }}
                    disabled={busy}
                    className="text-xs bg-gray-700 hover:bg-gray-600 disabled:opacity-50 text-gray-200 px-3 py-1.5 rounded-lg transition-colors"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
          )}

          {connected && !replacing && (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setReplacing(true);
                  setError(null);
                }}
                disabled={busy}
                className="text-xs bg-gray-700 hover:bg-gray-600 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg transition-colors"
              >
                Replace token
              </button>
              <button
                type="button"
                onClick={disconnect}
                disabled={busy}
                className="flex items-center gap-1.5 text-xs bg-gray-700 hover:bg-gray-600 disabled:opacity-50 text-red-300 px-3 py-1.5 rounded-lg transition-colors"
              >
                {busy && <Loader2 size={12} className="animate-spin" />}
                Disconnect
              </button>
            </div>
          )}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mt-3 text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded p-2"
        >
          {error}
        </div>
      )}
    </div>
  );
}
