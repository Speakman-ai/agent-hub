import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, AlertTriangle, FileText, ChevronDown, ChevronRight } from 'lucide-react';
import {
  finalizeRanOnLabel,
  diffOnlyReviewLabel,
  parseFinalizeReviewRoundMetadata,
} from '../../../utils/finalizeTimeline';
import {
  reviewCommentAnchorId,
  TIMELINE_ANCHOR_NAVIGATE_EVENT,
} from '@shared/utils/sessionTimeline';
import { relativeTime } from '../../../utils/time';
import TurnIntoCheckButton from '../../correction/TurnIntoCheckButton';
import RepeatedFindingSuggestions from '../RepeatedFindingSuggestions';

function VerdictPill({ verdict }: any) {
  if (verdict === 'approved') {
    return (
      <span
        data-testid="finalize-review-verdict"
        data-verdict="approved"
        className="inline-flex items-center gap-1 rounded bg-emerald-900/40 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300"
      >
        <CheckCircle2 size={12} />
        Approved
      </span>
    );
  }
  return (
    <span
      data-testid="finalize-review-verdict"
      data-verdict="changes_requested"
      className="inline-flex items-center gap-1 rounded bg-amber-900/40 px-1.5 py-0.5 text-[10px] font-medium text-amber-300"
    >
      <AlertTriangle size={12} />
      Changes requested
    </span>
  );
}

function verdictLabel(verdict: any) {
  return verdict === 'approved' ? 'approved' : 'changes requested';
}

function formatAnchor(thread: any) {
  const start = thread.line_start ?? thread.lineStart;
  const end = thread.line_end ?? thread.lineEnd;
  if (start == null) return 'file-level';
  if (end == null || end === start) return `L${start}`;
  return `L${start}-${end}`;
}

export default function FinalizeReviewRoundBlock({ message }: any) {
  const meta = useMemo(
    () => parseFinalizeReviewRoundMetadata(message.metadata),
    [message.metadata],
  );
  const [collapsedFiles, setCollapsedFiles] = useState<Set<any>>(() => new Set());

  // Group threads by file but keep each thread's index in the original flat
  // array. The timeline derives id-less anchors from that flat index, so the
  // rendered anchor must use the same index (not a group-local one) or markers
  // past the first file would point at anchors that never render.
  const grouped = useMemo(() => {
    const map = new Map<string, Array<{ thread: any; index: number }>>();
    (meta?.threads ?? []).forEach((thread: any, index: number) => {
      const filePath = thread.file_path ?? thread.filePath ?? '(unknown)';
      const list = map.get(filePath) ?? [];
      list.push({ thread, index });
      map.set(filePath, list);
    });
    return map;
  }, [meta?.threads]);

  // A collapsed file group unmounts its thread anchors, so a timeline jump to
  // one of them would silently fail. When the timeline announces a navigation,
  // expand the group that owns the target anchor before the scroll runs.
  useEffect(() => {
    const messageId = message?.id;
    if (messageId == null) return;
    const handler = (event: Event) => {
      const anchorId = (event as CustomEvent).detail?.anchorId;
      if (!anchorId) return;
      for (const [filePath, entries] of grouped.entries()) {
        const owns = entries.some(
          ({ thread, index }) =>
            reviewCommentAnchorId(String(messageId), thread, filePath, index) === anchorId,
        );
        if (!owns) continue;
        setCollapsedFiles((prev) => {
          if (!prev.has(filePath)) return prev;
          const next = new Set(prev);
          next.delete(filePath);
          return next;
        });
        return;
      }
    };
    window.addEventListener(TIMELINE_ANCHOR_NAVIGATE_EVENT, handler);
    return () => window.removeEventListener(TIMELINE_ANCHOR_NAVIGATE_EVENT, handler);
  }, [grouped, message?.id]);

  if (!meta) return null;

  const toggleFile = (filePath: any) => {
    setCollapsedFiles((prev: any) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const roundLabel = meta.round > 0 ? `Review · round ${meta.round}` : 'Review';
  const ranOn = finalizeRanOnLabel(message.metadata);
  const accessibleLabel = meta.verdict
    ? `${roundLabel} · ${verdictLabel(meta.verdict)}`
    : roundLabel;

  return (
    <div
      className="flex justify-center mb-4"
      data-testid="finalize-review-round-block"
      data-message-id={message.id}
      data-timeline-anchor={message.id ? `review-comment:${message.id}` : undefined}
      aria-label={accessibleLabel}
    >
      <div className="max-w-[95%] sm:max-w-[90%] w-full bg-slate-900/50 border border-slate-700/60 rounded-xl px-4 py-3">
        <header className="flex items-center justify-between gap-2 mb-2">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-slate-200">{roundLabel}</span>
            <span className="text-xs text-slate-500">
              {meta.threads.length} {meta.threads.length === 1 ? 'finding' : 'findings'}
            </span>
            {ranOn ? (
              <span className="text-xs text-slate-400" data-testid="finalize-ran-on">
                {ranOn}
              </span>
            ) : null}
          </div>
          {meta.verdict ? <VerdictPill verdict={meta.verdict} /> : null}
        </header>

        {diffOnlyReviewLabel(meta.diffOnly) ? (
          <p className="text-xs text-amber-300 mb-2" data-testid="finalize-review-diff-only">
            {diffOnlyReviewLabel(meta.diffOnly)}
          </p>
        ) : null}

        {meta.threads.length > 0 ? (
          <RepeatedFindingSuggestions runId={meta.runId} round={meta.round} />
        ) : null}

        {meta.reusedFromMachine ? (
          <p className="text-xs text-slate-400" data-testid="finalize-review-reused">
            Approved on {meta.reusedFromMachine} for this exact commit, so the Hub did not review it
            again.
          </p>
        ) : meta.threads.length === 0 ? (
          <p className="text-xs text-slate-500">No findings on this pass.</p>
        ) : (
          <div className="space-y-2">
            {Array.from(grouped.entries()).map(([filePath, threads]: any) => {
              const collapsed = collapsedFiles.has(filePath);
              return (
                <section
                  key={filePath}
                  data-testid="finalize-review-file-group"
                  data-file-path={filePath}
                  className="rounded border border-slate-700 bg-slate-800/60"
                >
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs font-medium text-slate-200 hover:bg-slate-800"
                    onClick={() => toggleFile(filePath)}
                    aria-expanded={!collapsed}
                  >
                    {collapsed ? (
                      <ChevronRight size={14} className="text-slate-500" />
                    ) : (
                      <ChevronDown size={14} className="text-slate-500" />
                    )}
                    <FileText size={14} className="text-slate-500" />
                    <span className="truncate">{filePath}</span>
                    <span className="ml-auto text-[10px] text-slate-500">
                      {threads.length} {threads.length === 1 ? 'note' : 'notes'}
                    </span>
                  </button>
                  {!collapsed ? (
                    <ol className="divide-y divide-slate-700/60 border-t border-slate-700/60">
                      {threads.map(({ thread: t, index }: any) => (
                        <li
                          key={t.id ?? `${filePath}-${index}`}
                          data-testid="finalize-review-thread"
                          data-timeline-anchor={
                            message.id
                              ? reviewCommentAnchorId(String(message.id), t, filePath, index)
                              : undefined
                          }
                          className="px-3 py-2 text-xs text-slate-300"
                        >
                          <div className="mb-0.5 font-mono text-[10px] text-slate-500">
                            {formatAnchor(t)}
                          </div>
                          <div className="whitespace-pre-wrap break-words">{t.body}</div>
                          {t.id ? (
                            <div className="mt-1">
                              <TurnIntoCheckButton
                                sourceType="finding"
                                sourceId={String(t.id)}
                                className="text-[11px] text-slate-400 hover:text-slate-200 transition-colors"
                              />
                            </div>
                          ) : null}
                        </li>
                      ))}
                    </ol>
                  ) : null}
                </section>
              );
            })}
          </div>
        )}

        {message.created_at ? (
          <div className="text-[11px] text-gray-600 mt-2">{relativeTime(message.created_at)}</div>
        ) : null}
      </div>
    </div>
  );
}
