import { engineLabel, MACHINE_REVIEW_ENGINES } from '@shared/utils/engineStartFailure';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MutableRefObject,
} from 'react';
import { Loader2, LogOut, Plus, RefreshCw } from 'lucide-react';
import {
  api,
  type RemoteHubReuseCandidateWire,
  type RemoteHubWire,
  type RemoteRevokeWire,
  type RemoteHubsListWire,
} from '../utils/api';
import { relativeTime } from '../utils/time';

const STATUS_LABEL: Record<RemoteHubWire['status'], string> = {
  ok: 'Signed in',
  signed_out: 'Signed out',
  unreachable: 'Unreachable',
};

type RunnerState = NonNullable<RemoteHubWire['runner']>['state'];

const RUNNER_LABEL: Record<RunnerState, string> = {
  off: 'Off',
  connecting: 'Connecting',
  connected: 'Connected',
  retrying: 'Reconnecting',
  stopped: 'Stopped',
};

function hubHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const STATUS_CLASS: Record<RemoteHubWire['status'], string> = {
  ok: 'border-emerald-800 text-emerald-300',
  signed_out: 'border-amber-800 text-amber-300',
  unreachable: 'border-gray-700 text-gray-400',
};

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

const WORKER_CAP_MIN = 1;
const WORKER_CAP_MAX = 32;

/**
 * The typed worker cap: null for an empty field (use the Hub default), a
 * whole number clamped to 1 to 32, or undefined when it is not a number.
 */
function parseWorkerCapInput(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  return Math.min(WORKER_CAP_MAX, Math.max(WORKER_CAP_MIN, Number(trimmed)));
}

/**
 * What the empty field says it falls back to: the Hub's own number once the
 * Hub has told this app, otherwise a generic "Hub default".
 */
export function workerCapPlaceholder(hubDefault: number | null | undefined): {
  placeholder: string;
  /** Names the fallback in a sentence: "the Hub default" or "the Hub's default of 2". */
  fallback: string;
} {
  return typeof hubDefault === 'number'
    ? { placeholder: String(hubDefault), fallback: `the Hub's default of ${hubDefault}` }
    : { placeholder: 'Hub default', fallback: 'the Hub default' };
}

function WorkerCapField({
  hub,
  enabled,
  onSave,
}: {
  hub: RemoteHubWire;
  enabled: boolean;
  onSave: (cap: number | null) => void;
}) {
  const saved = hub.runner?.workerSessionCap ?? null;
  const empty = workerCapPlaceholder(hub.runner?.hubWorkerSessionCap);
  const [draft, setDraft] = useState(saved === null ? '' : String(saved));
  const [invalid, setInvalid] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setDraft(saved === null ? '' : String(saved));
    setInvalid(false);
  }, [saved]);

  function commit() {
    // A number input reports unparsable text (a lone "-", "1e") as an empty
    // value, which would otherwise read as a deliberate reset to the default.
    if (inputRef.current?.validity.badInput) {
      setInvalid(true);
      return;
    }
    const cap = parseWorkerCapInput(draft);
    if (cap === undefined) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setDraft(cap === null ? '' : String(cap));
    if (cap !== saved) onSave(cap);
  }

  return (
    <div className="pl-5 pt-1">
      <label
        className={`flex items-center gap-2 text-xs ${enabled ? 'text-gray-300' : 'text-gray-600'}`}
      >
        Epic workers at once on this computer
        <input
          ref={inputRef}
          type="number"
          inputMode="numeric"
          min={WORKER_CAP_MIN}
          max={WORKER_CAP_MAX}
          step={1}
          value={draft}
          placeholder={empty.placeholder}
          disabled={!enabled}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
          }}
          aria-invalid={invalid}
          data-testid={`remote-hub-worker-cap-${hub.id}`}
          className="w-24 rounded border border-gray-700 bg-gray-900 px-2 py-0.5 text-xs text-gray-200 disabled:opacity-50"
        />
      </label>
      {invalid && (
        <div className="pl-0 text-[11px] text-amber-300">
          Enter a whole number from 1 to 32, or leave it empty for {empty.fallback}.
        </div>
      )}
      <div className="text-[11px] text-gray-500">
        More workers finish an epic sooner, but each runs its own agent and worktree on this
        computer. Leave it empty to use {empty.fallback}.
      </div>
    </div>
  );
}

function AddRemoteHubForm({
  candidates,
  initialUrl = '',
  onAdded,
  onCancel,
}: {
  candidates: RemoteHubReuseCandidateWire[];
  /** Sign in again: the saved sign-in's Hub. */
  initialUrl?: string;
  onAdded: (hub: RemoteHubWire, replacedKeyRevoke: RemoteRevokeWire) => void;
  onCancel: () => void;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [apiKey, setApiKey] = useState('');
  const [useApiKey, setUseApiKey] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function add(body: Parameters<typeof api.addRemoteHub>[0], busyKey: string) {
    setBusy(busyKey);
    setError(null);
    try {
      const res = await api.addRemoteHub(body);
      setApiKey('');
      onAdded(res.hub, res.replacedKeyRevoke);
    } catch (err) {
      // Closing the Hub's sign-in window is the person's own choice.
      if ((err as { code?: string })?.code !== 'cancelled') {
        setError(errorMessage(err, 'Could not sign in to the Hub'));
      }
    } finally {
      setBusy(null);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!url.trim()) return;
    if (!useApiKey) {
      void add({ source: 'login', url: url.trim() }, 'login');
      return;
    }
    if (!apiKey.trim()) return;
    void add({ source: 'manual', url: url.trim(), apiKey: apiKey.trim() }, 'manual');
  }

  return (
    <div
      className="space-y-4 rounded-lg border border-gray-800 bg-gray-900/40 p-4"
      data-testid="remote-hub-add"
    >
      {candidates.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-sm font-semibold text-gray-200">Use my existing sign-in</h4>
          <p className="text-xs text-gray-500">
            This app is already signed in to these Hubs. A personal key named for this computer is
            created on the Hub, and you can revoke it there at any time.
          </p>
          <ul className="space-y-2">
            {candidates.map((c) => (
              <li key={c.url} className="flex items-center justify-between gap-3">
                <span className="truncate text-sm text-gray-300">{c.url}</span>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void add({ source: 'reuse', url: c.url }, `reuse:${c.url}`)}
                  aria-label={`Use my existing sign-in for ${c.url}`}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-blue-800 px-2 py-1 text-xs text-blue-300 hover:bg-blue-950/50 disabled:opacity-50"
                >
                  {busy === `reuse:${c.url}` && <Loader2 size={12} className="animate-spin" />}
                  Use this sign-in
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <form className="space-y-3" onSubmit={submit}>
        <h4 className="text-sm font-semibold text-gray-200">
          {candidates.length > 0 ? 'Or sign in to a Hub' : 'Sign in to a Hub'}
        </h4>
        <label className="block text-xs text-gray-400">
          Hub URL
          <input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://hub.example.com"
            className="mt-1 w-full rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 text-sm text-gray-200"
          />
        </label>
        {useApiKey ? (
          <label className="block text-xs text-gray-400">
            Personal API key
            <input
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="ahub_..."
              className="mt-1 w-full rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 font-mono text-sm text-gray-200"
            />
            <span className="mt-1 block text-gray-500">
              Create one on the Hub under Settings, Account, API keys. It is stored in this
              computer&apos;s keychain.
            </span>
          </label>
        ) : (
          <p className="text-xs text-gray-500">
            {busy === 'login'
              ? "Finish signing in in the Hub's window."
              : "Opens the Hub's sign-in page. A key named for this computer is created on the Hub and kept in this computer's keychain."}
          </p>
        )}
        {error && (
          <div role="alert" className="text-sm text-red-300">
            {error}
          </div>
        )}
        <div className="flex gap-2">
          <button
            type="submit"
            disabled={busy !== null || !url.trim() || (useApiKey && !apiKey.trim())}
            className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-3 py-1.5 text-sm text-white hover:bg-blue-500 disabled:opacity-50"
            data-testid="remote-hub-sign-in"
          >
            {(busy === 'manual' || busy === 'login') && (
              <Loader2 size={14} className="animate-spin" />
            )}
            {useApiKey ? 'Sign in with key' : 'Sign in'}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => {
              setUseApiKey((v) => !v);
              setError(null);
            }}
            className="text-xs text-blue-300 hover:underline disabled:opacity-50"
            data-testid="remote-hub-toggle-api-key"
          >
            {useApiKey ? "Use the Hub's sign-in page" : 'Use an API key instead'}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md border border-gray-700 px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800"
          >
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * Settings, Remote Hubs: the saved Hub sign-ins of this computer, one per Hub
 * server and shared by every project added from it. Projects are added from
 * the Add project dialog, not here.
 */
export default function RemoteHubsSection({
  wsRef,
}: {
  wsRef?: MutableRefObject<WebSocket | null>;
}) {
  const [data, setData] = useState<RemoteHubsListWire | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // false: closed; '' : a new sign-in; a URL: sign in again to that Hub.
  const [adding, setAdding] = useState<string | false>(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.listRemoteHubs());
      setError(null);
    } catch (err) {
      setError(errorMessage(err, 'Failed to load remote Hubs'));
      setData((prev) => prev ?? { available: true, hubs: [], reuseCandidates: [] });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const ws = wsRef?.current;
    if (!ws) return;
    function handler(e: MessageEvent) {
      try {
        if (JSON.parse(e.data)?.type === 'remote_hubs_updated') void load();
      } catch {}
    }
    ws.addEventListener('message', handler);
    return () => ws.removeEventListener('message', handler);
  }, [wsRef, load]);

  async function verify(hub: RemoteHubWire) {
    setBusy(hub.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.verifyRemoteHub(hub.id);
      setData((prev) =>
        prev ? { ...prev, hubs: prev.hubs.map((h) => (h.id === hub.id ? res.hub : h)) } : prev,
      );
    } catch (err) {
      setError(errorMessage(err, 'Re-verify failed'));
    } finally {
      setBusy(null);
    }
  }

  async function setAutomatedTurns(hub: RemoteHubWire, automatedTurns: boolean) {
    setBusy(hub.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.setRemoteHubAutomatedTurns(hub.id, automatedTurns);
      setData((prev) =>
        prev ? { ...prev, hubs: prev.hubs.map((h) => (h.id === hub.id ? res.hub : h)) } : prev,
      );
    } catch (err) {
      setError(errorMessage(err, 'Could not change automated turns for this Hub'));
    } finally {
      setBusy(null);
    }
  }

  async function setWorkerSessionCap(hub: RemoteHubWire, cap: number | null) {
    setBusy(hub.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.setRemoteHubWorkerSessionCap(hub.id, cap);
      setData((prev) =>
        prev ? { ...prev, hubs: prev.hubs.map((h) => (h.id === hub.id ? res.hub : h)) } : prev,
      );
    } catch (err) {
      setError(errorMessage(err, 'Could not change the epic worker limit for this Hub'));
    } finally {
      setBusy(null);
    }
  }

  async function setReviewerEngine(hub: RemoteHubWire, engine: string | null) {
    setBusy(hub.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.setRemoteHubReviewerEngine(hub.id, engine);
      setData((prev) =>
        prev ? { ...prev, hubs: prev.hubs.map((h) => (h.id === hub.id ? res.hub : h)) } : prev,
      );
    } catch (err) {
      setError(errorMessage(err, 'Could not change the review engine for this Hub'));
    } finally {
      setBusy(null);
    }
  }

  async function setRunnerAllowed(hub: RemoteHubWire, allowed: boolean) {
    setBusy(hub.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.setRemoteHubRunnerAllowed(hub.id, allowed);
      setData((prev) =>
        prev ? { ...prev, hubs: prev.hubs.map((h) => (h.id === hub.id ? res.hub : h)) } : prev,
      );
    } catch (err) {
      setError(errorMessage(err, 'Could not change local sessions for this Hub'));
    } finally {
      setBusy(null);
    }
  }

  async function remove(hub: RemoteHubWire) {
    const revokeNote = hub.mintedByUs ? ' The key this app created is revoked on the Hub too.' : '';
    if (
      !window.confirm(
        `Sign out of ${hub.url} on this computer? Projects added from it show as signed out until you sign in again.${revokeNote}`,
      )
    ) {
      return;
    }
    setBusy(hub.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.removeRemoteHub(hub.id);
      if (res.remoteRevoke.status === 'failed') {
        setNotice(
          `Signed out on this computer, but the Hub did not revoke the key (${res.remoteRevoke.message}). Revoke it on the Hub under Settings, Account, API keys.`,
        );
      }
      await load();
    } catch (err) {
      setError(errorMessage(err, 'Sign out failed'));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4" data-testid="remote-hubs">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold">Remote Hubs</h3>
          <p className="text-sm text-gray-400">
            Saved Hub sign-ins on this computer, one per Hub and shared by every project you add
            from it. The personal API key is kept in this computer&apos;s keychain. Revoke it on the
            Hub and this app shows the Hub as signed out. Add projects with Add Project.
          </p>
        </div>
        {data?.available && adding === false && (
          <button
            type="button"
            onClick={() => setAdding('')}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-800"
          >
            <Plus size={14} /> Sign in to a Hub
          </button>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-800 bg-red-950/40 px-3 py-2 text-sm text-red-300"
        >
          {error}
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="rounded-lg border border-amber-800 bg-amber-950/30 px-3 py-2 text-sm text-amber-200"
        >
          {notice}
        </div>
      )}

      {data === null && (
        <div className="flex items-center gap-2 text-sm text-gray-400">
          <Loader2 size={14} className="animate-spin" /> Loading remote Hubs…
        </div>
      )}

      {data && !data.available && (
        <p className="text-sm text-gray-500" data-testid="remote-hubs-unavailable">
          Remote Hubs are available in the Agent Hub desktop app.
        </p>
      )}

      {data?.available && adding !== false && (
        <AddRemoteHubForm
          key={adding}
          initialUrl={adding}
          candidates={data.reuseCandidates}
          onCancel={() => setAdding(false)}
          onAdded={(_hub, replacedKeyRevoke) => {
            setAdding(false);
            if (replacedKeyRevoke?.status === 'failed') {
              setNotice(
                `Saved. The key this app created earlier for this Hub could not be revoked (${replacedKeyRevoke.message}). Revoke it on the Hub under Settings, Account, API Keys.`,
              );
            }
            void load();
          }}
        />
      )}

      {data?.available && data.hubs.length === 0 && adding === false && (
        <p className="text-sm text-gray-500" data-testid="remote-hubs-empty">
          No saved sign-ins yet. Adding a project from a Hub signs in to it.
        </p>
      )}

      {data?.available && data.hubs.length > 0 && (
        <ul className="divide-y divide-gray-800 rounded-lg border border-gray-800 bg-gray-900/40">
          {data.hubs.map((hub) => (
            <li
              key={hub.id}
              className="flex items-center justify-between gap-3 px-4 py-3"
              data-testid={`remote-hub-${hub.id}`}
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium text-gray-200">{hub.url}</span>
                  <span
                    className={`shrink-0 rounded border px-1.5 py-0.5 text-[11px] ${STATUS_CLASS[hub.status]}`}
                  >
                    {STATUS_LABEL[hub.status]}
                  </span>
                </div>
                <div className="truncate text-xs text-gray-500">
                  {hub.user?.email || hub.user?.username || 'Unknown user'}
                  {hub.lastVerifiedAt ? `, verified ${relativeTime(hub.lastVerifiedAt)}` : ''}
                </div>
                {hub.status !== 'ok' && hub.statusMessage && (
                  <div className="text-xs text-amber-300">{hub.statusMessage}</div>
                )}
                {hub.runner && (
                  <label className="flex items-center gap-2 pt-1 text-xs text-gray-300">
                    <input
                      type="checkbox"
                      checked={hub.runner.allowed}
                      disabled={busy !== null}
                      onChange={(e) => void setRunnerAllowed(hub, e.target.checked)}
                      data-testid={`remote-hub-runner-${hub.id}`}
                    />
                    Allow local sessions from {hubHost(hub.url)}
                    {hub.runner.allowed && (
                      <span className="text-gray-500">
                        {RUNNER_LABEL[hub.runner.state]}
                        {hub.runner.message ? `: ${hub.runner.message}` : ''}
                      </span>
                    )}
                  </label>
                )}
                {hub.runner && (
                  <div className="pl-5">
                    <label
                      className={`flex items-center gap-2 text-xs ${hub.runner.allowed ? 'text-gray-300' : 'text-gray-600'}`}
                    >
                      <input
                        type="checkbox"
                        checked={hub.runner.allowed && hub.runner.automatedTurns !== false}
                        disabled={busy !== null || !hub.runner.allowed}
                        onChange={(e) => void setAutomatedTurns(hub, e.target.checked)}
                        data-testid={`remote-hub-automated-${hub.id}`}
                      />
                      Allow automated turns on this computer
                    </label>
                    <div className="pl-5 text-[11px] text-gray-500">
                      Epics, pollers, reviews and other automation you started on {hubHost(hub.url)}{' '}
                      can run turns here.
                    </div>
                    <WorkerCapField
                      hub={hub}
                      enabled={
                        busy === null && hub.runner.allowed && hub.runner.automatedTurns !== false
                      }
                      onSave={(cap) => void setWorkerSessionCap(hub, cap)}
                    />
                    <label
                      className={`flex items-center gap-2 pl-5 pt-1 text-xs ${hub.runner.allowed ? 'text-gray-300' : 'text-gray-600'}`}
                    >
                      Review with
                      <select
                        value={hub.runner.reviewerEngine ?? ''}
                        disabled={busy !== null || !hub.runner.allowed}
                        onChange={(e) => void setReviewerEngine(hub, e.target.value || null)}
                        data-testid={`remote-hub-reviewer-engine-${hub.id}`}
                        className="rounded border border-gray-700 bg-gray-900 px-2 py-0.5 text-xs text-gray-200 disabled:opacity-50"
                      >
                        <option value="">The reviewer agent&apos;s engine</option>
                        {MACHINE_REVIEW_ENGINES.map((engine) => (
                          <option key={engine} value={engine}>
                            {engineLabel(engine)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <div className="pl-10 text-[11px] text-gray-500">
                      Reviews of sessions on this computer run with this engine.
                    </div>
                  </div>
                )}
              </div>
              <div className="flex shrink-0 gap-2">
                {hub.status === 'signed_out' && (
                  <button
                    type="button"
                    onClick={() => {
                      setNotice(null);
                      setError(null);
                      setAdding(hub.url);
                    }}
                    disabled={busy !== null}
                    aria-label={`Sign in again to ${hub.url}`}
                    data-testid={`remote-hub-sign-in-again-${hub.id}`}
                    className="inline-flex items-center gap-1 rounded-md border border-blue-800 px-2 py-1 text-xs text-blue-300 hover:bg-blue-950/50 disabled:opacity-50"
                  >
                    Sign in again
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void verify(hub)}
                  disabled={busy !== null}
                  aria-label={`Re-verify ${hub.url}`}
                  className="inline-flex items-center gap-1 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50"
                >
                  {busy === hub.id ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <RefreshCw size={12} />
                  )}
                  Re-verify
                </button>
                <button
                  type="button"
                  onClick={() => void remove(hub)}
                  disabled={busy !== null}
                  aria-label={`Sign out of ${hub.url}`}
                  className="inline-flex items-center gap-1 rounded-md border border-red-900 px-2 py-1 text-xs text-red-300 hover:bg-red-950/50 disabled:opacity-50"
                >
                  <LogOut size={12} />
                  Sign out
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
