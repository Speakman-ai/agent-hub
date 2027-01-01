import { useState } from 'react';
import { ChevronDown, ChevronRight, FileCode, Cloud, Wrench, Sparkles } from 'lucide-react';
import { api } from '../../utils/api';
import {
  canFixWithAgent,
  cloudResourceRegion,
  controlChips,
  findingCategory,
  findingLocationLabel,
  findingPage,
  parseFindingDescription,
  tabLabel,
  triageVerdict,
} from '../../utils/securityScanner';
import AutomaticFixNote from './AutomaticFixNote';
import { relativeTime, SEVERITY_BADGE, statusMetaOf } from './securityUi';

const CONTROL_CHIP_CLASS: Record<string, string> = {
  'SOC 2': 'bg-indigo-500/15 text-indigo-300 border-indigo-500/40',
  CIS: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
  Other: 'bg-gray-800 text-gray-300 border-gray-700',
};

// Dismiss with an optional reason. The reason is stored on the finding and
// shown to whoever looks at the dismissed list later.
function DismissWithReason({ projectId, finding, onDismissed, onNotify }: any) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.dismissSecurityFinding(projectId, finding.id, { reason: reason.trim() });
      onDismissed?.(finding.id);
    } catch (err: any) {
      onNotify?.(err?.message || 'Failed to dismiss finding', 'error');
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-testid="scan-finding-dismiss"
        className="text-xs px-2 py-1 rounded border border-gray-700 text-gray-400 hover:text-gray-200 hover:border-gray-600 hover:bg-gray-800 transition-colors"
      >
        Dismiss
      </button>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 flex-wrap">
      <input
        type="text"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit();
          if (e.key === 'Escape') setOpen(false);
        }}
        placeholder="Reason (false positive, accepted risk...)"
        maxLength={500}
        autoFocus
        data-testid="scan-finding-dismiss-reason"
        className="bg-gray-800 border border-gray-700 rounded text-xs text-gray-200 px-2 py-1 w-64"
      />
      <button
        type="button"
        onClick={submit}
        disabled={busy}
        data-testid="scan-finding-dismiss-confirm"
        className="text-xs px-2 py-1 rounded border border-gray-600/60 text-gray-200 hover:bg-gray-700/40 disabled:opacity-50 transition-colors"
      >
        {busy ? 'Dismissing...' : 'Dismiss'}
      </button>
      <button
        type="button"
        onClick={() => setOpen(false)}
        disabled={busy}
        className="text-xs px-2 py-1 rounded border border-gray-700 text-gray-400 hover:text-gray-200 disabled:opacity-50 transition-colors"
      >
        Cancel
      </button>
    </span>
  );
}

function FixWithAgentButton({ projectId, finding, onNotify }: any) {
  const [busy, setBusy] = useState(false);
  const fix = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await api.fixSecurityFinding(projectId, finding.id);
      onNotify?.(
        result?.reused
          ? 'A fix session for this finding is already running; see the sidebar'
          : 'Started a session to fix this finding; see the sidebar',
        result?.reused ? 'info' : 'success',
      );
    } catch (err: any) {
      onNotify?.(err?.message || 'Failed to start a fix session', 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      onClick={fix}
      disabled={busy}
      data-testid="scan-finding-fix"
      title="Start an agent session that fixes this finding and opens a PR"
      className="inline-flex items-center gap-1.5 text-xs px-2 py-1 rounded border border-emerald-700/60 text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
    >
      <Wrench size={12} className={busy ? 'animate-pulse' : ''} />
      {busy ? 'Starting...' : 'Fix with agent'}
    </button>
  );
}

/**
 * A secret, code, IaC or cloud finding: a one-line row that expands into the
 * detail (rule, CWE, controls, location, fix hint, AI triage, actions).
 */
export default function ScanFindingCard({
  finding,
  projectId,
  onDismissed,
  onNotify,
  onOpenFile,
  defaultExpanded = false,
}: any) {
  const [expanded, setExpanded] = useState(!!defaultExpanded);
  const category = findingCategory(finding);
  const severityClass = SEVERITY_BADGE[finding.severity] || SEVERITY_BADGE.unknown;
  const statusMeta = statusMetaOf(finding);
  const { summary, fixHint, cwes } = parseFindingDescription(finding.description);
  const controls = controlChips(finding.controls);
  const location = findingLocationLabel(finding);
  const region = category === 'cloud' ? cloudResourceRegion(finding.resource) : null;
  const verdict = triageVerdict(finding.triage);

  return (
    <div
      data-testid="scan-finding-card"
      data-category={category}
      data-severity={finding.severity}
      className="bg-gray-900 border border-gray-800 rounded-lg hover:border-gray-700 transition-colors"
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        data-testid="scan-finding-toggle"
        className="w-full text-left p-4 flex items-start gap-2"
      >
        {expanded ? (
          <ChevronDown size={14} className="mt-0.5 text-gray-500 flex-shrink-0" />
        ) : (
          <ChevronRight size={14} className="mt-0.5 text-gray-500 flex-shrink-0" />
        )}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={`text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded border ${severityClass}`}
            >
              {finding.severity}
            </span>
            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-gray-800 text-gray-400">
              {tabLabel(category)}
            </span>
            <span
              data-testid="scan-finding-title"
              className="text-sm text-gray-100 break-words min-w-0"
            >
              {finding.title}
            </span>
            {verdict ? (
              <span
                data-testid="scan-finding-verdict"
                className={`inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border ${verdict.className}`}
              >
                <Sparkles size={10} />
                {verdict.label}
              </span>
            ) : null}
            <span
              className={`text-[10px] px-1.5 py-0.5 rounded ${statusMeta.className}`}
              data-testid="scan-finding-status"
            >
              {statusMeta.label}
            </span>
            <span className="text-[11px] text-gray-600 ml-auto">
              {relativeTime(finding.last_seen_at)}
            </span>
          </div>
          <div className="mt-1 text-[11px] text-gray-500 font-mono break-all">
            {location ?? finding.resource ?? finding.rule_id}
          </div>
        </div>
      </button>

      {expanded ? (
        <div
          data-testid="scan-finding-detail"
          className="px-4 pb-4 pl-10 space-y-2 text-xs border-t border-gray-800/60 pt-3"
        >
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-gray-500">Rule</span>
            <span data-testid="scan-finding-rule" className="font-mono text-gray-300 break-all">
              {finding.rule_id}
            </span>
            <span className="text-gray-600">({finding.scanner})</span>
            {cwes.map((cwe) => (
              <a
                key={cwe}
                href={`https://cwe.mitre.org/data/definitions/${cwe.slice(4)}.html`}
                target="_blank"
                rel="noreferrer"
                data-testid="scan-finding-cwe"
                className="text-[10px] px-1.5 py-0.5 rounded border border-gray-700 text-gray-300 hover:text-gray-100"
              >
                {cwe}
              </a>
            ))}
          </div>

          {controls.length > 0 ? (
            <div
              className="flex items-center gap-1.5 flex-wrap"
              data-testid="scan-finding-controls"
            >
              <span className="text-gray-500 mr-0.5">Controls</span>
              {controls.map((c) => (
                <span
                  key={c.id}
                  title={c.id}
                  data-testid="scan-finding-control"
                  className={`text-[10px] px-1.5 py-0.5 rounded border ${CONTROL_CHIP_CLASS[c.framework]}`}
                >
                  {c.label}
                </span>
              ))}
            </div>
          ) : null}

          {location ? (
            <div className="flex items-center gap-1.5">
              <FileCode size={12} className="text-gray-500" />
              {onOpenFile ? (
                <button
                  type="button"
                  onClick={() => onOpenFile(finding.file_path, finding.line ?? null)}
                  data-testid="scan-finding-file-link"
                  title="Open in the repository view"
                  className="font-mono text-blue-400 hover:text-blue-300 break-all text-left"
                >
                  {location}
                </button>
              ) : (
                <span data-testid="scan-finding-file" className="font-mono text-gray-300 break-all">
                  {location}
                </span>
              )}
            </div>
          ) : null}

          {category === 'cloud' && finding.resource ? (
            <div
              className="flex items-center gap-1.5 flex-wrap"
              data-testid="scan-finding-resource"
            >
              <Cloud size={12} className="text-gray-500" />
              <span className="font-mono text-gray-300 break-all">{finding.resource}</span>
              {region ? <span className="text-gray-500">in {region}</span> : null}
            </div>
          ) : null}

          {findingPage(finding) ? (
            <p className="font-mono text-gray-300 break-all" data-testid="scan-finding-page">
              {findingPage(finding)}
            </p>
          ) : null}

          {summary ? <p className="text-gray-300 break-words">{summary}</p> : null}

          {finding.snippet ? (
            <pre
              data-testid="scan-finding-snippet"
              className="bg-gray-950 border border-gray-800 rounded px-2 py-1 font-mono text-[11px] text-gray-300 whitespace-pre-wrap break-all"
            >
              {finding.snippet}
            </pre>
          ) : null}

          {fixHint ? (
            <p data-testid="scan-finding-fix-hint" className="text-emerald-300/90 break-words">
              <span className="font-medium">
                {category === 'cloud' ? 'Fix in AWS: ' : 'How to fix: '}
              </span>
              {fixHint}
            </p>
          ) : null}

          {verdict ? (
            <div
              data-testid="scan-finding-triage"
              className="rounded border border-gray-800 bg-gray-950/60 p-2 space-y-1"
            >
              <div className="flex items-center gap-1.5">
                <Sparkles size={12} className="text-violet-300" />
                <span className="text-gray-400">AI triage (advisory):</span>
                <span className={`text-[10px] px-1.5 py-0.5 rounded border ${verdict.className}`}>
                  {verdict.label}
                </span>
              </div>
              {finding.triage?.explanation ? (
                <p className="text-gray-300 break-words">{finding.triage.explanation}</p>
              ) : null}
              {finding.triage?.suggestedFix ? (
                <p className="text-gray-400 break-words">
                  <span className="text-gray-500">Suggested fix: </span>
                  {finding.triage.suggestedFix}
                </p>
              ) : null}
            </div>
          ) : null}

          <AutomaticFixNote finding={finding} />

          {finding.status === 'dismissed' && finding.dismiss_reason ? (
            <p className="text-gray-500">Dismissed: {finding.dismiss_reason}</p>
          ) : null}

          {finding.status === 'open' ? (
            <div className="flex items-center gap-2 flex-wrap pt-1">
              {canFixWithAgent(finding) ? (
                <FixWithAgentButton projectId={projectId} finding={finding} onNotify={onNotify} />
              ) : null}
              <DismissWithReason
                projectId={projectId}
                finding={finding}
                onDismissed={onDismissed}
                onNotify={onNotify}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
