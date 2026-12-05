import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, Loader2, RefreshCw } from 'lucide-react';
import { api, type LocalNetworkStatusWire } from '../utils/api';

/**
 * Desktop app: let other devices (LAN, Tailscale) reach this machine's
 * server. Off by default; when on, each device enters the pairing token once.
 */
export default function NetworkAccessSection() {
  const [status, setStatus] = useState<LocalNetworkStatusWire | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<'toggle' | 'token' | 'dismiss' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await api.getLocalNetwork());
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function run<T>(kind: 'toggle' | 'token' | 'dismiss', fn: () => Promise<T>) {
    setBusy(kind);
    setError(null);
    try {
      return await fn();
    } catch (err) {
      setError((err as Error).message);
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function toggle() {
    if (!status) return;
    const next = await run('toggle', () =>
      api.updateLocalNetwork({ networkAccess: !status.networkAccess }),
    );
    if (next) setStatus(next);
  }

  async function regenerate() {
    const next = await run('token', () => api.regeneratePairingToken());
    if (!next) return;
    const { token: fresh, ...rest } = next;
    setStatus(rest);
    setToken(fresh);
    setCopied(false);
  }

  async function dismissNotice() {
    const next = await run('dismiss', () => api.updateLocalNetwork({ dismissUpgradeNotice: true }));
    if (next) setStatus(next);
  }

  async function copy() {
    if (!token) return;
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      setError('Could not copy. Select the token and copy it by hand.');
    }
  }

  if (!status) {
    return (
      <div className="space-y-2">
        <h3 className="text-lg font-semibold text-gray-100">Network access</h3>
        {error ? (
          <p role="alert" className="text-sm text-red-300">
            {error}
          </p>
        ) : (
          <Loader2 size={16} className="animate-spin text-gray-500" />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div>
        <h3 className="text-lg font-semibold text-gray-100">Network access</h3>
        <p className="mt-1 text-sm text-gray-400">
          Let your other devices (phone, laptop, Tailscale) use this desktop app. Anyone who can
          reach it gets full access, so each device must enter the pairing token once.
        </p>
      </div>

      {status.upgradeNoticePending && (
        <div className="space-y-2 rounded-lg border border-amber-800 bg-amber-950/30 p-3 text-sm text-amber-200">
          <p>
            Network access stayed on after this update, but other devices now need a pairing token.
            Generate one below and enter it on each device. Turn network access off if you only use
            Agent Hub on this computer.
          </p>
          <button
            type="button"
            onClick={dismissNotice}
            disabled={busy !== null}
            className="rounded-md border border-amber-700 px-2 py-1 text-xs hover:bg-amber-900/40 disabled:opacity-50"
          >
            Got it
          </button>
        </div>
      )}

      <label className="flex items-center gap-3 text-sm text-gray-200">
        <input
          type="checkbox"
          checked={status.networkAccess}
          onChange={toggle}
          disabled={busy !== null}
          aria-label="Allow network access"
        />
        Allow network access
        {busy === 'toggle' && <Loader2 size={14} className="animate-spin" />}
      </label>
      <p className="text-xs text-gray-500">
        Listening on {status.boundHost}:{status.port}.
        {status.restartRequired && (
          <span className="ml-1 text-amber-300">Restart Agent Hub to apply this change.</span>
        )}
      </p>

      {status.networkAccess && status.addresses.length > 0 && (
        <div className="space-y-1">
          <h4 className="text-sm font-semibold text-gray-200">Addresses</h4>
          <ul className="space-y-0.5 font-mono text-xs text-gray-300">
            {status.addresses.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
          <p className="text-xs text-gray-500">
            Over Tailscale, use this machine&apos;s Tailscale IP or its .ts.net name with the same
            port.
          </p>
        </div>
      )}

      <div className="space-y-2">
        <h4 className="text-sm font-semibold text-gray-200">Pairing token</h4>
        <p className="text-xs text-gray-500">
          In a browser on another device, open one of the addresses above and enter the token. In
          the mobile app, set the server URL and paste the token into the API key field.
          {status.pairingTokenSet && status.pairingTokenCreatedAt && (
            <> Current token created {new Date(status.pairingTokenCreatedAt).toLocaleString()}.</>
          )}
        </p>
        {token ? (
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <code
                data-testid="pairing-token"
                className="flex-1 select-all break-all rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 text-xs text-gray-100"
              >
                {token}
              </code>
              <button
                type="button"
                onClick={copy}
                className="inline-flex items-center gap-1 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-200 hover:bg-gray-800"
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <p className="text-xs text-amber-300">
              Copy it now. Agent Hub stores only a hash and cannot show it again.
            </p>
          </div>
        ) : null}
        <button
          type="button"
          onClick={regenerate}
          disabled={busy !== null}
          className="inline-flex items-center gap-1 rounded-md border border-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-800 disabled:opacity-50"
        >
          {busy === 'token' ? (
            <Loader2 size={14} className="animate-spin" />
          ) : (
            <RefreshCw size={14} />
          )}
          {status.pairingTokenSet ? 'Regenerate token' : 'Generate token'}
        </button>
        {status.pairingTokenSet && (
          <p className="text-xs text-gray-500">
            Regenerating signs out every paired device until it enters the new token.
          </p>
        )}
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-300">
          {error}
        </p>
      )}
    </div>
  );
}
