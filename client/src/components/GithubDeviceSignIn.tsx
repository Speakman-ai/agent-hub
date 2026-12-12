import { useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, GitPullRequest, Loader2, Terminal } from 'lucide-react';
import {
  githubDeviceOutcomeMessage,
  waitForGithubDeviceApproval,
  type GithubDevicePollResponse,
  type GithubDeviceStart,
} from '@shared/utils/githubDeviceFlow';
import { getApiBase, getAuthHeaders } from '../utils/connection';

async function postJson<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${getApiBase()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `POST ${path} → ${res.status}`);
  return json as T;
}

/**
 * Secretless GitHub sign-in: reuse this computer's `gh` login, or GitHub's
 * device flow (show a code, approve it on github.com), the way editors do.
 * Renders nothing when neither path is available.
 */
export default function GithubDeviceSignIn({
  deviceFlowAvailable,
  ghCliImportAvailable,
  onConnected,
  signInLabel = 'Sign in with GitHub',
}: {
  deviceFlowAvailable: boolean;
  ghCliImportAvailable: boolean;
  onConnected: (login: string) => void | Promise<void>;
  signInLabel?: string;
}) {
  const [ghLogin, setGhLogin] = useState<string | null>(null);
  const [flow, setFlow] = useState<GithubDeviceStart | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const flowIdRef = useRef<string | null>(null);

  // Stopping the local wait is not enough: a poll already at the server could
  // still store the token, so tell the server the flow is dead.
  const stopFlow = () => {
    abortRef.current?.abort();
    const flowId = flowIdRef.current;
    flowIdRef.current = null;
    if (flowId) postJson('/auth/github/device/cancel', { flowId }).catch(() => {});
  };

  useEffect(() => {
    if (!ghCliImportAvailable) return;
    let cancelled = false;
    fetch(`${getApiBase()}/auth/github/gh-cli`, { headers: getAuthHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (!cancelled && body?.available && body.login) setGhLogin(body.login);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [ghCliImportAvailable]);

  useEffect(() => () => stopFlow(), []);

  const useGhLogin = async () => {
    setBusy(true);
    setError(null);
    try {
      const body = await postJson<{ login: string }>('/auth/github/gh-cli');
      await onConnected(body.login);
    } catch (err: any) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const openGithub = async (start: GithubDeviceStart) => {
    try {
      await navigator.clipboard?.writeText(start.userCode);
      setCopied(true);
    } catch {
      /* the code is on screen to type by hand */
    }
    window.open(start.verificationUri, '_blank', 'noopener,noreferrer');
  };

  const startDeviceFlow = async () => {
    setBusy(true);
    setError(null);
    setCopied(false);
    stopFlow();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const start = await postJson<GithubDeviceStart>('/auth/github/device/start');
      // Cancelled or replaced while the start request was in flight.
      if (controller.signal.aborted) {
        postJson('/auth/github/device/cancel', { flowId: start.flowId }).catch(() => {});
        return;
      }
      flowIdRef.current = start.flowId;
      setFlow(start);
      setBusy(false);
      const outcome = await waitForGithubDeviceApproval({
        start,
        signal: controller.signal,
        poll: (flowId) =>
          postJson<GithubDevicePollResponse>('/auth/github/device/poll', { flowId }),
      });
      if (controller.signal.aborted) return;
      flowIdRef.current = null;
      setFlow(null);
      if (outcome.status === 'connected') {
        await onConnected(outcome.login);
      } else {
        setError(githubDeviceOutcomeMessage(outcome));
      }
    } catch (err: any) {
      if (controller.signal.aborted) return;
      setFlow(null);
      setError(err.message || String(err));
    } finally {
      // A newer flow owns the busy state once this one is replaced.
      if (abortRef.current === controller) setBusy(false);
    }
  };

  const cancel = () => {
    stopFlow();
    setFlow(null);
    setBusy(false);
  };

  if (!deviceFlowAvailable && !ghLogin) return null;

  if (flow) {
    return (
      <div
        className="space-y-3 rounded-lg border border-gray-700 bg-gray-900 p-3"
        data-testid="github-device-code"
      >
        <p className="text-xs text-gray-400">Enter this code on GitHub to finish signing in.</p>
        <div className="font-mono text-2xl tracking-[0.3em] text-white text-center select-all">
          {flow.userCode}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => openGithub(flow)}
            className="flex items-center gap-2 text-sm bg-[#24292f] hover:bg-[#1c2024] text-white px-4 py-2 rounded-lg transition-colors"
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? 'Code copied, open GitHub' : 'Copy code and open GitHub'}
            <ExternalLink size={12} className="opacity-60" />
          </button>
          <button
            type="button"
            onClick={cancel}
            className="text-sm bg-gray-700 hover:bg-gray-600 text-gray-200 px-3 py-2 rounded-lg transition-colors"
          >
            Cancel
          </button>
        </div>
        <div className="flex items-center gap-2 text-[11px] text-gray-500">
          <Loader2 size={12} className="animate-spin" />
          Waiting for you to approve on GitHub…
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {ghLogin && (
          <button
            type="button"
            onClick={useGhLogin}
            disabled={busy}
            data-testid="github-use-gh-login"
            className="flex items-center gap-2 text-sm bg-[#24292f] hover:bg-[#1c2024] disabled:opacity-50 text-white px-4 py-2 rounded-lg transition-colors"
          >
            {busy ? <Loader2 size={14} className="animate-spin" /> : <Terminal size={14} />}
            Continue as @{ghLogin}
          </button>
        )}
        {deviceFlowAvailable && (
          <button
            type="button"
            onClick={startDeviceFlow}
            disabled={busy}
            data-testid="github-device-sign-in"
            className={`flex items-center gap-2 text-sm disabled:opacity-50 text-white px-4 py-2 rounded-lg transition-colors ${
              ghLogin ? 'bg-gray-700 hover:bg-gray-600' : 'bg-[#24292f] hover:bg-[#1c2024]'
            }`}
          >
            {busy && !ghLogin ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <GitPullRequest size={14} />
            )}
            {ghLogin ? 'Use another account' : signInLabel}
          </button>
        )}
      </div>
      {ghLogin && (
        <p className="text-[11px] text-gray-500">
          Uses the GitHub CLI login already on this computer.
        </p>
      )}
      {error && (
        <div
          role="alert"
          className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded p-2"
        >
          {error}
        </div>
      )}
    </div>
  );
}
