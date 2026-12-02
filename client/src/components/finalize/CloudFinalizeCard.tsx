import { useCallback, useEffect, useRef, useState } from 'react';
import { CloudUpload, ExternalLink, Loader2, Plus, RotateCw } from 'lucide-react';
import { api, type CloudFinalizeStatusWire, type CloudHandoffWire } from '../../utils/api';
import {
  CLOUD_HANDOFF_LOCK_COPY,
  CLOUD_HANDOFF_PENDING_COPY,
  CLOUD_POLL_INITIAL_MS,
  cloudFinalizeStatusLabel,
  cloudFinalizeStatusTone,
  nextCloudPollDelay,
  shortSha,
} from '../../utils/cloudFinalize';

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * The cloud Finalize card on a local session that was handed off: where the
 * work went, the cloud Finalize status (polled through the local server until
 * it ends), remote cards that could not be moved, and the lock banner.
 * Renders nothing for a session that was not handed off.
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
  }, [sessionId, refreshKey]);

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

  if (!status) {
    return pollError ? (
      <p data-testid="cloud-finalize-poll-error" className="mx-3 mb-2 text-xs text-amber-300">
        Could not read this session's cloud handoff: {pollError}
      </p>
    ) : null;
  }
  const { handoff, runStatus, terminal, error } = status;
  const pending = handoff.status !== 'handed_off';
  const tone = cloudFinalizeStatusTone(runStatus);
  const toneClass =
    tone === 'good' ? 'text-emerald-300' : tone === 'bad' ? 'text-red-300' : 'text-sky-300';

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
              href={handoff.sessionUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="cloud-finalize-link"
              className="flex items-center gap-1 text-blue-300 hover:underline"
            >
              Open cloud session <ExternalLink size={12} />
            </a>
          ) : handoff.cloudSessionId ? (
            <span className="font-mono text-xs text-slate-400">
              Cloud session {handoff.cloudSessionId}
            </span>
          ) : null}
        </div>
      )}
      {error ? <p className="mt-1 text-xs text-red-300">{error}</p> : null}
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
