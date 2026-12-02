import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CloudUpload, ExternalLink, Loader2, Plus, RotateCw } from 'lucide-react';
import {
  api,
  type CloudFinalizeFailureWire,
  type CloudFinalizeStatusWire,
  type CloudHandoffWire,
} from '../../utils/api';
import {
  CLOUD_HANDOFF_LOCK_COPY,
  CLOUD_HANDOFF_PENDING_COPY,
  CLOUD_POLL_INITIAL_MS,
  cloudFailureTitle,
  cloudFinalizeFailed,
  cloudFinalizeNeedsPerson,
  cloudFinalizeStatusLabel,
  cloudFinalizeStatusTone,
  cloudRunUrl,
  nextCloudPollDelay,
  shortSha,
} from '../../utils/cloudFinalize';

/** Error codes the server stores as the session's failed attempt. */
const RECORDED_FAILURES = new Set([
  'push_failed',
  'push_timeout',
  'handoff_rejected',
  'head_mismatch',
  'remote_unreachable',
  'signed_out',
  'unavailable',
]);

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Split a stored failure message into the explanation and git's own output. */
function splitFailure(f: CloudFinalizeFailureWire): { summary: string; gitOutput: string | null } {
  const git = f.gitOutput?.trim() || null;
  if (git && f.message.endsWith(git)) {
    return { summary: f.message.slice(0, -git.length).trim(), gitOutput: git };
  }
  return { summary: f.message, gitOutput: git };
}

function FailurePanel({
  failure,
  retrying,
  retryError,
  onRetry,
}: {
  failure: CloudFinalizeFailureWire;
  retrying: boolean;
  retryError: string | null;
  onRetry: () => void;
}) {
  const { summary, gitOutput } = splitFailure(failure);
  return (
    <div
      data-testid="cloud-finalize-failure"
      className="mt-2 rounded-md border border-red-800/60 bg-red-950/30 px-2 py-1.5 text-xs text-red-200"
    >
      <p className="flex items-center gap-1 font-medium">
        <AlertTriangle size={12} /> {cloudFailureTitle(failure)}
      </p>
      <p className="mt-1 whitespace-pre-wrap break-words text-red-100/90">{summary}</p>
      {gitOutput ? (
        <pre
          data-testid="cloud-finalize-git-output"
          className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-black/40 px-2 py-1 font-mono text-[11px] text-slate-300"
        >
          {gitOutput}
        </pre>
      ) : null}
      <button
        type="button"
        onClick={onRetry}
        disabled={retrying}
        data-testid="cloud-finalize-retry"
        className="mt-1 flex items-center gap-1 text-blue-300 hover:underline disabled:opacity-60"
      >
        {retrying ? <Loader2 size={12} className="animate-spin" /> : <RotateCw size={12} />}
        {failure.retry === 'repush' ? 'Re-push current HEAD' : 'Retry'}
      </button>
      {retryError ? <p className="mt-1 text-red-300">{retryError}</p> : null}
    </div>
  );
}

/**
 * The cloud Finalize card on a local session: where the work went, the cloud
 * Finalize status (polled through the local server until it ends), a failed
 * attempt with Retry, remote cards that could not be moved, and the lock
 * banner. Renders nothing for a session with no handoff and no failed attempt.
 */
export default function CloudFinalizeCard({
  sessionId,
  refreshKey = 0,
  initialHandoff = null,
  onHandoffChange,
  onNewSession,
}: {
  sessionId: string;
  refreshKey?: number;
  initialHandoff?: CloudHandoffWire | null;
  onHandoffChange?: (handoff: CloudHandoffWire | null) => void;
  onNewSession?: () => void;
}) {
  const [status, setStatus] = useState<CloudFinalizeStatusWire | null>(
    initialHandoff
      ? {
          handoff: initialHandoff,
          runStatus: initialHandoff.remoteStatus,
          terminal: false,
          error: null,
        }
      : null,
  );
  const [pollError, setPollError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [retryingHandoff, setRetryingHandoff] = useState(false);
  const [handoffRetryError, setHandoffRetryError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const onChangeRef = useRef(onHandoffChange);
  onChangeRef.current = onHandoffChange;

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let delay = CLOUD_POLL_INITIAL_MS;
    let last: string | null = null;

    const tick = async () => {
      let changed = false;
      let failed = false;
      try {
        const next = await api.getCloudFinalizeStatus(sessionId);
        if (cancelled) return;
        setStatus(next);
        // The stored handoff comes back even when the remote Hub could not be read.
        setPollError(next.pollError ?? null);
        failed = !!next.pollError;
        onChangeRef.current?.(next.handoff);
        changed = next.runStatus !== last;
        last = next.runStatus;
        if (next.terminal) return;
      } catch (err: any) {
        if (cancelled) return;
        if (err?.status === 404 || err?.code === 'not_handed_off') {
          setStatus(null);
          onChangeRef.current?.(null);
          return;
        }
        failed = true;
        setPollError(err?.message || 'Could not reach the remote Hub.');
      }
      delay = nextCloudPollDelay(delay, changed, failed);
      timer = setTimeout(tick, delay);
    };
    tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [sessionId, refreshKey, reloadNonce]);

  const retryRelink = useCallback(async () => {
    setRetrying(true);
    setRetryError(null);
    try {
      const { handoff } = await api.retryCloudRelink(sessionId);
      setStatus((prev) => (prev ? { ...prev, handoff } : prev));
    } catch (err: any) {
      setRetryError(err?.message || 'Retry failed.');
    } finally {
      setRetrying(false);
    }
  }, [sessionId]);

  // Finalize again: resumes a pending push, or pushes the current HEAD after
  // a failed push. The server never force-pushes.
  const retryHandoff = useCallback(async () => {
    const automation = status?.failure?.automation ?? status?.handoff?.automation ?? 'merge';
    setRetryingHandoff(true);
    setHandoffRetryError(null);
    try {
      const result = await api.startCloudFinalize(sessionId, { automation });
      onChangeRef.current?.(result.handoff);
    } catch (err: any) {
      // Push and handoff failures come back as the stored failure on reload.
      setHandoffRetryError(
        RECORDED_FAILURES.has(err?.code)
          ? null
          : err?.code === 'branch_required' || err?.code === 'uncommitted_changes'
            ? `${err.message} Use Finalize to finish it.`
            : err?.message || 'Retry failed.',
      );
    } finally {
      setRetryingHandoff(false);
      setReloadNonce((n) => n + 1);
    }
  }, [sessionId, status?.failure?.automation, status?.handoff?.automation]);

  if (!status) {
    return pollError ? (
      <p data-testid="cloud-finalize-poll-error" className="mx-3 mb-2 text-xs text-amber-300">
        Could not read this session's cloud handoff: {pollError}
      </p>
    ) : null;
  }
  const { handoff, failure, runStatus, terminal, error } = status;
  const failurePanel = failure ? (
    <FailurePanel
      failure={failure}
      retrying={retryingHandoff}
      retryError={handoffRetryError}
      onRetry={retryHandoff}
    />
  ) : null;

  if (!handoff) {
    if (!failure) return null;
    return (
      <div
        data-testid="cloud-finalize-card"
        className="mx-3 mb-2 rounded-lg border border-slate-700/70 bg-slate-900/60 px-3 py-2 text-sm text-slate-200"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <CloudUpload size={16} className="shrink-0 text-slate-400" />
          <span className="font-medium">Cloud Finalize</span>
          {failure.branch ? (
            <span className="font-mono text-xs text-slate-400">{failure.branch}</span>
          ) : null}
        </div>
        {failurePanel}
      </div>
    );
  }

  const pending = handoff.status !== 'handed_off';
  const tone = cloudFinalizeStatusTone(runStatus);
  const toneClass =
    tone === 'good' ? 'text-emerald-300' : tone === 'bad' ? 'text-red-300' : 'text-sky-300';
  const needsPerson = !pending && cloudFinalizeNeedsPerson(runStatus);
  const runFailed = !pending && cloudFinalizeFailed(runStatus);
  const linkLabel = runFailed
    ? 'Open the failed cloud run'
    : needsPerson
      ? 'Open the cloud run'
      : 'Open cloud session';

  return (
    <div
      data-testid="cloud-finalize-card"
      className="mx-3 mb-2 rounded-lg border border-slate-700/70 bg-slate-900/60 px-3 py-2 text-sm text-slate-200"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <CloudUpload size={16} className="shrink-0 text-slate-400" />
        <span className="font-medium">Cloud Finalize</span>
        <span className="text-slate-400">
          {handoff.remoteProjectName} on {hostOf(handoff.hubUrl)}
        </span>
        <span className="font-mono text-xs text-slate-400">
          {handoff.branch} @ {shortSha(handoff.pushedSha)}
        </span>
      </div>

      {pending ? null : (
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span
            data-testid="cloud-finalize-status"
            className={`flex items-center gap-1 ${toneClass}`}
          >
            {!terminal ? <Loader2 size={12} className="animate-spin" /> : null}
            {cloudFinalizeStatusLabel(runStatus)}
          </span>
          {handoff.sessionUrl ? (
            <a
              href={cloudRunUrl(handoff) ?? handoff.sessionUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="cloud-finalize-link"
              className="flex items-center gap-1 text-blue-300 hover:underline"
            >
              {linkLabel} <ExternalLink size={12} />
            </a>
          ) : null}
          {handoff.finalizeRunId && (runFailed || needsPerson) ? (
            <span data-testid="cloud-finalize-run-id" className="font-mono text-xs text-slate-400">
              Run {handoff.finalizeRunId.slice(0, 8)}
            </span>
          ) : null}
          {!handoff.sessionUrl && handoff.cloudSessionId ? (
            <span className="font-mono text-xs text-slate-400">
              Cloud session {handoff.cloudSessionId}
            </span>
          ) : null}
        </div>
      )}
      {needsPerson ? (
        <p data-testid="cloud-finalize-needs-person" className="mt-1 text-xs text-amber-300">
          {runStatus === 'ready_to_push'
            ? 'Checks passed. The cloud session waits for someone to push.'
            : 'The cloud run stopped and waits for a person. Open it to decide what happens next.'}
        </p>
      ) : null}
      {runFailed ? (
        <p data-testid="cloud-finalize-run-failed" className="mt-1 text-xs text-red-300">
          Finalize did not ship in the cloud. Open the run to see why and continue there.
        </p>
      ) : null}
      {error ? <p className="mt-1 text-xs text-red-300">{error}</p> : null}
      {pending
        ? (failurePanel ?? (
            <button
              type="button"
              onClick={retryHandoff}
              disabled={retryingHandoff}
              data-testid="cloud-finalize-retry"
              className="mt-1 flex items-center gap-1 text-xs text-blue-300 hover:underline disabled:opacity-60"
            >
              {retryingHandoff ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <RotateCw size={12} />
              )}
              Retry the handoff
            </button>
          ))
        : null}
      {pending && !failurePanel && handoffRetryError ? (
        <p className="mt-1 text-xs text-red-300">{handoffRetryError}</p>
      ) : null}
      {pollError ? (
        <p className="mt-1 text-xs text-amber-300" data-testid="cloud-finalize-poll-error">
          {pollError}
        </p>
      ) : null}

      {handoff.failedRelinks.length > 0 || handoff.relinkPending ? (
        <div
          data-testid="cloud-finalize-failed-relinks"
          className="mt-2 rounded-md border border-amber-700/50 bg-amber-900/20 px-2 py-1.5 text-xs text-amber-200"
        >
          <p>
            {handoff.failedRelinks.length > 0
              ? 'These cards could not be moved to the cloud session:'
              : "Moving this session's cards to the cloud session did not finish."}
          </p>
          <ul className="mt-1 list-disc pl-4">
            {handoff.failedRelinks.map((f) => (
              <li key={f.cardId}>
                <span className="font-mono">{f.cardId}</span>: {f.error}
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={retryRelink}
            disabled={retrying}
            className="mt-1 flex items-center gap-1 text-blue-300 hover:underline disabled:opacity-60"
          >
            {retrying ? <Loader2 size={12} className="animate-spin" /> : <RotateCw size={12} />}
            Retry
          </button>
          {retryError ? <p className="mt-1 text-red-300">{retryError}</p> : null}
        </div>
      ) : null}

      <div
        data-testid="cloud-finalize-lock"
        className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-2 text-xs text-slate-300"
      >
        <span>{pending ? CLOUD_HANDOFF_PENDING_COPY : CLOUD_HANDOFF_LOCK_COPY}</span>
        {onNewSession && !pending ? (
          <button
            type="button"
            onClick={onNewSession}
            className="flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-slate-200 hover:bg-slate-800"
          >
            <Plus size={12} /> New local session
          </button>
        ) : null}
      </div>
    </div>
  );
}
