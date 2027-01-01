import { useState } from 'react';
import { ExternalLink, ArrowUpCircle, Wrench } from 'lucide-react';
import { api } from '../../utils/api';
import AutomaticFixNote from './AutomaticFixNote';
import { relativeTime, SEVERITY_BADGE, STATUS_META } from './securityUi';

// Two-step dismiss control: the first click arms a Confirm/Cancel pair so a
// single misclick can't suppress an advisory. On success the parent drops the
// row and refreshes the counts (the server emits no event for a dismiss).
function DismissButton({ projectId, finding, onDismissed, onNotify }: any) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const handleDismiss = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.dismissSecurityFinding(projectId, finding.id);
      onDismissed?.(finding.id);
    } catch (err: any) {
      // 403 (not an Admin) is the common case: surface it as a toast rather
      // than swallowing it when the control vanishes.
      onNotify?.(err.message || 'Failed to dismiss finding', 'error');
      setBusy(false);
      setConfirming(false);
    }
  };

  if (confirming) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <span className="text-[11px] text-gray-400">Dismiss?</span>
        <button
          onClick={handleDismiss}
          disabled={busy}
          className="text-xs px-2 py-1 rounded border border-gray-600/60 text-gray-200 hover:bg-gray-700/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {busy ? 'Dismissing…' : 'Confirm'}
        </button>
        <button
          onClick={() => setConfirming(false)}
          disabled={busy}
          className="text-xs px-2 py-1 rounded border border-gray-700 text-gray-400 hover:text-gray-200 hover:border-gray-600 disabled:opacity-50 transition-colors"
        >
          Cancel
        </button>
      </span>
    );
  }

  return (
    <button
      onClick={() => setConfirming(true)}
      title="Dismiss and suppress this finding on future re-scans"
      className="inline-flex items-center gap-1.5 text-xs px-2 py-1 rounded border border-gray-700 text-gray-400 hover:text-gray-200 hover:border-gray-600 hover:bg-gray-800 transition-colors"
    >
      Dismiss
    </button>
  );
}

// Per-finding Fix: dispatches an agent session to resolve the project's open
// findings (not just this row: the session fixes them all in one branch → one
// PR). The agent bumps + re-resolves the lockfile + runs tests; Finalize opens
// the PR at session end. The new session appears in the sidebar.
function FixButton({ projectId, finding, onFixed, onNotify }: any) {
  const [busy, setBusy] = useState(false);

  const handleFix = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await api.fixSecurityFinding(projectId, finding.id);
      if (result?.sessionId) {
        const n = result.findingCount ?? 0;
        onNotify?.(
          result.reused
            ? 'A fix session is already running for this project; see the sidebar'
            : `Started a session to resolve ${n} dependenc${n === 1 ? 'y' : 'ies'}; see the sidebar`,
          result.reused ? 'info' : 'success',
        );
      } else {
        onNotify?.(`No findings to resolve for ${finding.package_name}`, 'info');
      }
      onFixed?.();
    } catch (err: any) {
      onNotify?.(err.message || 'Failed to start a fix session', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      onClick={handleFix}
      disabled={busy}
      data-testid="finding-fix-button"
      title="Start an agent session to resolve the open dependency findings"
      className="inline-flex items-center gap-1.5 text-xs px-2 py-1 rounded border border-emerald-700/60 text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
    >
      <Wrench size={12} className={busy ? 'animate-pulse' : ''} />
      {busy ? 'Starting…' : 'Fix'}
    </button>
  );
}

export default function DependencyFindingCard({
  finding,
  projectId,
  onDismissed,
  onFixed,
  onNotify,
}: any) {
  const severityClass = SEVERITY_BADGE[finding.severity] || SEVERITY_BADGE.unknown;
  const statusMeta = STATUS_META[finding.status] || STATUS_META.open;
  const advisoryLabel = finding.advisory_id || 'advisory';

  return (
    <div
      data-testid="security-finding-card"
      data-severity={finding.severity}
      className="bg-gray-900 border border-gray-800 rounded-lg p-4 hover:border-gray-700 transition-colors"
    >
      <div className="flex items-center gap-2 flex-wrap">
        <span
          className={`text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded border ${severityClass}`}
        >
          {finding.severity}
        </span>
        <span data-testid="finding-package" className="text-sm font-mono text-gray-100 break-all">
          {finding.package_name}@{finding.package_version}
        </span>
        <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-gray-800 text-gray-400 uppercase">
          {finding.ecosystem}
        </span>
        <span
          className={`text-[10px] px-1.5 py-0.5 rounded ${statusMeta.className}`}
          data-testid="finding-status"
        >
          {statusMeta.label}
        </span>
        <span className="text-[11px] text-gray-600 ml-auto">
          {relativeTime(finding.last_seen_at)}
        </span>
      </div>

      {finding.summary ? (
        <div className="text-sm text-gray-300 mt-2 break-words">{finding.summary}</div>
      ) : null}

      <div className="mt-2 flex items-center gap-3 flex-wrap text-xs">
        {finding.advisory_url ? (
          <a
            href={finding.advisory_url}
            target="_blank"
            rel="noreferrer"
            data-testid="advisory-link"
            className="inline-flex items-center gap-1 text-blue-400 hover:text-blue-300"
          >
            <ExternalLink size={12} />
            {advisoryLabel}
          </a>
        ) : (
          <span className="text-gray-500">{advisoryLabel}</span>
        )}
        <span className="text-gray-600">·</span>
        {finding.fixed_version ? (
          <span
            className="inline-flex items-center gap-1 text-emerald-400"
            data-testid="finding-fix"
          >
            <ArrowUpCircle size={12} />
            Fix: upgrade to {finding.fixed_version}
          </span>
        ) : (
          <span className="text-gray-500" data-testid="finding-fix">
            No fix published yet
          </span>
        )}
      </div>

      <AutomaticFixNote finding={finding} />

      <div className="mt-2 flex items-center gap-2 flex-wrap">
        <span className="text-[11px] text-gray-600 font-mono break-all">
          {finding.manifest_path}
        </span>
        {finding.status === 'open' ? (
          <span className="ml-auto inline-flex items-center gap-2">
            {finding.fixed_version ? (
              <FixButton
                projectId={projectId}
                finding={finding}
                onFixed={onFixed}
                onNotify={onNotify}
              />
            ) : null}
            <DismissButton
              projectId={projectId}
              finding={finding}
              onDismissed={onDismissed}
              onNotify={onNotify}
            />
          </span>
        ) : null}
      </div>
    </div>
  );
}
